import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testQueue, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';
import { PlanRequestRejected, SessionObservationDelayed } from '../src/errors.mjs';
import { HarnessSessions } from '../src/harness.mjs';
import { openPlanStore } from '../src/plan-store.mjs';

// 两个互不重叠的目录，用来区分“全局通道”与“目录锁”。
async function fixture(t, sessionBindings) {
  const root = await mkdtemp(join(tmpdir(), 'codex-bridge-recovery-'));
  const a = join(root, 'a'); const b = join(root, 'b');
  await mkdir(a); await mkdir(b);
  const setup = testQueue(root, { sessionBindings });
  t.after(async () => { await setup.queue.close(); await rm(root, { recursive: true, force: true }); });
  return { root, a, b, ...setup };
}
const state = (queue, plan, index = 0) => queue.get(plan.id).stages[index].executionState;

for (const failedWrite of ['submitting', 'running']) {
  test('派发写库中断后以持久化状态为准，不重复提交：' + failedWrite, async t => {
    const { a, queue, executor, store } = await fixture(t);
    const request = planRequest(a, 1);
    const commit = store.commit.bind(store);
    store.commit = plan => {
      if (plan.stages[0].executionState !== failedWrite) return commit(plan);
      store.commit = commit;
      throw new Error('database is locked');
    };
    const submit = t.mock.method(executor, 'submit');
    await assert.rejects(queue.submit(request), /database is locked/);
    const accepted = await queue.submit(request);
    assert.equal(queue.failure, 'database is locked');
    assert.equal(accepted.stages[0].executionState, failedWrite === 'submitting' ? 'queued' : 'submitting');
    assert.equal(submit.mock.callCount(), failedWrite === 'submitting' ? 0 : 1);
    await refresh(queue); await refresh(queue);
    assert.equal(queue.failure, null);
    assert.equal(state(queue, accepted), 'running');
    assert.equal(submit.mock.callCount(), 1);
  });
}

test('队列循环出错后由下一次唤醒重试并自动恢复，同一原因只报告一次', async t => {
  const { a, b, queue, executor, store, failures } = await fixture(t);
  const first = await queue.submit(planRequest(a, 1));
  const second = await queue.submit(planRequest(b, 1));
  assert.equal(state(queue, second), 'running', '不同会话并行执行');
  await refresh(queue);
  const unfinishedPlans = store.unfinishedPlans.bind(store);
  store.unfinishedPlans = () => { throw new Error('database is locked'); };
  executor.finish(first.stages[0].sessionId);
  await refresh(queue); await refresh(queue);
  assert.equal(queue.failure, 'database is locked');
  assert.equal(failures.length, 1, '重复的同一失败不再重复报告');
  assert.equal(state(queue, first), 'running', '失败期间已派发阶段保持原状态');
  store.unfinishedPlans = unfinishedPlans;
  await refresh(queue);
  assert.equal(queue.failure, null);
  assert.equal(state(queue, first), 'awaiting_review');
  assert.equal(state(queue, second), 'running', '恢复后照常派发，无需重启');
});

test('需要关注的阶段：会话仍不确定时，其他会话可推进', async t => {
  const { a, b, queue, executor } = await fixture(t);
  const stuck = await queue.submit(planRequest(a, 1));
  const sameDirectory = await queue.submit(planRequest(a, 1));
  const elsewhere = await queue.submit(planRequest(b, 1));
  const session = executor.sessions.get(stuck.stages[0].sessionId);
  session.running = false; session.uncertainty = 'Some descendant sessions could not be inspected';
  await refresh(queue);
  assert.equal(state(queue, stuck), 'needs_attention');
  assert.equal(state(queue, elsewhere), 'running', '会话活动不明只影响自身');
  delete session.uncertainty;
  await refresh(queue);
  assert.equal(state(queue, stuck), 'needs_attention', '没有终止轮次仍需 Codex 处理');
  assert.equal(state(queue, elsewhere), 'running', '其他目录的计划不再被卡住');
  assert.equal(state(queue, sameDirectory), 'running', '同一目录不限制不同会话');
});

