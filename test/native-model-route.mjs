import assert from 'node:assert/strict';
import { HarnessSessions } from '../src/harness.mjs';
import { hostRequire as resolveHostRequire } from '../scripts/host-location.mjs';

const hostRequire = resolveHostRequire();
const { AgentModel } = hostRequire('@deepseek-ai/dsh-agent');
const sessions = new Map(); const agents = new Map(); const recorded = []; const titles = [];
const route = { provider: 'isolated-provider', model: 'session-model', reasoningEffort: 'max' };
function virtualSession(id) {
  const selection = { pending: null, lastUsed: null };
  const session = { header: { id, cwd: '/isolated-workspace' }, append(type, payload) {
    recorded.push({ id, type, payload });
    if (type === 'model/selection') selection.pending = payload;
  } };
  const agent = { id, status: 'idle', model: new AgentModel(() => selection, session, route) };
  sessions.set(id, session);
  return agent;
}
const coldAgent = virtualSession('existing-virtual-session');
const ctx = {
  agents, sessions: { get: id => sessions.get(id), flush: async () => {} },
  sessionPersistence: { stat: async id => sessions.get(id)?.header },
  workspaceRegistry: { resolveByPath: async () => ({ id: 'virtual-workspace', defaultEnvironmentId: 'virtual-environment', title: '用户名称' }) },
  permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set() {} },
  agentDefaultModel: { currentSelection() { assert.fail('不能以全局默认覆盖原会话'); } },
  sessionController: {
    resolveAgent: async id => {
      const agent = id === coldAgent.id ? coldAgent : agents.get(id);
      assert.ok(agent); agents.set(id, agent); return { agent };
    },
    create: async ({ sessionId }) => { agents.set(sessionId, virtualSession(sessionId)); return { sessionId }; },
    rename: async request => { titles.push(request); },
    selectModel() { assert.fail('不能写全局模型默认'); },
    prompt() { assert.fail('不能调用模型'); },
  },
};
const adapter = new HarnessSessions(ctx, () => {});
await adapter.prepareExisting(coldAgent.id, '/isolated-workspace');
assert.deepEqual(coldAgent.model.current(), route);
const next = { ...route, model: 'explicit-session-model', reasoningEffort: 'high' };
coldAgent.model.select(next);
await adapter.prepareExisting(coldAgent.id, '/isolated-workspace');
await adapter.create('new-virtual-session', '/isolated-workspace', '原聊天名称', 'project');
assert.deepEqual(coldAgent.model.current(), next);
assert.deepEqual(agents.get('new-virtual-session').model.current(), route);
assert.deepEqual(titles, [{ sessionId: 'new-virtual-session', title: '原聊天名称' }]);
assert.deepEqual(recorded, [{ id: coldAgent.id, type: 'model/selection', payload: next }]);
console.log('PASS: 宿主模型选择在会话恢复与首次创建时保持原生行为。');
