import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { submitSchema, planAddressSchema, planCancelSchema, planListSchema, stageCancelSchema, followupSchema, reviewSchema, planReviewSchema, replanSchema, waitSchema, eventsSchema } from './records.mjs';
import { bindingAddressSchema, bindingCreateSchema } from './session-bindings.mjs';
import { summarizeEvent } from './host-events.mjs';
import { statusView, workView, planListView } from './plan-views.mjs';
import { silentJournal } from './diagnostics.mjs';
import { PlanRequestRejected } from './errors.mjs';
import bridgePackage from '../package.json' with { type: 'json' };
import { createAccessGuard, remoteConnectionCap } from './access-guard.mjs';

const empty = z.object({}).strict();
const diagnosticExportSchema = z.object({ planId: z.string().uuid().optional() }).strict();
function toolDefinitions(queue, diagnostics, journal) {
  // 变更操作的返回值可能是聚合或计划 ID 对象；一律按计划重新读取后投影成状态摘要；状态摘要只读状态库，不调宿主。
  const status = plan => statusView(queue.status(plan.id));
  return [
    ['harness_status', 'Read bridge readiness, supported Harness version and workspace roots.', empty, async () => diagnostics()],
    ['session_binding_get', 'Look up the persistent binding for this Codex thread ID. Never creates a session.', bindingAddressSchema, request => queue.bindingGet(request)],
    ['session_create_and_bind', 'Only after a direct human request to CREATE a Harness session: pass the exact codexChatTitle and projectName for workspace codex-<projectName> (cwd basename for projectless chats). Never add a Codex prefix or use IDs as titles. Create/persist the FIRST binding; existing bindings and user titles are preserved. Keep the same requestId/payload after timeout/restart. Do not call automatically from ordinary tasks.', bindingCreateSchema, request => queue.bindingCreate(request)],
    ['plan_submit', 'Submit a user-authorized staged plan using codexThreadId and its configured existing Harness session; all stages reuse that session. Requires a stable UUID requestId. Pass the exact Codex project/group name in sourceGroup; Harness groups sessions under codex-<sourceGroup>. Omit sourceGroup only for an ungrouped chat. Work may modify cwd; each stage stops for Codex review.', submitSchema, async request => status(await queue.submit(request))],
    ['plan_list', 'Find plans without knowing a planId. Returns every unfinished plan as a status summary (same shape as plan_wait, plus codexThreadId) and the most recently updated finished plans as one-line entries; finishedOmitted counts the rest. A finished entry means no stage work is left, not that the task is done: read its completion and nextAction (ready_for_final_review still needs plan_review). Pass codexThreadId to see only this chat, e.g. after losing a planId or to follow up on a plan that already ended. finishedLimit defaults to 5, max 50; use plan_get or plan_record with an id for details.', planListSchema, async request => planListView(queue.list(request))],
    ['plan_get', 'Read what the bridge and Harness produced for this plan: states, next action, dispatch hold, blockers, attempt summaries, checkpoints and the latest Harness reply of each unfinished stage. Omits what Codex itself submitted (contract, instructions, evidence); use plan_record for that. Does not scan workspace files.', planAddressSchema, async request => workView(await queue.inspect(request.planId))],
    ['plan_replan', 'Replace confirmed-stopped unfinished stages within the immutable task contract; preserve passed stages and history.', replanSchema, async request => status(await queue.replan(request))],
    ['plan_review', 'Independently review every original completion criterion and Codex-supplied evidence; the bridge records the decision without scanning files; stage passes alone do not complete a contract task.', planReviewSchema, async request => status(await queue.reviewPlan(request))],
    ['plan_pause', 'Pause future dispatch. Already running work continues.', planAddressSchema, async request => status(await queue.pause(request.planId))],
    ['plan_resume', 'Resume queued work. Does not approve review gates or replay interrupted work.', planAddressSchema, async request => status(await queue.resume(request.planId))],
    ['stage_followup', 'Continue this SAME session after corrections or environment repair. Checkpoint restoration also keeps sessionId. Task tools cannot create or replace sessions. Only an explicit human request may change the configured binding. Use a new stable requestId, not a new plan.', followupSchema, async request => status(await queue.followup(request))],
    ['stage_cancel', 'Request cancellation of this stage and its owned work, or abandon a stopped stage (including one awaiting review) without accepting its result. Inspect state until stopping is confirmed. Pass attemptRequestId (stage.attempt.requestId) so a delayed request cannot stop a newer attempt. If the stage stays cancel_requested with a note saying cancellation needs reconciliation, call stage_cancel again to resend the stop request.', stageCancelSchema, async request => status(await queue.cancel(request))],
    ['plan_cancel', 'Abandon this whole plan: mark every unfinished stage cancelled after confirming none is still running. Passed stages and history are kept; the plan ends and frees its directory and Codex thread. Use stage_cancel first for a running stage. Pass expectedRevision so a delayed request cannot abandon newer work.', planCancelSchema, async request => status(await queue.cancelPlan(request))],
    ['stage_review', 'Record Codex review with evidence and expectedRevision. pass unlocks the next stage; revise sends the findings back. Never treat Harness self-reported tests as independent verification. Each evidenceItems entry with kind=test needs command, exitCode and non-empty assertions.', reviewSchema, async request => status(await queue.review(request))],
    ['plan_wait', 'Wait up to 30 seconds until a stage or review state changes or a new result is ready for review after afterRevision (progress-only updates do not end the wait), then return the status summary with stateChanged. Pass the latest revision you received. Disconnecting does not cancel work.', waitSchema, async (request, signal) => {
      // 先读摘要再取标志：两步之间的变化最多让下一次等待多返回一次，不会出现摘要已变而标志为假。
      await queue.wait(request, signal);
      const summary = status({ id: request.planId });
      return { stateChanged: queue.stateChangedSince(request.planId, request.afterRevision), ...summary };
    }],
    ['plan_record', 'Read the full record: everything stored for this plan, including what Codex submitted (contract, stage instructions, evidence, review notes), every attempt and retired stages, plus the derived status fields. Only needed after losing context or for audit.', planAddressSchema, request => queue.inspect(request.planId)],
    ['stage_events', 'Read current-attempt progress by default, with nextSeq and attempt identity. Use scope=attempt for incremental reads; scope=session reads history. An explicit afterSeq without scope retains legacy session semantics. Raw tool arguments and reasoning are omitted.', eventsSchema, async request => {
      // 旧调用显式传游标时保持会话语义；新调用省略游标才默认当前尝试。
      const page = await queue.stageEvents({ ...request, scope: request.scope ?? (request.afterSeq === undefined ? 'attempt' : 'session') });
      const events = page.events.map(summarizeEvent);
      const pageEventCounts = {};
      for (const event of events) pageEventCounts[event.eventType] = (pageEventCounts[event.eventType] ?? 0) + 1;
      return { ...page, events, pageEventCounts };
    }],
    ['diagnostics_export', 'Create a local gzip-compressed diagnostic JSON bundle with metadata-only logs and task states. Optional planId filters task-specific records. Does not include prompts, replies, credentials or raw tool arguments.', diagnosticExportSchema, async request => {
      const health = await diagnostics();
      const captured = await journal.exportBundle({
        harness_version: health.harnessVersion, compatible: health.compatible, missing_services: health.missingServices,
        plans: queue.diagnosticSnapshot(request.planId),
      }, request.planId);
      journal.record('INFO', 'diagnostics.exported', { plan_id: request.planId, event_count: captured.event_count, byte_count: captured.bytes });
      return captured;
    }],
  ];
}