test('等待审核的阶段可放弃；会话在完成后仍有活动时拒绝', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 2));
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  assert.equal(state(queue, plan), 'awaiting_review');
  const session = executor.sessions.get(plan.stages[0].sessionId);
  session.running = true;
  await assert.rejects(queue.cancel({ planId: plan.id, stageId: plan.stages[0].id }), /STAGE_SESSION_ACTIVE/);
  session.running = false;
  const cancelled = await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  assert.equal(cancelled.stages[0].executionState, 'cancelled');
  assert.match(cancelled.stages[0].note, /not accepted/);
  assert.equal(cancelled.stages[0].reviewState, 'pending', '放弃不等于通过');
  assert.equal(state(queue, plan, 1), 'queued');
  assert.equal(executor.submissions.length, 1, '后续阶段不会越过被放弃的阶段派发');
});

test('计划级取消：有阶段在执行时整体拒绝；停止后一次取消全部未结束阶段', async t => {
  const { a, queue, executor, store } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 3));
  const waiting = await queue.submit(planRequest(a, 1));
  await assert.rejects(queue.cancelPlan({ planId: plan.id }), /PLAN_STAGE_ACTIVE/);
  assert.equal(state(queue, plan), 'running', '拒绝时不留半取消状态');
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  await queue.review({ requestId: crypto.randomUUID(), planId: plan.id, stageId: plan.stages[0].id, expectedRevision: queue.get(plan.id).revision, verdict: 'pass', evidence: 'Independent check passed with recorded command output' });
  executor.finish(plan.stages[1].sessionId);
  await refresh(queue);
  assert.equal(state(queue, plan, 1), 'awaiting_review');
  const cancelled = await queue.cancelPlan({ planId: plan.id });
  assert.deepEqual(cancelled.stages.map(stage => stage.executionState), ['passed', 'cancelled', 'cancelled']);
  const inspected = await queue.inspect(plan.id);
  assert.equal(inspected.completion, 'cancelled'); assert.equal(inspected.nextAction, 'none');
  assert.ok(!store.unfinishedPlans().some(item => item.id === plan.id), '计划已结束');
  assert.equal((await queue.cancelPlan({ planId: plan.id })).revision, cancelled.revision, '重复取消不改动');
  await refresh(queue);
  assert.equal(state(queue, waiting), 'running', '同目录其他会话仍在执行');
});

test('事件密集到达时核对轮次合并：最多一轮在跑、一轮在等', async t => {
  const { a, queue, executor } = await fixture(t);
  await queue.submit(planRequest(a, 1));
  let rounds = 0; const observe = executor.observe.bind(executor);
  executor.observe = async (...args) => { rounds++; await new Promise(resolve => setTimeout(resolve, 5)); return observe(...args); };
  for (let index = 0; index < 100; index++) { queue.wake(); await new Promise(resolve => setImmediate(resolve)); }
  await queue.pending; await new Promise(resolve => setTimeout(resolve, 20)); await queue.pending;
  assert.ok(rounds >= 1 && rounds <= 10, '100 次唤醒只产生少数几轮核对，实际 ' + rounds);
  const before = rounds;
  queue.wake(); await refresh(queue);
  assert.ok(rounds > before, '空闲后的唤醒照常核对');
});

test('启动恢复只派发明确尚未发送且未暂停的阶段', async t => {
  const { a, queue, executor, store } = await fixture(t);
  queue.dispatch = async () => {};
  const ready = await queue.submit(planRequest(a, 1));
  const paused = await queue.submit(planRequest(a, 1));
  await queue.pause(paused.id);
  await queue.close();
  const restarted = testQueue(a, { store, executor });
  t.after(() => restarted.queue.close());
  await restarted.queue.start();
  await refresh(restarted.queue);
  assert.equal(state(restarted.queue, ready), 'running');
  assert.equal(state(restarted.queue, paused), 'queued');
  assert.equal(executor.submissions.length, 1);
});

test('一个会话的宿主观察卡住时，其他会话继续完成，迟到观察不会改写结果', async t => {
  const { a, queue, executor } = await fixture(t);
  const blocked = await queue.submit(planRequest(a, 1));
  const other = await queue.submit(planRequest(a, 1));
  await refresh(queue);
  const original = executor.observe.bind(executor);
  const firstId = blocked.stages[0].sessionId;
  let release;
  executor.observe = (id, cursor) => id === firstId
    ? new Promise(resolve => { release = resolve; }) : original(id, cursor);
  executor.finish(other.stages[0].sessionId);
  await refresh(queue);
  assert.equal(state(queue, other), 'awaiting_review');
  assert.equal(state(queue, blocked), 'running', '单次读取逾时不下结论，连续三轮才上报');
  const currentRevision = queue.get(blocked.id).revision;
  release({ exists: true, events: [], running: false });
  await Promise.resolve();
  assert.equal(queue.get(blocked.id).revision, currentRevision);
});

