import { mkdtemp, realpath, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HarnessSessions } from '../src/harness.mjs';
import { WorkspaceRegistrations } from '../src/workspace-registrations.mjs';
import { hostContract, hostProperties, hostPropertyMethods } from '../src/host-contract.mjs';
import { hostRequire as resolveHostRequire } from '../scripts/host-location.mjs';

const hostRequire = resolveHostRequire();
const { Context } = hostRequire('@deepseek-ai/cordis');
const root = await realpath(await mkdtemp(join(tmpdir(), 'native-workspace-removal-')));
const cwd = join(root, 'project'); await mkdir(cwd);
const sessionId = randomUUID(); const headers = [];
const plan = { cwd, sourceGroup: 'Original Codex Group', stages: [{ sessionId, executionState: 'running', reviewState: 'pending' }] };
let ctx;

async function restart() {
  if (ctx) await ctx.fiber.dispose();
  ctx = new Context();
  for (const [name, config] of [['dsh-storage', {}], ['dsh-storage-json', { root: join(root, 'storage') }], ['dsh-storage-domain', { backend: 'json', routes: {} }]]) {
    const plugin = hostRequire('@deepseek-ai/' + name); await ctx.plugin(plugin.default ?? plugin, config).await();
  }
  ctx.provide('sessionPersistence'); ctx.set('sessionPersistence', {
    list: async () => headers.map(header => ({ header })), stat: async id => headers.find(header => header.id === id),
  });
  ctx.provide('sessions'); ctx.set('sessions', { list: () => [], get: () => undefined });
  await ctx.plugin(hostRequire('@deepseek-ai/dsh-workspace').default, {}).await();
  const executor = new HarnessSessions(ctx, () => {});
  executor.workspaceRegistrations = new WorkspaceRegistrations(join(root, 'workspace-history.json'));
  await executor.workspaceRegistrations.load([...executor.registeredWorkspacePaths(), plan.cwd]);
  return executor;
}

try {
  let executor = await restart();
  // 启动自检查的是上下文里取到的服务实例，不是类：契约里工作区登记的方法与属性在真实实例上都要查得到，
  // 属性只查存在、不读取。
  const liveRegistry = ctx.get('workspaceRegistry');
  for (const method of hostContract.workspaceRegistry) assert.equal(typeof liveRegistry[method], 'function', '真实的 workspaceRegistry 实例上没有方法 ' + method);
  for (const property of hostProperties.workspaceRegistry) assert.ok(property in Object(liveRegistry), '真实的 workspaceRegistry 实例上没有属性 ' + property);
  for (const [property, methods] of Object.entries(hostPropertyMethods.workspaceRegistry)) {
    for (const method of methods) assert.equal(typeof liveRegistry[property][method], 'function', '真实的 workspaceRegistry.' + property + ' 上没有方法 ' + method);
  }
  assert.deepEqual([...liveRegistry.archivedSessionIds], [], '新建的登记没有归档会话');
  const original = await ctx.workspaceRegistry.create(cwd, '用户命名');
  // 契约只查得到服务自己的成员。适配器还读服务返回的工作区对象，这里对着真实对象核对：
  // 0.4.0 移除 Workspace.path 时，契约核对和其余原生测试都没有发现。
  for (const member of ['id', 'title', 'sessionIds', 'defaultEnvironmentId']) assert.ok(member in original, '真实的工作区对象上没有 ' + member);
  assert.deepEqual(executor.registeredWorkspacePaths(), [cwd], '已登记工作区的目录要能读出来');
  assert.equal(ctx.workspaceRegistry.resolveBySession(sessionId), undefined, '还没有会话加入');
  headers.push({ id: sessionId, cwd, version: 4, createdAt: Date.now(), isSeeded: false });
  await original.attachSession(sessionId);
  assert.equal(ctx.workspaceRegistry.resolveBySession(sessionId)?.id, original.id, '按会话能查到给它记账的工作区');
  assert.equal((await executor.workspaceAssociation(plan)).state, 'registered');
  await ctx.workspaceRegistry.delete(original.id);
  assert.equal(await ctx.workspaceRegistry.resolveByPath(cwd), undefined);
  for (let reload = 0; reload < 2; reload++) {
    executor = await restart();
    const association = await executor.workspaceAssociation(plan);
    assert.equal(association.state, 'unregistered');
    assert.equal(ctx.workspaceRegistry.list().length, 0);
    await assert.rejects(executor.createWorkspace(cwd, plan.sourceGroup), /WORKSPACE_RESTORE_REQUIRED/);
    assert.equal(await executor.exists(sessionId), true);
  }
  const restored = await ctx.workspaceRegistry.create(cwd, '用户明确恢复后的名字');
  assert.equal((await ctx.workspaceRegistry.create(cwd, '不得覆盖')).id, restored.id);
  await executor.workspaceAssociation(plan); const updatedAt = restored.updatedAt;
  await executor.workspaceAssociation(plan);
  assert.equal(restored.title, '用户明确恢复后的名字');
  assert.deepEqual(restored.sessionIds, []);
  assert.equal((await executor.workspaceAssociation(plan)).state, 'detached');
  assert.equal(restored.updatedAt, updatedAt, '重复恢复不应触发原生持久写入');
  assert.equal((await executor.workspaceAssociation(plan)).sourceGroup, plan.sourceGroup);
  console.log('PASS: 原生 workspaceRegistry.delete 后两次真实存储重载不重建；原会话保留；显式恢复仅登记一次并保持用户名称。');
} finally {
  if (ctx) await ctx.fiber.dispose();
  await rm(root, { recursive: true });
}
