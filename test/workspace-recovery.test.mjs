import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessSessions } from '../src/harness.mjs';
import { WorkspaceRegistrations } from '../src/workspace-registrations.mjs';
import { mkdtemp, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testQueue, planRequest, refresh, reviewRequest } from './fixtures.mjs';

function workspaceFixture(executor) {
  const workspaces = new Map();
  const calls = { create: 0, attach: 0 };
  const registry = {
    archivedSessionIds: [],
    // 与宿主 0.4 的模型一致：工作区对象上没有目录，这里用目录本身当环境标识。
    environments: { mainDirectory: environmentId => environmentId },
    async resolveByPath(cwd) { return workspaces.get(cwd); },
    resolveBySession(id) { return [...workspaces.values()].find(workspace => workspace.sessionIds.includes(id)); },
    list() { return [...workspaces.values()]; },
    async create(cwd, title) {
      calls.create++;
      const workspace = { id: cwd, defaultEnvironmentId: cwd, title, sessionIds: [],
        async attachSession(id) { calls.attach++; this.sessionIds.push(id); } };
      workspaces.set(cwd, workspace); return workspace;
    },
  };
  const native = new HarnessSessions({ workspaceRegistry: registry }, () => {});
  native.exists = id => executor.exists(id);
  return { native, registry, workspaces, calls };
}

test('存在的用户工作区保留名称/sourceGroup，读取历史和阶段不重新挂接', async () => {
  const initial = testQueue(process.cwd()); const fixture = workspaceFixture(initial.executor);
  const workspace = await fixture.registry.create(process.cwd(), '用户修改后的名称');
  await initial.executor.create('existing'); await initial.executor.create('archived');
  fixture.registry.archivedSessionIds = ['archived'];
  const plan = { cwd: process.cwd(), sourceGroup: '原始 Codex 分组', stages: ['existing', 'existing', 'archived', 'not-created'].map(sessionId => ({ sessionId, reviewState: 'pending', executionState: 'queued' })) };
  const restored = await fixture.native.workspaceAssociation(plan);
  await fixture.native.workspaceAssociation({ ...plan, sourceGroup: '另一历史计划', stages: [...plan.stages] });
  assert.equal(workspace.title, '用户修改后的名称');
  assert.equal(restored.sourceGroup, '原始 Codex 分组');
  assert.deepEqual(workspace.sessionIds, []);
  assert.deepEqual(fixture.calls, { create: 1, attach: 0 });
  assert.deepEqual(fixture.registry.archivedSessionIds, ['archived']);
  await initial.queue.close();
});

test('查询及普通提交都不创建工作区，活动主任务保持运行', async () => {
  const initial = testQueue(process.cwd()); const fixture = workspaceFixture(initial.executor);
  initial.executor.workspaceAssociation = plan => fixture.native.workspaceAssociation(plan);
  const plan = await initial.queue.submit(planRequest(process.cwd(), 1));
  const requests = initial.executor.submissions.length;
  for (let i = 0; i < 3; i++) {
    assert.equal((await initial.queue.inspect(plan.id)).workspaceAssociation.state, 'unregistered');
    await initial.queue.list({ finishedLimit: 5 }); await refresh(initial.queue);
  }
  assert.equal(initial.executor.sessions.get(plan.stages[0].sessionId).running, true);
  assert.equal(initial.executor.submissions.length, requests);
  assert.deepEqual(fixture.calls, { create: 0, attach: 0 });
  await initial.queue.close();
});