// 让接下来的若干次会话读取直接报“读取延迟”，不必等真实的 2 秒逾时。
function delayObservations(executor, count, { skip = 0 } = {}) {
  const original = executor.observe.bind(executor);
  let calls = 0;
  executor.observe = async (...args) => {
    calls++;
    if (calls > skip && calls <= skip + count) throw new SessionObservationDelayed('SESSION_OBSERVATION_TIMEOUT');
    return original(...args);
  };
}
function recordJournal(queue) {
  const entries = [];
  // 读取延迟的日志由会话读取记账直接写；它与队列在构造时拿到的是同一个日志对象，这里一并换掉。
  queue.journal = queue.observations.journal = { record: (level, event, fields) => entries.push({ level, event, ...fields }) };
  return entries;
}
// 两个阶段共用同一个绑定会话，与真实派发一致。bindings 是传给队列的登记替身，这里向它追加绑定。
async function boundPlan(bindings, queue, executor, a, stageCount = 2) {
  const cwd = await realpath(a);
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  await executor.create(sessionId);
  bindings.ready.push({ codexThreadId, sessionId, cwd });
  return queue.submit({ ...planRequest(cwd, stageCount), codexThreadId });
}

// 模拟重启时数据库里已经有多个待派发的绑定计划，跳过准备数据阶段的自动派发。
async function queuedBindings(t, count) {
  const bindings = staticBindings();
  const { a, queue, executor } = await fixture(t, bindings);
  const plans = [];
  const dispatch = t.mock.method(queue, 'dispatch', async () => {});
  for (let i = 0; i < count; i++) plans.push(await boundPlan(bindings, queue, executor, a, 1));
  dispatch.mock.restore();
  return { queue, executor, plans, ids: bindings.ready.map(binding => binding.sessionId) };
}

test('不同会话并发预检，B 先空闲也由 A 先派发；B 不提前准备 Agent', async t => {
  const { queue, executor, ids: [a, b] } = await queuedBindings(t, 2);
  const observe = executor.observe.bind(executor);
  const ready = Promise.withResolvers();
  const prepared = t.mock.method(executor, 'prepareExisting');
  executor.observe = async (id, cursor) => {
    if (id === a) await ready.promise;
    const snapshot = await observe(id, cursor);
    if (id === b) ready.resolve();
    return snapshot;
  };
  await queue.start();
  assert.deepEqual(executor.submissions.map(item => item.id), [a]);
  assert.deepEqual(prepared.mock.calls.map(call => call.arguments[0]), [a]);
  await refresh(queue);
  assert.deepEqual(executor.submissions.map(item => item.id), [a, b]);
});

test('同组三个慢会话只等一次超时，恢复后仍按创建顺序，暂停和取消继续有效', async t => {
  const { queue, executor, plans, ids } = await queuedBindings(t, 6);
  await queue.pause(plans[4].id);
  await queue.cancelPlan({ planId: plans[5].id });
  const observe = executor.observe.bind(executor);
  const pending = Promise.withResolvers();
  const started = new Set();
  executor.observe = async (id, cursor) => {
    started.add(id);
    if (ids.slice(0, 3).includes(id)) await pending.promise;
    return observe(id, cursor);
  };
  const start = performance.now();
  await queue.start();
  const elapsed = performance.now() - start;
  t.diagnostic('三慢一快首轮耗时 ' + Math.round(elapsed) + ' ms');
  assert.deepEqual(started, new Set(ids.slice(0, 4)));
  assert.deepEqual(executor.submissions.map(item => item.id), [ids[3]]);
  assert.ok(elapsed < 3500, '三个超时不能串行累加');
  for (const plan of plans.slice(0, 3)) assert.equal(queue.get(plan.id).stages[0].attempt, null);
  pending.resolve();
  for (let i = 0; i < 4; i++) await refresh(queue);
  assert.deepEqual(executor.submissions.map(item => item.id), [ids[3], ...ids.slice(0, 3)]);
  assert.equal(state(queue, plans[4]), 'queued');
  assert.equal(state(queue, plans[5]), 'cancelled');
});

