import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PlanQueue } from '../src/queue.mjs';
import { testStore, TestSessions, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';
import { SessionBindings } from '../src/session-bindings.mjs';

test('两个Codex身份独立绑定；重启读取持久配置，重放请求不会另建会话', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'binding-restart-')));
  const store = testStore(); const executor = new TestSessions();
  const bindings = [0, 1].map(() => ({ codexThreadId: randomUUID(), sessionId: randomUUID(), cwd }));
  for (const binding of bindings) await executor.create(binding.sessionId);
  executor.create = () => assert.fail('任何Codex身份均不得自动创建Harness会话');
  const file = join(cwd, 'bindings.json'); await writeFile(file, JSON.stringify(bindings));
  const openQueue = async () => new PlanQueue({ store, executor, allowedRoots: [cwd], sessionBindings: staticBindings(...JSON.parse(await readFile(file, 'utf8'))), compatible: true, reportFailure: fault => assert.fail(fault.message) });
  let queue = await openQueue();
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true }); });
  const requests = bindings.map(binding => ({ ...planRequest(cwd, 1), codexThreadId: binding.codexThreadId }));
  const saved = [];
  for (const [index, request] of requests.entries()) {
    const plan = await queue.submit(request); saved.push(plan);
    assert.equal(plan.stages[0].sessionId, bindings[index].sessionId);
    executor.finish(plan.stages[0].sessionId); await refresh(queue);
    await queue.review(reviewRequest(queue.get(plan.id)));
  }
  const submittedBefore = executor.submissions.length;
  await queue.close(); queue = await openQueue(); await queue.start();
  for (const [index, request] of requests.entries()) {
    const replayed = await queue.submit(request);
    assert.equal(replayed.id, saved[index].id);
    assert.equal(replayed.stages[0].sessionId, bindings[index].sessionId);
  }
  assert.equal(executor.submissions.length, submittedBefore);
  const next = await queue.submit({ ...planRequest(cwd, 1), codexThreadId: bindings[1].codexThreadId });
  assert.equal(next.stages[0].sessionId, bindings[1].sessionId);
  assert.equal(executor.sessions.size, 2);
  await assert.rejects(queue.submit({ ...planRequest(cwd, 1), codexThreadId: randomUUID() }), /SESSION_BINDING_REQUIRED/);
  await assert.rejects(queue.submit(planRequest(cwd, 1)), /SESSION_BINDING_REQUIRED/);
});

// 一对一由绑定登记保证（加载与写盘时校验），队列只读取登记。
test('所有身份拒绝重复映射，空绑定表不会回退到自动创建', async t => {
  const threadId = randomUUID(); const sessionId = randomUUID(); const cwd = '/workspace';
  const directory = await mkdtemp(join(tmpdir(), 'binding-conflict-'));
  t.after(() => rm(directory, { recursive: true }));
  const load = bindings => new SessionBindings(join(directory, randomUUID() + '.json')).load(bindings);
  await assert.rejects(load([{ codexThreadId: threadId, sessionId, cwd }, { codexThreadId: randomUUID(), sessionId, cwd }]), /SESSION_BINDING_CONFLICT/);
  await assert.rejects(load([{ codexThreadId: threadId, sessionId, cwd }, { codexThreadId: threadId, sessionId: randomUUID(), cwd }]), /SESSION_BINDING_CONFLICT/);
  const makeQueue = sessionBindings => new PlanQueue({ store: testStore(), executor: new TestSessions(), allowedRoots: [cwd], sessionBindings, compatible: true, reportFailure: fault => assert.fail(fault.message) });
  assert.throws(() => makeQueue([{ codexThreadId: threadId, sessionId, cwd }]), /绑定登记对象/, '旧的数组形式会被当作不绑定，直接拒绝');
  const queue = makeQueue(staticBindings());
  assert.throws(() => queue.configuredSession({ codexThreadId: threadId, cwd }), /SESSION_BINDING_REQUIRED/);
  await queue.close();
});
