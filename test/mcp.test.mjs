import { SessionBindings } from '../src/session-bindings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listenMcp } from '../src/mcp.mjs';
import { testQueue, planRequest, refresh } from './fixtures.mjs';
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DiagnosticJournal } from '../src/diagnostics.mjs';
import { loggedTools } from '../src/diagnostics.mjs';
import { stageCancelSchema, planCancelSchema } from '../src/records.mjs';

test('real MCP handshake, authenticated tools, disconnected client and review-gated execution', async t => {
  const { queue, executor } = testQueue(process.cwd());
  const logDirectory = await mkdtemp(join(tmpdir(), 'codex-mcp-logs-'));
  const journal = await new DiagnosticJournal({ directory: logDirectory, pluginVersion: '0.2.0' }).initialize();
  const token = randomBytes(32).toString('hex');
  const endpoint = await listenMcp({ queue, diagnostics: async () => ({ ready: true, compatible: true, harnessVersion: '0.2.1-rc.3', missingServices: [] }), token, port: 0, journal });
  t.after(async () => { await endpoint.close(); await queue.close(); await journal.close(); await rm(logDirectory, { recursive: true, force: true }); });
  const url = new URL('http://127.0.0.1:' + endpoint.port + '/mcp');
  assert.equal((await fetch(new URL('/health', url))).status, 401, '健康探针也需要密钥');
  assert.equal((await (await fetch(new URL('/health', url), { headers: { Authorization: 'Bearer ' + token } })).json()).service, 'dsh-codex-bridge');
  const denied = await fetch(url, { method: 'POST', body: '{}' });
  assert.equal(denied.status, 401);
  const wrongKey = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + 'x'.repeat(64) }, body: '{}' });
  assert.equal(wrongKey.status, 401);
  await assert.rejects(listenMcp({ queue, diagnostics: () => ({}), token, port: endpoint.port }), /EADDRINUSE/);
  const connect = async () => {
    const client = new Client({ name: 'bridge-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    return client;
  };
  const client = await connect();
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 18);
  assert.ok(!listed.some(tool => tool.name === 'harness_test_environment'));
  assert.deepEqual(listed.map(tool => tool.name).sort(), [...loggedTools].sort(), '日志工具名白名单与实际工具一致');
  const request = { ...planRequest(process.cwd()), execution: { reasoningEffort: 'low', maxSteps: 1 } };
  const submitted = await client.callTool({ name: 'plan_submit', arguments: request });
  assert.notEqual(submitted.isError, true);
  const plan = JSON.parse(submitted.content[0].text);
  assert.deepEqual(plan.ignoredExecutionFields, ['reasoningEffort', 'maxSteps']);
  assert.equal(plan.stages[0].executionState, 'running');
  await client.close();
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  const reconnected = await connect();
  const retried = await reconnected.callTool({ name: 'plan_submit', arguments: request });
  assert.equal(JSON.parse(retried.content[0].text).id, plan.id);
  assert.equal(executor.submissions.length, 1);
  const conflict = await reconnected.callTool({ name: 'plan_submit', arguments: { ...request, execution: { maxSteps: 2 } } });
  assert.equal(conflict.isError, true);
  const response = await reconnected.callTool({ name: 'plan_get', arguments: { planId: plan.id } });
  const returned = JSON.parse(response.content[0].text);
  assert.equal(returned.stages[0].executionState, 'awaiting_review');
  assert.equal(returned.stages[1].executionState, 'queued');
  const invalid = await reconnected.callTool({ name: 'plan_wait', arguments: { planId: plan.id, afterRevision: 0, timeoutSeconds: 31 } });
  assert.equal(invalid.isError, true);
  const exported = await reconnected.callTool({ name: 'diagnostics_export', arguments: { planId: plan.id } });
  assert.notEqual(exported.isError, true);
  const artifact = JSON.parse(exported.content[0].text);
  const capture = JSON.parse(gunzipSync(await readFile(artifact.path)));
  assert.equal(capture.runtime.harness_version, '0.2.1-rc.3');
  assert.ok(capture.events.some(entry => entry.event === 'mcp.call.completed' && entry.tool_name === 'plan_submit'));
  assert.ok(capture.events.every(entry => entry.plan_id === plan.id && !entry.peer && !entry.access_key));
  assert.ok(capture.events.some(entry => entry.event === 'mcp.call.rejected' && entry.level === 'INFO'));
  assert.equal(JSON.stringify(capture).includes(token), false);
  await reconnected.close();
});