test('等待较早的会话期间，B 已从空闲转忙，过期的预检不能触发派发', async t => {
  const { queue, executor, ids: [a, b] } = await queuedBindings(t, 2);
  const observe = executor.observe.bind(executor);
  const ready = Promise.withResolvers();
  executor.observe = async (id, cursor) => {
    if (id === a) {
      await ready.promise;
      executor.sessions.get(b).backgroundBusy = true;
      return { exists: true, running: true, events: [] };
    }
    const snapshot = await observe(id, cursor);
    ready.resolve();
    return snapshot;
  };
  await queue.start();
  assert.equal(executor.submissions.length, 0);
  executor.observe = observe;
  executor.sessions.get(b).backgroundBusy = false;
  await refresh(queue); await refresh(queue);
  assert.deepEqual(executor.submissions.map(item => item.id), [a, b]);
});

test('上一轮预读迟到的空闲结果不能直接用于下一轮首个候选', async t => {
  const { queue, executor, plans, ids: [a, b] } = await queuedBindings(t, 2);
  const observe = executor.observe.bind(executor);
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  let reads = 0;
  executor.observe = async (id, cursor) => {
    if (id === a) await captured.promise;
    const snapshot = await observe(id, cursor);
    if (id === b && ++reads === 1) { captured.resolve(); await release.promise; }
    return snapshot;
  };
  await queue.start();
  executor.sessions.get(b).backgroundBusy = true;
  setTimeout(release.resolve, 50);
  await refresh(queue);
  assert.deepEqual(executor.submissions.map(item => item.id), [a]);
  assert.equal(state(queue, plans[1]), 'queued');
  executor.sessions.get(b).backgroundBusy = false;
  await refresh(queue);
  assert.deepEqual(executor.submissions.map(item => item.id), [a, b]);
});

for (const activity of ['model', 'background']) {
  test('准备会话时转忙保留排队，恢复后再派发：' + activity, async t => {
    const { queue, executor, plans, ids: [id] } = await queuedBindings(t, 1);
    const session = executor.sessions.get(id);
    t.mock.method(executor, 'prepareExisting', async () => {
      if (activity === 'model') throw new PlanRequestRejected('OWNED_WORK_ACTIVE');
      session.backgroundBusy = true;
    }, { times: 1 });
    await queue.start();
    assert.equal(state(queue, plans[0]), 'queued');
    assert.equal(queue.get(plans[0].id).stages[0].attempt, null);
    assert.equal(executor.submissions.length, 0);
    session.backgroundBusy = false;
    await refresh(queue);
    assert.equal(executor.submissions.length, 1);
  });
}

test('单次读取延迟不改状态、不加 revision、不唤醒等待方，恢复时记一条 INFO', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  await refresh(queue);
  const before = queue.get(plan.id).revision;
  const journal = recordJournal(queue);
  let wakeups = 0; queue.events.on('changed', () => wakeups++);
  delayObservations(executor, 1);
  await refresh(queue);
  assert.equal(state(queue, plan), 'running');
  assert.equal(queue.get(plan.id).revision, before);
  assert.equal(wakeups, 0);
  const delayed = () => journal.filter(entry => entry.event === 'stage.observation.delayed');
  assert.equal(delayed().length, 0, '延迟还在持续时不写日志');
  await refresh(queue);
  assert.equal(queue.observations.delays.size, 0, '读取成功后计数清零');
  assert.deepEqual(delayed().map(entry => [entry.level, entry.failure_count, entry.reason]), [['INFO', 1, 'timeout']]);
  assert.ok(Number.isFinite(delayed()[0].duration_ms));
});

test('连续三轮读取延迟才转为需要关注，恢复后回到执行中', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  await refresh(queue);
  const journal = recordJournal(queue);
  delayObservations(executor, 3);
  await refresh(queue); await refresh(queue);
  assert.equal(state(queue, plan), 'running', '前两轮不下结论');
  await refresh(queue);
  assert.equal(state(queue, plan), 'needs_attention');
  assert.match(queue.get(plan.id).stages[0].note, /SESSION_OBSERVATION_TIMEOUT/);
  await refresh(queue);
  assert.equal(state(queue, plan), 'running');
  assert.deepEqual(journal.filter(entry => entry.event === 'stage.observation.delayed').map(entry => [entry.level, entry.failure_count]),
    [['WARN', 3], ['INFO', 3]], '到上限记一条 WARN，恢复时记一条 INFO');
});

