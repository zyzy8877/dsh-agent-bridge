import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';

// 宿主未就绪（版本不受支持、宿主接口缺失、启动失败、服务断开）时，需要宿主的变更一律拒绝，
// 包括已记录请求的重放；暂停、恢复只改桥接自己的派发意愿，照常可用；只读查询照常可用。
test('宿主未就绪：需要宿主的变更统一拒绝，不改库、不触达宿主；暂停恢复与查询照常', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-admission-')));
  const { queue, executor, store } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const accepted = planRequest(cwd, 2);
  const plan = await queue.submit(accepted);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const ready = queue.get(plan.id);
  const stage = ready.stages[0];
  assert.equal(stage.executionState, 'awaiting_review');

  const hostCalls = [];
  for (const method of ['exists', 'observe', 'read', 'submit', 'create', 'prepareExisting', 'cancel']) {
    const original = executor[method].bind(executor);
    executor[method] = async (...args) => { hostCalls.push(method); return original(...args); };
  }
  queue.detachHost();
  const finalReview = { planId: plan.id, requestId: randomUUID(), expectedRevision: ready.revision, verdict: 'revise', evidence: '终审',
    criteria: [{ criterionId: 'c', verdict: 'fail', evidenceIds: [], explanation: '未完成' }], evidenceItems: [], backgroundDisposition: '无', limitations: [] };
  const changes = {
    submit: () => queue.submit(planRequest(cwd, 1)),
    'submit 重放': () => queue.submit(accepted),
    followup: () => queue.followup({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '继续' }),
    'review pass': () => queue.review(reviewRequest(ready)),
    'review revise': () => queue.review(reviewRequest(ready, 'revise')),
    replan: () => queue.replan({ planId: plan.id, requestId: randomUUID(), expectedRevision: ready.revision, reason: '重排', stages: [{ title: 'x', instructions: 'x', acceptance: 'x' }] }),
    reviewPlan: () => queue.reviewPlan(finalReview),
    cancel: () => queue.cancel({ planId: plan.id, stageId: stage.id }),
    cancelPlan: () => queue.cancelPlan({ planId: plan.id }),
    bindingCreate: () => queue.bindingCreate({ codexThreadId: randomUUID(), requestId: randomUUID(), cwd }),
    // 事件要从宿主读取，同样明确拒绝，不抛宿主服务缺失时的内部错误。
    stageEvents: () => queue.stageEvents({ planId: plan.id, stageId: stage.id, scope: 'attempt', limit: 50 }),
  };
  for (const [name, change] of Object.entries(changes)) {
    await assert.rejects(change(), /HOST_NOT_READY/, name);
  }
  assert.deepEqual(hostCalls, [], '被拒绝的变更没有触达宿主');
  assert.equal(queue.get(plan.id).revision, ready.revision, '被拒绝的变更没有改库');
  assert.equal(store.stageOverview({ limit: 0 }).planCount, 1);

  await queue.pause(plan.id);
  assert.equal(queue.get(plan.id).paused, true);
  await queue.resume(plan.id);
  assert.equal(queue.get(plan.id).paused, false);
  assert.equal((await queue.inspect(plan.id)).nextAction, 'review-stage');
  assert.equal((await queue.list({ finishedLimit: 5 })).unfinished.length, 1);
  assert.deepEqual(hostCalls, [], '恢复不在宿主未就绪时派发');

  await queue.start();
  assert.equal((await queue.submit(accepted)).id, plan.id, '宿主就绪后原请求照常重放');
});

// 就绪只在启动对账的同一个串行操作里置真：未就绪期间排进队列的变更执行时仍未就绪，被拒绝，
// 不会抢在启动对账之前按过期状态改动计划。
test('宿主就绪切换在串行队列里完成：此前排进队列的变更被拒绝，启动对账先于之后的变更', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-attach-')));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  queue.detachHost();
  executor.finish(plan.stages[0].sessionId);
  const early = queue.review(reviewRequest(queue.get(plan.id)));
  const starting = queue.start();
  await assert.rejects(early, /HOST_NOT_READY/, '排在启动之前的变更不按未对账的状态执行');
  await starting;
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review', '启动对账已完成');
  assert.equal((await queue.review(reviewRequest(queue.get(plan.id)))).stages[0].executionState, 'passed');
});