test('真实MCP首次绑定：无授权拒绝，授权后持久绑定，重连重放复用同一会话', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'binding-mcp-')));
  const registry = new SessionBindings(join(cwd, 'bindings.json')); await registry.load();
  const { queue, executor } = testQueue(cwd, { sessionBindings: registry });
  const token = randomBytes(32).toString('hex');
  const endpoint = await listenMcp({ queue, diagnostics: () => ({}), token, port: 0 });
  t.after(async () => { await endpoint.close(); await queue.close(); await rm(cwd, { recursive: true }); });
  const connect = async () => { const client = new Client({ name: 'first-binding-test', version: '1' }); await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + endpoint.port + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } })); return client; };
  const client = await connect();
  const request = { codexThreadId: randomUUID(), requestId: randomUUID(), cwd, codexChatTitle: "pos app update", projectName: "pos" };
  const denied = await client.callTool({ name: 'session_create_and_bind', arguments: request });
  assert.equal(denied.isError, true); assert.equal(executor.sessions.size, 0);
  request.authorization = { kind: 'explicit-user-request', quote: '新建 Harness 会话并绑定当前 Codex 聊天' };
  const first = await client.callTool({ name: 'session_create_and_bind', arguments: request });
  assert.notEqual(first.isError, true); const binding = JSON.parse(first.content[0].text);
  await client.close(); const reconnected = await connect();
  const repeated = await reconnected.callTool({ name: 'session_create_and_bind', arguments: request });
  assert.equal(JSON.parse(repeated.content[0].text).sessionId, binding.sessionId); assert.equal(executor.sessions.size, 1);
  const submitted = await reconnected.callTool({ name: 'plan_submit', arguments: { ...planRequest(cwd, 1), codexThreadId: request.codexThreadId } });
  assert.notEqual(submitted.isError, true); assert.equal(JSON.parse(submitted.content[0].text).stages[0].sessionId, binding.sessionId);
  await reconnected.close();
});