test('待审阶段遇到一次读取延迟仍保持待审，原版本号的审核照常提交', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const ready = queue.get(plan.id);
  assert.equal(ready.stages[0].executionState, 'awaiting_review');
  delayObservations(executor, 1);
  await refresh(queue);
  assert.equal(queue.get(plan.id).revision, ready.revision);
  const reviewed = await queue.review(reviewRequest(ready));
  assert.equal(reviewed.stages[0].executionState, 'passed');
});

test('阶段通过后派发下一阶段时读取延迟：审核正常返回，下一轮照常派发', async t => {
  const bindings = staticBindings();
  const { a, queue, executor } = await fixture(t, bindings);
  const plan = await boundPlan(bindings, queue, executor, a);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const ready = queue.get(plan.id);
  // 第 1 次读取是审核前的快照，第 2 次是派发前的检查。
  delayObservations(executor, 1, { skip: 1 });
  const reviewed = await queue.review(reviewRequest(ready));
  assert.equal(reviewed.stages[0].executionState, 'passed');
  assert.equal(reviewed.stages[1].executionState, 'queued', '本轮不派发，也不判为需要关注');
  assert.equal(queue.failure, null);
  await refresh(queue);
  assert.equal(state(queue, plan, 1), 'running');
  assert.equal(executor.submissions.length, 2);
});

test('派发前的持久性失败记为需要关注并带分类，不让队列循环出错', async t => {
  const bindings = staticBindings();
  const { a, queue, executor } = await fixture(t, bindings);
  const plan = await boundPlan(bindings, queue, executor, a);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  executor.prepareExisting = async () => { throw new PlanRequestRejected('SESSION_ARCHIVED: 请先在 DSH 恢复原会话'); };
  const journal = recordJournal(queue);
  const reviewed = await queue.review(reviewRequest(queue.get(plan.id)));
  assert.equal(reviewed.stages[1].executionState, 'needs_attention');
  assert.equal(reviewed.stages[1].attempt.failure.category, 'execution');
  assert.match(reviewed.stages[1].note, /SESSION_ARCHIVED/);
  assert.equal(queue.failure, null);
  assert.ok(journal.some(entry => entry.event === 'stage.dispatch.failed' && entry.request_id === undefined));
  assert.equal(executor.submissions.length, 1, '没有重复派发');
});

// 旧实现在宿主读取期间会话持续追加事件时返回缺字段的快照，对账把 backgroundObserved 写成 undefined，
// 记录校验失败，整个队列报错并唤醒所有等待方。
test('读取期间会话持续变化：按读取延迟处理，不让队列报错、不改状态', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  await refresh(queue);
  const sessionId = plan.stages[0].sessionId;
  const live = { seq: 0 };
  const host = new HarnessSessions({ sessions: new Map([[sessionId, live]]) });
  host.read = async () => [];
  host.observeWork = async () => { live.seq++; return { exists: true, running: true, backgroundBusy: false, backgroundObserved: false, busyReasons: ['model'] }; };
  const original = executor.observe.bind(executor);
  let changing = 1;
  executor.observe = (id, cursor) => id === sessionId && changing-- > 0 ? host.observe(id, cursor) : original(id, cursor);
  const before = queue.get(plan.id).revision;
  const journal = recordJournal(queue);
  await refresh(queue);
  assert.equal(queue.failure, null, '队列不报错');
  assert.equal(state(queue, plan), 'running');
  assert.equal(queue.get(plan.id).revision, before);
  await refresh(queue);
  assert.deepEqual(journal.filter(entry => entry.event === 'stage.observation.delayed').map(entry => [entry.level, entry.failure_count, entry.reason]),
    [['INFO', 1, 'session-changing']]);
});