// 宿主断开后，旧上下文取服务会同步抛错。断开那一刻已经排队或在途的队列操作不能把这种错误当作会话的事实。
const inactiveContext = () => new Error('cannot get required service "sessions" in inactive context');

async function boundQueue(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-detach-')));
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  const setup = testQueue(cwd, { sessionBindings: staticBindings({ codexThreadId, sessionId, cwd }) });
  await setup.executor.create(sessionId);
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true, force: true }); });
  return { ...setup, cwd, codexThreadId, sessionId };
}

test('一轮对账排队后宿主断开：读取抛错也不对阶段下结论，断开期间的空转不清除队列故障', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-detach-round-')));
  const { queue, executor, store } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const unfinishedPlans = store.unfinishedPlans.bind(store);
  store.unfinishedPlans = () => { throw new Error('database is locked'); };
  await refresh(queue);
  assert.equal(queue.failure, 'database is locked');
  store.unfinishedPlans = unfinishedPlans;
  const revision = queue.get(plan.id).revision;
  let reads = 0;
  executor.observe = async () => { reads++; throw inactiveContext(); };
  queue.wake();
  queue.detachHost();
  await new Promise(resolve => setImmediate(resolve)); await queue.pending;
  assert.equal(reads, 0, '断开后排到的这一轮不再调用宿主');
  const stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'running', '宿主断开不是阶段的事实');
  assert.equal(queue.get(plan.id).revision, revision, '不落盘');
  assert.equal(queue.failure, 'database is locked', '断开期间没有真正对账，不算恢复');
});

test('派发预检期间宿主断开：什么都不发出，阶段保持排队且没有尝试，重新挂接后照常派发', async t => {
  for (const fault of ['preflight-passes', 'preflight-throws']) {
    const { queue, executor, codexThreadId, cwd } = await boundQueue(t);
    let release; const gate = new Promise(resolve => { release = resolve; });
    const prepare = executor.prepareExisting.bind(executor);
    executor.prepareExisting = async (...args) => {
      await gate;
      if (fault === 'preflight-throws' && !queue.compatible) throw inactiveContext();
      return prepare(...args);
    };
    const submitting = queue.submit({ ...planRequest(cwd, 1), codexThreadId });
    await new Promise(resolve => setTimeout(resolve, 20));
    queue.detachHost();
    release();
    const plan = await submitting;
    assert.equal(executor.submissions.length, 0, fault + '：断开后没有发出提交');
    assert.equal(plan.stages[0].executionState, 'queued', fault);
    assert.equal(plan.stages[0].attempt, null, fault + '：没有凭空造出尝试');
    await queue.start();
    assert.equal(queue.get(plan.id).stages[0].executionState, 'running', fault + '：重新挂接后照常派发');
    assert.equal(executor.submissions.length, 1, fault);
  }
});

test('断开时旧上下文上没返回的读取，不拖住重新挂接后同一会话的读取', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-detach-read-')));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  const observe = executor.observe.bind(executor);
  executor.observe = (id, cursor) => { executor.observe = observe; return new Promise(() => {}); };
  const stale = queue.observations.read(sessionId, plan.stages[0].cursor).catch(() => {});
  queue.detachHost();
  executor.finish(sessionId);
  const started = Date.now();
  await queue.start();
  assert.ok(Date.now() - started < 1000, '没有等旧读取逾时');
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review');
  await stale;
});

test('对账读取进行中宿主断开：读取返回的错误不落盘，本轮不算恢复', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-detach-midround-')));
  const { queue, executor, store } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const unfinishedPlans = store.unfinishedPlans.bind(store);
  store.unfinishedPlans = () => { throw new Error('database is locked'); };
  await refresh(queue);
  store.unfinishedPlans = unfinishedPlans;
  const revision = queue.get(plan.id).revision;
  let release; const gate = new Promise(resolve => { release = resolve; });
  executor.observe = async () => { await gate; throw inactiveContext(); };
  queue.wake();
  await new Promise(resolve => setTimeout(resolve, 20));
  queue.detachHost();
  release();
  await queue.pending;
  assert.equal(queue.get(plan.id).stages[0].executionState, 'running');
  assert.equal(queue.get(plan.id).revision, revision);
  assert.equal(queue.failure, 'database is locked');
});
