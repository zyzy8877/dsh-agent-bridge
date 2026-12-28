import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HarnessSessions } from '../src/harness.mjs';
import { submitSchema } from '../src/records.mjs';
import { planRequest } from './fixtures.mjs';

function registryFixture() {
  const workspaces = [];
  const sessions = new Map();
  const created = []; const renamed = [];
  // 与宿主 0.4 的模型一致：工作区对象上没有目录，目录要经它的默认环境去查。
  const mainDirectories = new Map();
  const registry = {
    environments: { mainDirectory: environmentId => mainDirectories.get(environmentId) },
    async resolveByPath(cwd) { return workspaces.find(workspace => mainDirectories.get(workspace.defaultEnvironmentId) === cwd); },
    resolveBySession(id) { return workspaces.find(workspace => workspace.sessionIds.includes(id)); },
    list() { return workspaces; },
    async create(cwd, title) {
      const workspace = {
        id: randomUUID(), defaultEnvironmentId: randomUUID(), title, sessionIds: [],
        async attachSession(sessionId) {
          assert.equal(sessions.get(sessionId).cwd, cwd, 'Native grouping must not change the recorded cwd');
          if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId);
        },
      };
      mainDirectories.set(workspace.defaultEnvironmentId, cwd);
      workspaces.push(workspace);
      return workspace;
    },
  };
  const ctx = {
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set() {} },
    workspaceRegistry: registry,
    sessions: { get: id => sessions.get(id), async flush() {} },
    sessionPersistence: { async stat(id) { return sessions.get(id); } },
    sessionController: {
      async create(request) {
        const workspace = workspaces.find(workspace => workspace.id === request.workspaceId);
        assert.ok(workspace);
        assert.equal(request.cwd, undefined, 'Native create accepts workspaceId or cwd, never both');
        const cwd = mainDirectories.get(workspace.defaultEnvironmentId);
        sessions.set(request.sessionId, { id: request.sessionId, cwd, header: { cwd } });
        await workspace.attachSession(request.sessionId);
        created.push(request);
        return { sessionId: request.sessionId };
      },
      async rename(request) { renamed.push(request); },
    },
  };
  return { executor: new HarnessSessions(ctx, () => {}), registry, workspaces, sessions, created, renamed };
}

test('Codex source group creates a reusable codex- workspace and preserves cwd', async () => {
  const { executor, workspaces, sessions } = registryFixture();
  await executor.createWorkspace('/projects/pos', 'pos');
  const first = randomUUID(); const second = randomUUID();
  await executor.create(first, '/projects/pos', 'stage one');
  await executor.create(second, '/projects/pos', 'stage two');
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].title, 'codex-pos');
  assert.deepEqual(workspaces[0].sessionIds, [first, second]);
  assert.equal(sessions.get(first).cwd, '/projects/pos');
});

test('状态查询不重新挂接已脱离工作区的会话', async () => {
  const { executor, registry, workspaces, sessions, created } = registryFixture();
  const first = randomUUID(); const second = randomUUID(); const queued = randomUUID();
  sessions.set(first, { cwd: '/projects/demo' });
  sessions.set(second, { cwd: '/projects/demo' });
  await registry.create('/projects/demo', '保留原名');
  const plan = { cwd: '/projects/demo', stages: [first, second, queued].map(sessionId => ({ sessionId })) };
  assert.equal((await executor.workspaceAssociation(plan)).state, 'detached');
  assert.equal((await executor.workspaceAssociation(plan)).state, 'detached');
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].title, '保留原名');
  assert.deepEqual(workspaces[0].sessionIds, []);
  assert.equal(created.length, 0);
});

test('different directories sharing a source name get unambiguous native groups', async () => {
  const { executor, workspaces } = registryFixture();
  await executor.createWorkspace('/projects/repo', 'payments');
  await executor.createWorkspace('/worktree/repo', 'payments');
  await executor.createWorkspace('/another/repo', 'payments');
  assert.equal(workspaces[0].title, 'codex-payments');
  assert.equal(workspaces[1].title, 'codex-payments · repo');
  assert.match(workspaces[2].title, /^codex-payments · repo \([a-f0-9]{8}\)$/);
  assert.equal((await executor.createWorkspace('/worktree/repo', 'payments')).id, workspaces[1].id);
});

test('an unrelated native workspace is never renamed or overwritten', async () => {
  const { executor, registry, workspaces } = registryFixture();
  await registry.create('/projects/pos', 'My existing project');
  assert.equal((await executor.createWorkspace('/projects/pos', 'pos')).title, 'My existing project');
  assert.equal(workspaces[0].title, 'My existing project');
  assert.equal(workspaces.length, 1);
});

test('sourceGroup is optional for existing clients and rejects multiline labels at the boundary', () => {
  const request = planRequest('/projects/pos');
  assert.equal(submitSchema.parse(request).sourceGroup, undefined);
  assert.equal(submitSchema.parse({ ...request, sourceGroup: ' pos ' }).sourceGroup, 'pos');
  assert.throws(() => submitSchema.parse({ ...request, sourceGroup: 'pos\nother' }));
});


test('首次创建直接采用聊天标题并传入项目名称；无分组回退到目录名', async () => {
  const { executor, workspaces, renamed } = registryFixture();
  const sessionId = randomUUID();
  await executor.create(sessionId, '/projects/checkout', 'pos app update', 'pos');
  assert.equal(workspaces[0].title, 'codex-pos');
  assert.deepEqual(renamed, [{ sessionId, title: 'pos app update' }]);
  await executor.createWorkspace('/projects/research');
  assert.equal(workspaces[1].title, 'codex-research');
});
