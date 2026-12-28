import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// 凭据解析、请求错误和模型正文都可能包含不适合 CI 日志的内容。
export async function connectBridge({ home, port, credentials, child, version, distribution, fingerprint }) {
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  async function rpc(method, params) {
    const response = await fetch(base + '/mcp', { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
    assert.equal(response.status, 200, 'MCP ' + method);
    const message = await response.json();
    assert(!message.error, 'MCP 协议失败 ' + method);
    return message.result;
  }
  async function call(name, args = {}) {
    const reply = await rpc('tools/call', { name, arguments: args });
    if (reply.isError) {
      const reason = reply.content?.[0]?.text?.match(/^[A-Z][A-Z_]{3,60}/)?.[0] ?? 'TOOL_ERROR';
      throw new Error(name + ' ' + reason);
    }
    return JSON.parse(reply.content.find(item => item.type === 'text').text);
  }

  const deadline = Date.now() + 60000;
  const file = join(home, '.credentials.yaml');
  let ready;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('DSH 在就绪前退出 ' + (child.exitCode ?? child.signalCode));
    await sleep(250);
    try {
      const token = credentials.parseCredentialsDocument(await readFile(file, 'utf8'), file).records.get('codex-bridge/mcp-access')?.payload?.token;
      if (!token) continue;
      const health = await fetch(base + '/health', { redirect: 'error', signal: AbortSignal.timeout(2000) });
      assert.equal(health.status, 401, '未授权健康查询须被拒绝');
      headers.authorization = 'Bearer ' + token;
      const info = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-ci', version: '1' } });
      headers['MCP-Protocol-Version'] = info.protocolVersion;
      ready = await call('harness_status');
      if (ready.startupFailure || ready.queueFailure || ready.hostContract?.satisfied === false) throw new Error('宿主契约或启动检查失败');
      if (ready.compatible && ready.running && ready.hostContract?.satisfied === true) break;
    } catch (fault) {
      if (fault.code !== 'ENOENT' && fault.cause?.code !== 'ECONNREFUSED') throw fault;
    }
  }
  assert(ready?.compatible && ready.running && ready.hostContract.satisfied, '真实宿主未就绪');
  assert.equal(ready.harnessVersion, version);
  assert.equal(ready.distribution, distribution);
  assert.equal(ready.buildFingerprint, fingerprint);
  const tools = await rpc('tools/list', {});
  for (const name of ['session_create_and_bind', 'plan_submit', 'plan_wait', 'stage_review', 'plan_review']) {
    assert(tools.tools.some(tool => tool.name === name), '缺少 MCP 工具 ' + name);
  }
  return call;
}

export async function runTask(call, cwd, model) {
  const codexThreadId = randomUUID();
  const binding = await call('session_create_and_bind', { codexThreadId, requestId: randomUUID(), cwd,
    codexChatTitle: '隔离测试会话', projectName: 'bridge-ci',
    authorization: { kind: 'explicit-user-request', quote: '真实 DSH 加本地模拟模型集成测试，仅在临时目录创建测试会话' } });
  assert(binding.sessionId);
  const request = {
    requestId: randomUUID(), codexThreadId, title: '本地模型集成测试', cwd, sourceGroup: 'bridge-ci',
    contract: { objective: '验证本地模型响应', criteria: [{ id: 'reply', description: '响应与模拟服务独立生成的标记一致' }], permissionCeiling: 'read-only', writePaths: [] },
    stages: [{ title: '核对响应', instructions: '只回复测试文本，不执行工具。请求标记 ' + model.marker, acceptance: '核对随机响应',
      access: 'read-only', writePaths: [] }],
  };
  let plan = await call('plan_submit', request);
  const planId = plan.id;
  assert.equal((await call('plan_submit', request)).id, planId, '重复提交产生了新任务');
  const deadline = Date.now() + 65000;
  while (Date.now() < deadline) {
    plan = await call('plan_get', { planId });
    const state = plan.stages[0].executionState;
    if (state === 'awaiting_review') break;
    if (!['queued', 'submitting', 'running', 'waiting_background'].includes(state)) {
      throw new Error('任务未进入待审 ' + state + ' ' + (plan.stages[0].attempt?.failure?.category ?? 'unknown'));
    }
    await call('plan_wait', { planId, afterRevision: plan.revision, timeoutSeconds: 2 });
  }
  const stage = plan.stages[0];
  assert.equal(stage.executionState, 'awaiting_review');
  assert.equal(stage.sessionId, binding.sessionId);
  assert(model.counts.matched > 0, '本地模型未收到本次请求标记');
  assert.equal(model.counts.rejected, 0);
  assert(stage.attempt.finalText?.trim() === model.answer, '任务回复不匹配');
  assert.deepEqual(await readdir(cwd), [], '只读任务在项目中留下了文件');
  const evidence = '本地模拟模型的请求和独立随机回复均已核实';
  const evidenceItems = [{ id: 'mock-response', kind: 'observation', verifiedBy: 'codex', summary: evidence,
    assertions: [{ expected: model.answer, observed: stage.attempt.finalText.trim() }] }];
  const reviewed = await call('stage_review', { requestId: randomUUID(), planId, stageId: stage.id, verdict: 'pass',
    expectedRevision: plan.revision, evidence, evidenceItems });
  assert.equal(reviewed.completion, 'ready_for_final_review');
  const done = await call('plan_review', { requestId: randomUUID(), planId, expectedRevision: reviewed.revision,
    verdict: 'pass', evidence, evidenceItems, backgroundDisposition: '只读测试无后台任务',
    criteria: [{ criterionId: 'reply', verdict: 'pass', evidenceIds: ['mock-response'], explanation: evidence }] });
  assert.equal(done.completion, 'completed');
  return { planId, codexThreadId, sessionId: binding.sessionId, revision: done.revision };
}

export async function verifyRestart(call, saved, model) {
  const binding = await call('session_binding_get', { codexThreadId: saved.codexThreadId });
  assert.equal(binding.sessionId, saved.sessionId);
  const plan = await call('plan_record', { planId: saved.planId });
  assert.equal(plan.completion, 'completed');
  assert.equal(plan.stages[0].sessionId, saved.sessionId);
  assert.equal(plan.revision, saved.revision);
  assert(plan.stages[0].attempt.finalText?.trim() === model.answer, '重启后回复丢失');
}