// 取消请求在读取延迟或宿主拒绝时没有发出；旧实现对已是 cancel_requested 的阶段直接返回，重试永远不会再请求停止。
test('取消时读取延迟：停止请求未发出，再调一次会重新请求停止', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  const address = { planId: plan.id, stageId: plan.stages[0].id };
  let stops = 0; const stop = executor.cancel.bind(executor);
  executor.cancel = async (...args) => { stops++; return stop(...args); };
  delayObservations(executor, 1);
  const first = await queue.cancel(address);
  assert.equal(first.stages[0].executionState, 'cancel_requested');
  assert.match(first.stages[0].note, /Cancellation needs reconciliation/);
  assert.equal(stops, 0, '读取延迟时没有请宿主停止');
  const retried = await queue.cancel(address);
  assert.equal(stops, 1, '重试会重新请求停止');
  assert.equal(retried.stages[0].note, '', '重试成功后不留旧备注');
  await refresh(queue);
  assert.equal(state(queue, plan), 'cancelled');
});

test('宿主第一次拒绝取消（会话刚变化），重试后生效', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  const address = { planId: plan.id, stageId: plan.stages[0].id };
  let stops = 0; const stop = executor.cancel.bind(executor);
  executor.cancel = async (...args) => {
    if (++stops === 1) throw new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 会话刚发生变化，请重新核对后取消');
    return stop(...args);
  };
  await queue.cancel(address);
  const revision = queue.get(plan.id).revision;
  await queue.cancel(address);
  assert.equal(stops, 2);
  await refresh(queue);
  assert.equal(state(queue, plan), 'cancelled');
  assert.ok(queue.get(plan.id).revision > revision);
});

// 旧实现在派发前连续三轮读取延迟后转为 needs_attention，并凭空生成一条“已提交未确认”的尝试。
test('排队阶段派发前连续读取延迟：保持排队、不生成尝试，读取恢复后照常派发', async t => {
  const bindings = staticBindings();
  const { a, queue, executor } = await fixture(t, bindings);
  const plan = await boundPlan(bindings, queue, executor, a);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const journal = recordJournal(queue);
  // 第 1 次读取是审核前的快照，之后 3 次都是派发前的检查。
  delayObservations(executor, 3, { skip: 1 });
  await queue.review(reviewRequest(queue.get(plan.id)));
  await refresh(queue); await refresh(queue);
  const waiting = queue.get(plan.id).stages[1];
  assert.equal(waiting.executionState, 'queued');
  assert.equal(waiting.attempt, null, '没有发出的提交不留尝试记录');
  assert.equal(executor.submissions.length, 1);
  assert.equal(queue.failure, null);
  await refresh(queue);
  assert.equal(state(queue, plan, 1), 'running');
  assert.equal(executor.submissions.length, 2);
  assert.deepEqual(journal.filter(entry => entry.event === 'stage.observation.delayed').map(entry => [entry.level, entry.failure_count]),
    [['WARN', 3], ['INFO', 3]]);
});

// 取消请求带上要停止的尝试：旧尝试的请求迟到时，不能停掉、撤回或放弃之后开始的尝试。
test('迟到的取消：带旧尝试标识时拒绝，新尝试在运行、排队、待审时都不受影响', async t => {
  const { a, queue, executor } = await fixture(t);
  let stops = 0; const stop = executor.cancel.bind(executor);
  executor.cancel = async (...args) => { stops++; return stop(...args); };
  const plan = await queue.submit(planRequest(a, 1));
  const stageId = plan.stages[0].id; const sessionId = plan.stages[0].sessionId;
  executor.finish(sessionId); await refresh(queue);
  const first = queue.get(plan.id).stages[0].attempt.requestId;
  await queue.pause(plan.id);
  await queue.review({ ...reviewRequest(queue.get(plan.id)), verdict: 'revise', evidence: '返工' });
  const stale = { planId: plan.id, stageId, attemptRequestId: first };
  assert.equal(state(queue, plan), 'queued');
  await assert.rejects(queue.cancel(stale), /ATTEMPT_SUPERSEDED/);
  assert.equal(state(queue, plan), 'queued', '排队中的新尝试不被撤销');
  await queue.resume(plan.id);
  assert.equal(state(queue, plan), 'running');
  await assert.rejects(queue.cancel(stale), /ATTEMPT_SUPERSEDED/);
  assert.equal(state(queue, plan), 'running', '运行中的新尝试不被停止');
  executor.finish(sessionId); await refresh(queue);
  await assert.rejects(queue.cancel(stale), /ATTEMPT_SUPERSEDED/);
  assert.equal(state(queue, plan), 'awaiting_review', '待审的新成果不被放弃');
  assert.equal(stops, 0, '宿主没有收到停止请求');
  const later = await queue.submit(planRequest(a, 2));
  await assert.rejects(queue.cancel({ planId: later.id, stageId: later.stages[1].id, attemptRequestId: randomUUID() }), /ATTEMPT_UNKNOWN/, '还没派发过的阶段没有可取代的尝试');
  assert.equal(state(queue, later, 1), 'queued');
});

