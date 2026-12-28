import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionBindings, bindingCreateSchema } from '../src/session-bindings.mjs';
import { testQueue } from './fixtures.mjs';

async function setup(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'first-binding-')));
  const path = join(cwd, 'bindings.json');
  const registry = new SessionBindings(path); await registry.load();
  const { queue, executor, store } = testQueue(cwd, { sessionBindings: registry });
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true }); });
  // 模拟插件重启：从磁盘重新加载登记，用同一个状态库和宿主替身新建队列。
  const restart = async () => {
    const reloaded = new SessionBindings(path); await reloaded.load();
    const restarted = testQueue(cwd, { store, executor, sessionBindings: reloaded }).queue;
    t.after(() => restarted.close());
    return { registry: reloaded, queue: restarted };
  };
  const request = bindingCreateSchema.parse({ codexThreadId: randomUUID(), requestId: randomUUID(), cwd, codexChatTitle: "pos app update", projectName: "pos",
    authorization: { kind: 'explicit-user-request', quote: '请为这个 Codex 会话新建 Harness 会话。' } });
  return { cwd, path, registry, queue, executor, request, restart };
}

test('首次绑定必须有明确授权；普通任务不能借此自动创建', async t => {
  const { registry, queue, executor, request } = await setup(t);
  const { authorization, ...unauthorized } = request;
  assert.equal(queue.bindingGet({ codexThreadId: request.codexThreadId }).state, 'unbound');
  await assert.rejects(queue.bindingCreate(unauthorized), /EXPLICIT_USER_REQUEST_REQUIRED/);
  assert.equal(executor.sessions.size, 0); assert.equal(registry.registrations.length, 0);
  assert.throws(() => bindingCreateSchema.parse({ ...request, authorization: { kind: 'explicit-user-request', quote: '' } }));
  assert.throws(() => bindingCreateSchema.parse({ ...request, authorization: { kind: 'task-inferred', quote: '执行任务' } }));
});

test('授权首次创建并发去重；重启后复用，不能修改绑定或重建丢失会话', async t => {
  const { registry, queue, executor, request, restart } = await setup(t);
  let creations = 0; const create = executor.create.bind(executor);
  executor.create = async (...args) => { creations++; await create(...args); };
  const [first, repeated] = await Promise.all([queue.bindingCreate(request), queue.bindingCreate(request)]);
  assert.equal(first.sessionId, repeated.sessionId); assert.equal(creations, 1);
  assert.equal(first.outcome, 'created'); assert.equal(repeated.outcome, 'reused');
  const { queue: restarted } = await restart();
  const { authorization, ...reuse } = request;
  const continued = await restarted.bindingCreate({ ...reuse, requestId: randomUUID() });
  assert.equal(continued.sessionId, first.sessionId); assert.equal(creations, 1);
  await assert.rejects(restarted.bindingCreate({ ...request, cwd: request.cwd + '/different' }), /BINDING_REQUEST_CONFLICT/);
  executor.sessions.delete(first.sessionId);
  await assert.rejects(restarted.bindingCreate({ ...reuse, requestId: randomUUID() }), /SESSION_MISSING/);
  assert.equal(creations, 1); assert.equal(registry.ready.length, 1);
});

test('创建成功但确认丢失，重启只恢复已预留ID，不再创建第二个会话', async t => {
  const { registry, queue, executor, request, restart } = await setup(t);
  const create = executor.create.bind(executor); let creations = 0;
  executor.create = async (...args) => { creations++; await create(...args); throw new Error('模拟确认丢失'); };
  await assert.rejects(queue.bindingCreate(request), /模拟确认丢失/);
  assert.equal(registry.get(request.codexThreadId).state, 'reserved'); assert.equal(registry.ready.length, 0);
  const reservedId = registry.get(request.codexThreadId).sessionId;
  const { queue: restarted } = await restart();
  await assert.rejects(restarted.bindingCreate({ ...request, requestId: randomUUID() }), /BINDING_PENDING/);
  const recovered = await restarted.bindingCreate(request);
  assert.equal(recovered.outcome, 'recovered'); assert.equal(recovered.sessionId, reservedId);
  assert.equal(creations, 1); assert.equal(executor.sessions.size, 1);
});

test('创建前失败或完成登记写盘失败，恢复时始终使用预留ID', async t => {
  const { queue, executor, request, registry, restart } = await setup(t);
  const create = executor.create.bind(executor); const attemptedIds = [];
  executor.create = async id => { attemptedIds.push(id); throw new Error('宿主尚未创建'); };
  await assert.rejects(queue.bindingCreate(request), /宿主尚未创建/);
  const { registry: restored, queue: afterFailure } = await restart();
  executor.create = async (...args) => { attemptedIds.push(args[0]); await create(...args); };
  const persist = restored.persist.bind(restored);
  restored.persist = async registrations => { if (registrations[0].state === 'ready') throw new Error('模拟登记落盘失败'); await persist(registrations); };
  await assert.rejects(afterFailure.bindingCreate(request), /模拟登记落盘失败/);
  assert.equal(restored.ready.length, 0); assert.equal(executor.sessions.size, 1);
  const { queue: restarted } = await restart();
  const recovered = await restarted.bindingCreate(request);
  assert.equal(new Set(attemptedIds).size, 1); assert.equal(recovered.sessionId, registry.get(request.codexThreadId).sessionId);
  assert.equal(executor.sessions.size, 1);
});

test('导入旧绑定会持久化，损坏或冲突登记拒绝加载，不能退回自动新建', async t => {
  const { path, registry, request } = await setup(t);
  const seed = { codexThreadId: request.codexThreadId, sessionId: randomUUID(), cwd: request.cwd };
  await registry.load([seed]); const restored = new SessionBindings(path); await restored.load();
  assert.equal(restored.get(seed.codexThreadId).sessionId, seed.sessionId);
  await assert.rejects(restored.load([{ ...seed, sessionId: randomUUID() }]), /SESSION_BINDING_CONFLICT/);
  await writeFile(path, 'broken'); await assert.rejects(new SessionBindings(path).load());
});


test('首次绑定传递并持久保存名称；缺失或ID标题不创建任何会话', async t => {
  const { path, registry, queue, executor, request, restart } = await setup(t);
  const { codexChatTitle, ...missingTitle } = request;
  await assert.rejects(queue.bindingCreate(missingTitle), /CODEX_CHAT_TITLE_REQUIRED/);
  await assert.rejects(queue.bindingCreate({ ...request, codexChatTitle: request.codexThreadId }), /CODEX_CHAT_TITLE_REQUIRED/);
  assert.equal(registry.registrations.length, 0); assert.equal(executor.sessions.size, 0);
  const create = executor.create.bind(executor); const calls = [];
  executor.create = async (...args) => { calls.push(args); await create(...args); };
  const bound = await queue.bindingCreate(request);
  assert.equal(calls[0][2], 'pos app update'); assert.equal(calls[0][3], 'pos');
  const restarted = new SessionBindings(path); await restarted.load();
  assert.equal(restarted.registrations[0].codexChatTitle, 'pos app update');
  assert.equal(restarted.registrations[0].projectName, 'pos');
  const { queue: restartedQueue } = await restart();
  const reused = await restartedQueue.bindingCreate({ codexThreadId: request.codexThreadId, requestId: randomUUID(), cwd: request.cwd });
  assert.equal(reused.sessionId, bound.sessionId); assert.equal(calls.length, 1);
  assert.throws(() => bindingCreateSchema.parse({ ...request, codexChatTitle: 'line1\nline2' }));
});