test('旧数据缺少标记时保守迁移；删除后首次绑定路径也不能补建，显式恢复不改变会话分组', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-history-')));
  t.after(() => rm(root, { recursive: true }));
  const path = join(root, 'history.json');
  const initial = testQueue(root); const fixture = workspaceFixture(initial.executor);
  const history = new WorkspaceRegistrations(path);
  await history.load([root]); fixture.native.workspaceRegistrations = history;
  assert.equal(fixture.workspaces.size, 0, '旧历史播种不登记原生工作区');
  await assert.rejects(fixture.native.createWorkspace(root, '旧分组'), /WORKSPACE_RESTORE_REQUIRED/);
  const reopened = new WorkspaceRegistrations(path); await reopened.load([]);
  fixture.native.workspaceRegistrations = reopened;
  await assert.rejects(fixture.native.createWorkspace(root), /WORKSPACE_RESTORE_REQUIRED/);
  assert.equal(fixture.calls.create, 0);
  // 唯一恢复动作由用户通过原生入口完成；桥接不能自行清除缺席状态。
  const restored = await fixture.registry.create(root, '用户明确恢复');
  await initial.executor.create('kept-session');
  const plan = { cwd: root, stages: [{ sessionId: 'kept-session', executionState: 'queued', reviewState: 'pending' }] };
  await fixture.native.workspaceAssociation(plan); await fixture.native.workspaceAssociation(plan);
  assert.equal((await fixture.native.createWorkspace(root)).id, restored.id);
  assert.deepEqual(fixture.calls, { create: 1, attach: 0 });
  fixture.workspaces.delete(root);
  await assert.rejects(fixture.native.createWorkspace(root), /WORKSPACE_RESTORE_REQUIRED/);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).knownPaths, [root]);
  await initial.queue.close();
});

test('明确首次创建的新目录可以登记，但之后删除不会被重复首次创建恢复', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-first-use-')));
  t.after(() => rm(root, { recursive: true }));
  const initial = testQueue(root); const fixture = workspaceFixture(initial.executor);
  const path = join(root, 'history.json'); const history = new WorkspaceRegistrations(path);
  await history.load([]); fixture.native.workspaceRegistrations = history;
  await fixture.native.createWorkspace(root, '新任务');
  fixture.workspaces.delete(root);
  const restarted = new WorkspaceRegistrations(path); await restarted.load([]); fixture.native.workspaceRegistrations = restarted;
  await assert.rejects(fixture.native.createWorkspace(root, '新任务'), /WORKSPACE_RESTORE_REQUIRED/);
  assert.equal(fixture.calls.create, 1);
  await initial.queue.close();
});

for (const state of ['completed', 'cancelled', 'unfinished']) {
  test(`删除 ${state} 计划工作区后，启动恢复不得根据旧会话重建`, async () => {
    const cwd = process.cwd();
    const initial = testQueue(cwd); const workspace = workspaceFixture(initial.executor);
    await workspace.registry.create(cwd, '用户工作区');
    const plan = await initial.queue.submit(planRequest(cwd, 1));
    if (state === 'completed') {
      initial.executor.finish(plan.stages[0].sessionId); await refresh(initial.queue);
      await initial.queue.review(reviewRequest(initial.queue.get(plan.id)));
    } else if (state === 'cancelled') {
      await initial.queue.cancel({ planId: plan.id, stageId: plan.stages[0].id }); await refresh(initial.queue);
    }
    workspace.workspaces.delete(cwd);
    await initial.queue.close();
    for (let restart = 0; restart < 2; restart++) {
      const restored = testQueue(cwd, initial);
      try {
        await restored.queue.start();
        assert.equal(workspace.workspaces.size, 0, '恢复不得把用户删除的工作区重新登记');
        assert.equal(workspace.calls.create, 1, '只能有删除前用户创建的那一次');
        assert.equal(initial.executor.sessions.size, 1);
        if (state === 'unfinished') assert.equal(initial.executor.sessions.get(plan.stages[0].sessionId).running, true);
      } finally { await restored.queue.close(); }
    }
  });
}


test('路径历史损坏只阻止创建，不覆盖损坏文件或中断已有工作区关联', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-corrupt-history-')));
  t.after(() => rm(root, { recursive: true }));
  const path = join(root, 'history.json'); await writeFile(path, 'corrupt');
  const history = new WorkspaceRegistrations(path); await assert.rejects(history.load([root]));
  const initial = testQueue(root); const fixture = workspaceFixture(initial.executor); fixture.native.workspaceRegistrations = history;
  await assert.rejects(fixture.native.createWorkspace(root), /WORKSPACE_HISTORY_UNAVAILABLE/);
  await fixture.registry.create(root, '已有工作区'); await initial.executor.create('running-session');
  const plan = { cwd: root, stages: [{ sessionId: 'running-session', reviewState: 'pending', executionState: 'running' }] };
  await fixture.native.workspaceAssociation(plan);
  assert.deepEqual(fixture.workspaces.get(root).sessionIds, []);
  assert.equal(await readFile(path, 'utf8'), 'corrupt');
  await initial.queue.close();
});