test('带当前尝试标识的取消照常生效，同一尝试可重复请求停止', async t => {
  const { a, queue, executor } = await fixture(t);
  let stops = 0; const stop = executor.cancel.bind(executor);
  executor.cancel = async (...args) => { stops++; if (stops === 1) throw new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 会话刚发生变化，请重新核对后取消'); return stop(...args); };
  const plan = await queue.submit(planRequest(a, 1));
  const address = { planId: plan.id, stageId: plan.stages[0].id, attemptRequestId: plan.stages[0].attempt.requestId };
  await queue.cancel(address);
  assert.equal(state(queue, plan), 'cancel_requested');
  await queue.cancel(address);
  assert.equal(stops, 2);
  await refresh(queue);
  assert.equal(state(queue, plan), 'cancelled');
  assert.equal((await queue.cancel(address)).stages[0].executionState, 'cancelled', '已取消后重复请求不报错');
});

// 读不到会话不是新事实。旧实现把连续读取延迟的待审阶段降为需要关注；Desktop 重启后会话未加载，
// 恢复读取时又被当作“重启前做过工具操作”，阶段再也回不到待审。
test('待审阶段连续读不到会话时保持待审；Desktop 重启后读取恢复仍是待审', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.event(sessionId, 'tool/call', { name: 'bash' });
  executor.finish(sessionId); await refresh(queue);
  assert.equal(state(queue, plan), 'awaiting_review');
  executor.sessions.get(sessionId).live = false;
  delayObservations(executor, 4);
  for (let round = 0; round < 4; round++) await refresh(queue);
  assert.equal(state(queue, plan), 'awaiting_review', '读取延迟不改待审状态');
  assert.match(queue.get(plan.id).stages[0].note, /SESSION_OBSERVATION_TIMEOUT/);
  await refresh(queue);
  assert.equal(state(queue, plan), 'awaiting_review');
  assert.equal(queue.get(plan.id).stages[0].note, '', '读取恢复后清除备注');
  assert.equal((await queue.review(reviewRequest(queue.get(plan.id)))).stages[0].executionState, 'passed');
});

// 计划级取消也可能迟到：读取之后返工开始了新的尝试，带旧 revision 的取消不能放弃它。
test('计划取消带 expectedRevision：计划已变化时拒绝，新尝试不受影响；不带时行为不变', async t => {
  const { a, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(a, 1));
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  await queue.pause(plan.id);
  const seen = queue.get(plan.id);
  await queue.review({ ...reviewRequest(seen), verdict: 'revise', evidence: '返工' });
  await assert.rejects(queue.cancelPlan({ planId: plan.id, expectedRevision: seen.revision }), /Plan changed/);
  assert.equal(state(queue, plan), 'queued');
  const current = queue.get(plan.id);
  assert.equal((await queue.cancelPlan({ planId: plan.id, expectedRevision: current.revision })).stages[0].executionState, 'cancelled');
  assert.equal((await queue.cancelPlan({ planId: plan.id, expectedRevision: current.revision })).stages[0].executionState, 'cancelled', '已结束的计划重复取消不报错');
});

// 对账推出的阶段记录存不进库时，只停这一个阶段，其他计划照常对账。用生产状态库，不经测试库的往返断言。
// 宿主会校验事件字段，这里用测试替身送入宿主不会产生的值，代表桥接自身缺陷写出的非法记录。
async function productionFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-record-')));
  const setup = testQueue(root, { store: openPlanStore(':memory:') });
  t.after(async () => { await setup.queue.close(); await rm(root, { recursive: true, force: true }); });
  return { root, ...setup };
}
const unstorableUsage = { message: { content: [{ type: 'text', text: '部分输出' }] }, usage: { inputTokens: '5' } };