test('当前尝试事件隔离、增量分页、历史兼容与权限边界通过真实MCP返回', async t => {
  const {queue,executor,store}=testQueue(process.cwd());
  const token=randomBytes(32).toString('hex');
  const endpoint=await listenMcp({queue,diagnostics:()=>({}),token,port:0});
  const client=new Client({name:'attempt-boundaries',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+endpoint.port+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}));
  t.after(async()=>{await client.close();await endpoint.close();await queue.close();});
  const call=async(name,args)=>{const reply=await client.callTool({name,arguments:args});assert.notEqual(reply.isError,true,JSON.stringify(reply));return JSON.parse(reply.content[0].text);};
  let plan=await call('plan_submit',planRequest(process.cwd(),1));
  // 提交只返回状态摘要；权限边界说明在 plan_get 的工作视图里。
  assert.equal(plan.permissionBoundaries,undefined);
  const work=await call('plan_get',{planId:plan.id});
  assert.equal(work.permissionBoundaries.workspaceRoot,process.cwd());
  assert.match(work.permissionBoundaries.writePaths,/约定的修改范围/);
  const stageId=plan.stages[0].id;const sessionId=plan.stages[0].sessionId;
  executor.finish(sessionId);await refresh(queue);
  plan=queue.get(plan.id);
  await queue.review({planId:plan.id,stageId,requestId:randomUUID(),expectedRevision:plan.revision,verdict:'revise',evidence:'Repeat within this session for pagination verification'});
  await refresh(queue);
  executor.event(sessionId,'tool/call',{name:'bash',arguments:{command:'secret-do-not-return'}});
  executor.finish(sessionId);await refresh(queue);
  const stage=queue.get(plan.id).stages[0];
  assert.ok(stage.attempt.promptSeq>0);
  // 之后同一会话的消息不属于已结束尝试，默认读取必须排除。
  executor.event(sessionId,'assistant/message',{message:{content:[{type:'text',text:'later-unrelated'}]}});
  const address={planId:plan.id,stageId};
  const latest=await call('stage_events',address);
  assert.equal(latest.scope,'attempt');assert.equal(latest.attemptRequestId,stage.attempt.requestId);
  assert.ok(latest.events.every(e=>e.seq>=stage.attempt.promptSeq&&e.seq<=stage.attempt.endSeq));
  assert.equal(latest.events[0].seq,stage.attempt.promptSeq);
  assert.equal(latest.events.at(-1).seq,stage.attempt.endSeq);
  assert.ok(latest.events.some(e=>e.toolName==='bash'));
  assert.equal(JSON.stringify(latest).includes('secret-do-not-return'),false);
  assert.equal(JSON.stringify(latest).includes('later-unrelated'),false);
  let cursor=-1;const collected=[];let more;
  do{const page=await call('stage_events',{...address,scope:'attempt',afterSeq:cursor,limit:1});collected.push(...page.events.map(e=>e.seq));cursor=page.nextSeq;more=page.hasMore;}while(more);
  assert.deepEqual(collected,latest.events.map(e=>e.seq));assert.equal(new Set(collected).size,collected.length);
  const empty=await call('stage_events',{...address,scope:'attempt',afterSeq:cursor});assert.deepEqual(empty.events,[]);assert.equal(empty.nextSeq,cursor);
  const history=await call('stage_events',{...address,scope:'session'});
  const legacy=await call('stage_events',{...address,afterSeq:-1});
  assert.deepEqual(history.events,legacy.events);assert.ok(history.events.some(e=>e.seq<stage.attempt.promptSeq));assert.ok(history.events.some(e=>e.text==='later-unrelated'));
  const pending=queue.get(plan.id);pending.stages[0].attempt.promptSeq=-1;store.commit(pending);
  assert.deepEqual((await call('stage_events',address)).events,[]);
});

test('远程密钥可调用工具，日志记录密钥名称而不记录密钥值', async t => {
  const { queue } = testQueue(process.cwd());
  const logDirectory = await mkdtemp(join(tmpdir(), 'codex-mcp-remote-'));
  const journal = await new DiagnosticJournal({ directory: logDirectory, pluginVersion: '0.6.0' }).initialize();
  const remote = { name: 'laptop', token: randomBytes(32).toString('hex') };
  let keys = [remote];
  const endpoint = await listenMcp({ queue, diagnostics: async () => ({}), token: randomBytes(32).toString('hex'), port: 0, journal, remoteKeys: () => keys });
  t.after(async () => { await endpoint.close(); await queue.close(); await journal.close(); await rm(logDirectory, { recursive: true, force: true }); });
  const client = new Client({ name: 'remote-key', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + endpoint.port + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + remote.token } } }));
  assert.notEqual((await client.callTool({ name: 'plan_list', arguments: {} })).isError, true);
  await client.close();
  keys = [];
  const revoked = await fetch('http://127.0.0.1:' + endpoint.port + '/health', { headers: { Authorization: 'Bearer ' + remote.token } });
  assert.equal(revoked.status, 401, '吊销后立即失效');
  await journal.flush();
  const log = await readFile(join(logDirectory, 'bridge.jsonl'), 'utf8');
  assert.ok(log.split('\n').some(line => line.includes('"mcp.call.completed"') && line.includes('"access_key":"laptop"')));
  assert.equal(log.includes(remote.token), false);
});

