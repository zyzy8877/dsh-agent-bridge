import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { SessionBindings } from '../src/session-bindings.mjs';
import { HarnessSessions } from '../src/harness.mjs';
import { WorkspaceRegistrations } from '../src/workspace-registrations.mjs';
import { PlanQueue } from '../src/queue.mjs';
import { listenMcp } from '../src/mcp.mjs';
import { openPlanStore } from '../src/plan-store.mjs';
import { hostRequire as resolveHostRequire } from '../scripts/host-location.mjs';

// 每个阶段由独立进程运行；只挂载临时存储和原生工作区，不挂载模型、真实会话或桌面服务。
const [rootArgument, phase] = process.argv.slice(2);
assert.ok(['create', 'restart', 'restart-again'].includes(phase));
const root = await realpath(rootArgument);
const suffix = relative(await realpath(tmpdir()), root);
assert.ok(suffix.startsWith('dsh-isolated-naming-') && !isAbsolute(suffix) && !suffix.includes('..'));
const hostRequire = resolveHostRequire();
const { Context } = hostRequire('@deepseek-ai/cordis');
const ctx = new Context();
const virtualPath = join(root, 'virtual-sessions.json');
let savedSessions;
try { savedSessions = JSON.parse(await readFile(virtualPath, 'utf8')); }
catch (fault) { if (fault.code !== 'ENOENT') throw fault; savedSessions = []; }
const virtualSessions = new Map(savedSessions.map(session => [session.id, session]));
const hydrated = new Map();
let creations = 0; let renames = 0;
const flush = async () => writeFile(virtualPath, JSON.stringify([...virtualSessions.values()], null, 2) + '\n');
const sessionFor = id => {
  if (!virtualSessions.has(id)) return undefined;
  if (!hydrated.has(id)) {
    const stored = virtualSessions.get(id);
    hydrated.set(id, { header: stored.header, append() {
      assert.fail('桥接绑定不应写入宿主权限事件');
    } });
  }
  return hydrated.get(id);
};
const provide = (name, service) => { ctx.provide(name); ctx.set(name, service); };
provide('sessionPersistence', {
  list: async () => [...virtualSessions.values()].map(session => ({ header: session.header })),
  stat: async id => virtualSessions.get(id)?.header,
});
provide('sessions', { get: sessionFor, list: () => [...virtualSessions.keys()].map(sessionFor), flush });
provide('agents', { get: id => virtualSessions.has(id) ? { id, status: 'idle' } : undefined });
provide('agentDefaultModel', { currentSelection: () => ({ provider: 'isolated', model: 'never-called' }) });
provide('llm', { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }] } }) });
provide('sessionController', {
  resolveAgent: async id => {
    assert.ok(virtualSessions.has(id));
    return { agent: { id, status: 'idle', model: { current: () => virtualSessions.get(id).route, select: route => { virtualSessions.get(id).route = route; } } } };
  },
  async create({ sessionId, workspaceId }) {
    assert.ok(!virtualSessions.has(sessionId));
    const workspace = ctx.workspaceRegistry.list().find(entry => entry.id === workspaceId);
    assert.ok(workspace);
    virtualSessions.set(sessionId, { id: sessionId, header: { id: sessionId, cwd: ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId),
      version: 4, createdAt: Date.now(), isSeeded: false }, title: '', mode: 'workspace-write' });
    creations++; await flush(); await workspace.attachSession(sessionId);
    return { sessionId };
  },
  async rename({ sessionId, title }) { virtualSessions.get(sessionId).title = title; renames++; await flush(); },
  prompt() { assert.fail('隔离测试禁止模型派发'); },
});
let endpoint; let queue;
const reports = [];
try {
  for (const [name, config] of [['dsh-storage', {}], ['dsh-storage-json', { root: join(root, 'native-storage') }],
    ['dsh-storage-domain', { backend: 'json', routes: {} }], ['dsh-workspace', {}]]) {
    const plugin = hostRequire('@deepseek-ai/' + name); await ctx.plugin(plugin.default ?? plugin, config).await();
  }
  const executor = new HarnessSessions(ctx, () => {});
  executor.workspaceRegistrations = new WorkspaceRegistrations(join(root, 'workspace-history.json'));
  await executor.workspaceRegistrations.load(executor.registeredWorkspacePaths());
  const bindings = new SessionBindings(join(root, 'bindings.json')); await bindings.load();
  queue = new PlanQueue({ store: openPlanStore(':memory:'), executor, allowedRoots: [root], sessionBindings: bindings,
    compatible: true, reportFailure: fault => { throw fault; } });
  const token = randomBytes(32).toString('hex');
  endpoint = await listenMcp({ queue, token, port: 0, diagnostics: () => ({ isolated: true }) });
  const call = async (name, args) => {
    const response = await fetch('http://127.0.0.1:' + endpoint.port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = await response.json(); assert.ok(!envelope.error, JSON.stringify(envelope.error));
    return envelope.result;
  };
  const success = reply => { assert.notEqual(reply.isError, true, JSON.stringify(reply)); return JSON.parse(reply.content[0].text); };
  const rejected = (reply, pattern) => { assert.equal(reply.isError, true); assert.match(JSON.stringify(reply), pattern); };
  const statePath = join(root, 'scenario.json');
  if (phase === 'create') {
    const cwd = join(root, 'checkout'); await mkdir(cwd);
    const request = { codexThreadId: randomUUID(), requestId: randomUUID(), cwd, projectName: 'pos', codexChatTitle: 'pos app update' };
    rejected(await call('session_create_and_bind', request), /EXPLICIT_USER_REQUEST_REQUIRED/);
    request.authorization = { kind: 'explicit-user-request', quote: '隔离测试夹具：允许创建虚拟会话' };
    const { codexChatTitle, ...missing } = request;
    rejected(await call('session_create_and_bind', missing), /CODEX_CHAT_TITLE_REQUIRED/);
    rejected(await call('session_create_and_bind', { ...request, codexChatTitle: request.codexThreadId }), /CODEX_CHAT_TITLE_REQUIRED/);
    assert.equal(creations, 0); assert.equal(ctx.workspaceRegistry.list().length, 0);
    const [first, duplicate] = await Promise.all([call('session_create_and_bind', request), call('session_create_and_bind', request)]);
    const bound = success(first); assert.equal(success(duplicate).sessionId, bound.sessionId);
    assert.equal(creations, 1); assert.equal(renames, 1);
    assert.equal(virtualSessions.get(bound.sessionId).title, 'pos app update');
    const workspace = await ctx.workspaceRegistry.resolveByPath(cwd);
    assert.equal(workspace.title, 'codex-pos'); assert.deepEqual(workspace.sessionIds, [bound.sessionId]);
    const other = { ...request, codexThreadId: randomUUID(), requestId: randomUUID(), codexChatTitle: '第二个聊天' };
    const second = success(await call('session_create_and_bind', other));
    assert.notEqual(second.sessionId, bound.sessionId); assert.equal(ctx.workspaceRegistry.list().length, 1);
    assert.deepEqual(new Set(workspace.sessionIds), new Set([bound.sessionId, second.sessionId]));
    const projectlessCwd = join(root, 'research'); await mkdir(projectlessCwd);
    const projectless = { ...request, codexThreadId: randomUUID(), requestId: randomUUID(), cwd: projectlessCwd, codexChatTitle: '资料调查' };
    delete projectless.projectName;
    const third = success(await call('session_create_and_bind', projectless));
    assert.equal((await ctx.workspaceRegistry.resolveByPath(projectlessCwd)).title, 'codex-research');
    assert.equal(virtualSessions.get(third.sessionId).title, '资料调查');
    await writeFile(statePath, JSON.stringify({ requests: [request, other, projectless], sessionIds: [bound.sessionId, second.sessionId, third.sessionId],
      workspaceIds: ctx.workspaceRegistry.list().map(entry => entry.id) }, null, 2));
    reports.push('未授权/无标题/ID标题拒绝；并发重复请求只创建一次；同目录多聊天共用工作区但会话ID独立；无项目回退目录名');
  } else {
    const scenario = JSON.parse(await readFile(statePath, 'utf8'));
    assert.deepEqual(ctx.workspaceRegistry.list().map(entry => entry.id), scenario.workspaceIds);
    for (const [index, request] of scenario.requests.entries()) {
      const persisted = success(await call('session_binding_get', { codexThreadId: request.codexThreadId }));
      assert.equal(persisted.state, 'ready'); assert.equal(persisted.sessionId, scenario.sessionIds[index]);
      assert.equal(virtualSessions.get(persisted.sessionId).title, request.codexChatTitle);
      assert.equal((await ctx.workspaceRegistry.resolveByPath(request.cwd)).title, request.projectName ? 'codex-' + request.projectName : 'codex-research');
      const replay = success(await call('session_create_and_bind', request));
      assert.equal(replay.sessionId, persisted.sessionId); assert.equal(replay.outcome, 'reused');
      const legacyReplay = success(await call('session_create_and_bind', { requestId: randomUUID(), codexThreadId: request.codexThreadId, cwd: request.cwd }));
      assert.equal(legacyReplay.sessionId, persisted.sessionId);
      const renamedRequest = success(await call('session_create_and_bind', { ...request, requestId: randomUUID(), codexChatTitle: '不得自动覆盖原名', projectName: '不得自动覆盖项目名' }));
      assert.equal(renamedRequest.sessionId, persisted.sessionId);
      assert.equal(virtualSessions.get(persisted.sessionId).title, request.codexChatTitle);
    }
    const first = scenario.requests[0];
    rejected(await call('session_create_and_bind', { ...first, cwd: root, requestId: randomUUID() }), /SESSION_BINDING_CWD/);
    const incompatible = bindings.registrations.map((entry, index) => index === 1 ? { ...entry, sessionId: scenario.sessionIds[0] } : entry);
    const corruptPath = join(root, 'duplicate-binding.json');
    await writeFile(corruptPath, JSON.stringify({ version: 1, registrations: incompatible }));
    await assert.rejects(new SessionBindings(corruptPath).load(), /SESSION_BINDING_CONFLICT/);
    assert.equal(creations, 0); assert.equal(renames, 0);
    reports.push('独立进程重启后磁盘恢复名称/工作区/绑定；原请求与旧格式重放不创建或改名；目录冲突和重复sessionId拒绝');
  }
  assert.equal(new Set(bindings.ready.map(entry => entry.sessionId)).size, bindings.ready.length);
  const summary = { phase, pid: process.pid, passed: true, nativeHostVersion: hostRequire('@deepseek-ai/dsh/package.json').version,
    bindingCount: bindings.ready.length, workspaceCount: ctx.workspaceRegistry.list().length,
    virtualSessionCount: virtualSessions.size, creations, renames, realHarnessSessionCreations: 0, modelCalls: 0,
    tests: reports, persistenceDigest: createHash('sha256').update(await readFile(join(root, 'bindings.json'))).digest('hex') };
  await writeFile(join(root, phase + '-verification.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary));
} finally {
  if (endpoint) await endpoint.close();
  if (queue) await queue.close();
  await ctx.fiber.dispose();
}