test('单个阶段的记录存不进库：只停这个阶段，其他计划照常推进，之后不再反复写库', async t => {
  const { root, queue, executor } = await productionFixture(t);
  const broken = await queue.submit(planRequest(root, 1));
  const healthy = await queue.submit(planRequest(root, 1));
  const cursor = queue.get(broken.id).stages[0].cursor;
  executor.event(broken.stages[0].sessionId, 'assistant/message', unstorableUsage);
  executor.finish(healthy.stages[0].sessionId);
  await refresh(queue);
  assert.equal(state(queue, healthy), 'awaiting_review', '其他计划不受影响');
  const stage = queue.get(broken.id).stages[0];
  assert.equal(stage.executionState, 'needs_attention');
  assert.match(stage.note, /usage/);
  assert.equal(stage.cursor, cursor, '本轮改动全部丢弃，事件位置不前移');
  assert.equal(queue.failure, null);
  const revision = queue.get(broken.id).revision;
  await refresh(queue); await refresh(queue);
  assert.equal(queue.get(broken.id).revision, revision, '同样的结论不再写库');
});

test('取消中的阶段记录存不进库：宿主确认停止后照常结束为已取消，计划可以结束', async t => {
  const { root, queue, executor } = await productionFixture(t);
  executor.cancel = async () => {};
  const plan = await queue.submit(planRequest(root, 1));
  const sessionId = plan.stages[0].sessionId;
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  assert.equal(state(queue, plan), 'cancel_requested');
  executor.event(sessionId, 'assistant/message', unstorableUsage);
  executor.finish(sessionId, 'aborted');
  await refresh(queue);
  assert.equal(state(queue, plan), 'cancelled');
  assert.equal((await queue.cancelPlan({ planId: plan.id })).stages[0].executionState, 'cancelled');
});

test('状态库本身出错仍让整轮失败并记入队列故障，不被当成单个阶段的问题', async t => {
  const { root, queue, executor, store } = await productionFixture(t);
  const plan = await queue.submit(planRequest(root, 1));
  const commit = store.commit.bind(store);
  store.commit = () => { throw new Error('database is locked'); };
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  assert.equal(queue.failure, 'database is locked');
  store.commit = commit;
  await refresh(queue);
  assert.equal(queue.failure, null);
  assert.equal(state(queue, plan), 'awaiting_review');
});

// 同一阶段内尝试编号唯一。首次派发的编号由桥接生成、不在回执里；把它当作续跑或返工的请求编号时，
// 存储层会按编号把新尝试与历史尝试合并成一行，历史尝试被覆盖。用生产状态库验证。
test('续跑与返工不能复用已有尝试的编号：拒绝，历史尝试完好，幂等重放照常', async t => {
  const { root, queue, executor, store } = await productionFixture(t);
  const plan = await queue.submit(planRequest(root, 1));
  const stage = plan.stages[0];
  executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  const first = queue.get(plan.id).stages[0].attempt;
  assert.equal(first.endReason, 'max-tokens');
  await assert.rejects(queue.followup({ planId: plan.id, stageId: stage.id, requestId: first.requestId, instructions: '续跑' }), /ATTEMPT_ID_IN_USE/);
  const followup = { planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '续跑' };
  await queue.followup(followup);
  executor.finish(stage.sessionId); await refresh(queue);
  const ready = queue.get(plan.id);
  await assert.rejects(queue.review({ ...reviewRequest(ready), requestId: first.requestId, verdict: 'revise', evidence: '返工' }), /ATTEMPT_ID_IN_USE/);
  await assert.rejects(queue.review({ ...reviewRequest(ready), requestId: followup.requestId, verdict: 'revise', evidence: '返工' }), /requestId already used|Review requestId conflict/,
    '已作为续跑使用的编号按回执判定冲突');
  const kept = store.load(plan.id).stages[0].attemptHistory.find(attempt => attempt.requestId === first.requestId);
  assert.equal(kept.endReason, 'max-tokens', '历史尝试没有被覆盖');
  assert.equal((await queue.followup(followup)).id, plan.id, '同一续跑请求重放照常返回');
  await assert.rejects(queue.cancel({ planId: plan.id, stageId: stage.id, attemptRequestId: first.requestId }), /ATTEMPT_SUPERSEDED/);
});