function createMcp(queue, diagnostics, journal, accessKey) {
  const server = new Server({ name: 'dsh-codex-bridge', version: bridgePackage.version }, { capabilities: { tools: {} } });
  const definitions = toolDefinitions(queue, diagnostics, journal);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: definitions.map(([name, description, schema]) => ({
      name, description, inputSchema: z.toJSONSchema(schema),
      annotations: { readOnlyHint: ['harness_status', 'session_binding_get', 'plan_list', 'plan_get', 'plan_record', 'plan_wait', 'stage_events'].includes(name) },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (invocation, extra) => {
    const definition = definitions.find(([name]) => name === invocation.params.name);
    if (!definition) {
      journal.record('INFO', 'mcp.request.rejected', { reason: 'validation' });
      throw new PlanRequestRejected('Unknown bridge tool');
    }
    const started = performance.now();
    // 远程调用记录所用密钥的名称，便于事后区分来源；本机调用没有该字段。
    const callContext = {
      call_id: randomUUID(), tool_name: definition[0], plan_id: invocation.params.arguments?.planId,
      stage_id: invocation.params.arguments?.stageId, request_id: invocation.params.arguments?.requestId, access_key: accessKey,
    };
    journal.record('INFO', 'mcp.call.started', callContext);
    try {
      const request = definition[2].parse(invocation.params.arguments ?? {});
      const response = await definition[3](request, extra.signal);
      const text = JSON.stringify(response);
      // 记录返回大小，用于观察 Codex 每次实际拿到多少内容。
      if (definition[0] === 'plan_submit') callContext.plan_id = response.id;
      journal.record('INFO', 'mcp.call.completed', { ...callContext, duration_ms: performance.now() - started, byte_count: Buffer.byteLength(text) });
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      const expectedRejection = error instanceof PlanRequestRejected || error instanceof z.ZodError;
      journal.record(expectedRejection ? 'INFO' : 'ERROR', expectedRejection ? 'mcp.call.rejected' : 'mcp.call.failed', {
        ...callContext, duration_ms: performance.now() - started, fault: error,
        reason: error instanceof z.ZodError ? 'validation' : expectedRejection ? 'precondition' : 'internal',
      });
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
  return server;
}

const isHealthProbe = request => request.url === '/health' && request.method === 'GET';
const maximumDelayedRejections = 32;
const maximumConnections = 128;
// 远程来源最多占一半，另一半留给本机。
const maximumRemoteConnections = 64;

async function listenHttp({ host, port, guard, queue, diagnostics, journal, buildFingerprint }) {
  const activeServers = new Set();
  let delayedRejections = 0;
  const httpServer = createServer(async (request, response) => {
    const reject = (code, message, reason) => {
      journal.record('INFO', 'mcp.request.rejected', { http_status: code, reason });
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: message }));
    };
    // 不校验 Host/Origin：访问控制完全由密钥承担，健康探针同样需要密钥。
    const verdict = guard.admit({ peerAddress: request.socket.remoteAddress, authorization: request.headers.authorization });
    if (!verdict.allowed) {
      if (verdict.record) journal.record(verdict.record.level, verdict.record.event, verdict.record.fields);
      const respond = () => {
        if (response.writableEnded || response.destroyed) return;
        response.writeHead(verdict.httpStatus, { 'content-type': 'application/json',
          ...(verdict.retryAfterSeconds ? { 'retry-after': String(verdict.retryAfterSeconds) } : {}) });
        response.end(JSON.stringify({ error: verdict.httpStatus === 429 ? 'Too many failed attempts' : 'Unauthorized' }));
      };
      if (!verdict.delayMs) return respond();
      // 远程失败延迟返回以拖慢猜测；同时延迟的请求有上限，超出直接断开，避免占满资源。
      if (delayedRejections >= maximumDelayedRejections) { request.socket.destroy(); return; }
      delayedRejections++;
      setTimeout(() => { delayedRejections--; respond(); }, verdict.delayMs).unref();
      return;
    }
    if (isHealthProbe(request)) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ service: 'dsh-codex-bridge', version: bridgePackage.version, buildFingerprint }));
      return;
    }
    if (request.url !== '/mcp') return reject(404, 'Unknown endpoint', 'endpoint');
    if (request.method !== 'POST') return reject(405, 'Only MCP POST requests are supported', 'method');
    const chunks = [];
    let received = 0;
    try {
      for await (const chunk of request) {
        received += chunk.length;
        if (received > 1024 * 1024) { reject(413, 'Request exceeds 1 MiB', 'body_limit'); return; }
        chunks.push(chunk);
      }
      let envelope;
      try { envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reject(400, 'Invalid JSON request', 'invalid_request'); return; }
      const server = createMcp(queue, diagnostics, journal, verdict.accessKey === 'local' ? undefined : verdict.accessKey);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      activeServers.add(server);
      response.once('close', () => { activeServers.delete(server); server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(request, response, envelope);
    } catch (fault) {
      journal.record('ERROR', 'mcp.transport.failed', { fault });
      if (!response.headersSent) reject(500, 'MCP transport failed', 'internal');
      else response.end();
    }
  });
  httpServer.requestTimeout = 40000;
  httpServer.headersTimeout = 10000;
  httpServer.maxConnections = maximumConnections;
  httpServer.on('connection', remoteConnectionCap(maximumRemoteConnections));
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  return {
    port: httpServer.address().port,
    host,
    accessState: () => guard.state(),
    async close() {
      for (const server of activeServers) await server.close();
      const closing = new Promise(resolve => httpServer.close(resolve));
      httpServer.closeAllConnections();
      await closing;
    },
  };
}


// 这里的默认值只供测试使用；插件入口总是传入配置的 listenHost（默认 127.0.0.1）。remoteKeys 每次调用返回当前有效的远程密钥列表。
export function listenMcp({ queue, diagnostics, token, port, host = '127.0.0.1', remoteKeys = () => [], clock, journal = silentJournal, buildFingerprint }) {
  const guard = createAccessGuard({ localToken: token, remoteKeys, ...(clock ? { clock } : {}) });
  return listenHttp({ host, port, guard, queue, diagnostics, journal, buildFingerprint });
}