test('plan_list 不传参数可用并返回清单对象；条数越界、线程编号格式错误与未知参数被拒绝', async t => {
  const { queue } = testQueue(process.cwd());
  const token = randomBytes(32).toString('hex');
  const endpoint = await listenMcp({ queue, diagnostics: async () => ({}), token, port: 0 });
  const client = new Client({ name: 'plan-list', version: '1' });
  t.after(async () => { await client.close(); await endpoint.close(); await queue.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + endpoint.port + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  const listed = await client.callTool({ name: 'plan_list', arguments: {} });
  assert.deepEqual(JSON.parse(listed.content[0].text), { finishedOmitted: 0, unfinished: [], finished: [] });
  assert.notEqual((await client.callTool({ name: 'plan_list', arguments: { codexThreadId: randomUUID(), finishedLimit: 50 } })).isError, true);
  for (const invalid of [{ finishedLimit: 51 }, { finishedLimit: -1 }, { codexThreadId: 'not-a-uuid' }, { everything: true }]) {
    assert.equal((await client.callTool({ name: 'plan_list', arguments: invalid })).isError, true, JSON.stringify(invalid));
  }
});

test('plan_wait：等待结束到读摘要之间发生状态变化时，stateChanged 不会为假', async t => {
  const { queue, executor } = testQueue(process.cwd());
  const token = randomBytes(32).toString('hex');
  const endpoint = await listenMcp({ queue, diagnostics: async () => ({}), token, port: 0 });
  t.after(async () => { await endpoint.close(); await queue.close(); });
  const client = new Client({ name: 'bridge-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + endpoint.port + '/mcp'),
    { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  const plan = await queue.submit(planRequest(process.cwd(), 1));
  await refresh(queue);
  const seen = queue.get(plan.id).revision;
  // 在等待已经返回、摘要尚未读取时完成阶段。摘要与标志现在是同步连读，两者之间不会再插入变化；
  // 注入点因此放在等待返回之后。
  const wait = queue.wait.bind(queue);
  let injected = false;
  queue.wait = async (...args) => {
    const changed = await wait(...args);
    if (!injected) { injected = true; executor.finish(plan.stages[0].sessionId); await refresh(queue); }
    return changed;
  };
  const reply = JSON.parse((await client.callTool({ name: 'plan_wait', arguments: { planId: plan.id, afterRevision: seen, timeoutSeconds: 0 } })).content[0].text);
  assert.equal(reply.stages[0].executionState, 'awaiting_review');
  assert.equal(reply.stateChanged, true);
  assert.deepEqual(Object.keys(reply).slice(0, 2), ['stateChanged', 'id']);
});

test('stage_cancel 接受可选的尝试标识，仍拒绝未知参数', () => {
  const address = { planId: randomUUID(), stageId: randomUUID() };
  assert.deepEqual(stageCancelSchema.parse(address), address);
  const attemptRequestId = randomUUID();
  assert.equal(stageCancelSchema.parse({ ...address, attemptRequestId }).attemptRequestId, attemptRequestId);
  assert.throws(() => stageCancelSchema.parse({ ...address, attemptRequestId: 'not-a-uuid' }));
  assert.throws(() => stageCancelSchema.parse({ ...address, other: true }));
});

test('plan_cancel 接受可选的 expectedRevision，仍拒绝未知参数', () => {
  const planId = randomUUID();
  assert.deepEqual(planCancelSchema.parse({ planId }), { planId });
  assert.equal(planCancelSchema.parse({ planId, expectedRevision: 3 }).expectedRevision, 3);
  assert.throws(() => planCancelSchema.parse({ planId, expectedRevision: -1 }));
  assert.throws(() => planCancelSchema.parse({ planId, other: true }));
});
