import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest } from './fixtures.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-'));
  const setup = testQueue(cwd);
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, ...setup };
}

test('two stages stop at review, independent review unlocks only the next stage', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const started = await queue.submit(planRequest(cwd));
  assert.equal(executor.submissions.length, 1);
  executor.finish(started.stages[0].sessionId);
  await refresh(queue);
  const stopped = queue.get(started.id);
  assert.equal(stopped.stages[0].executionState, 'awaiting_review');
  assert.equal(stopped.stages[1].executionState, 'queued');
  assert.equal(executor.submissions.length, 1);
  await queue.review(reviewRequest(stopped));
  assert.equal(executor.submissions.length, 2);
  assert.equal(queue.get(started.id).stages[1].executionState, 'running');
});

test('idempotent concurrent submissions and conflicting request reuse', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const request = planRequest(cwd);
  const [first, second] = await Promise.all([queue.submit(request), queue.submit(request)]);
  assert.equal(first.id, second.id);
  assert.equal(executor.submissions.length, 1);
  await assert.rejects(queue.submit({ ...request, title: 'Different' }), /different plan/);
});

test('lost prompt acknowledgement reconciles accepted message without replay', async t => {
  const { cwd, queue, executor } = await fixture(t);
  executor.loseAcknowledgement = true;
  const plan = await queue.submit(planRequest(cwd, 1));
  assert.equal(plan.stages[0].executionState, 'needs_attention');
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'running');
  // 提示已被宿主接收，派发那一刻记下的失败与备注不再成立：运行中下一步只能是等待。
  const accepted = await queue.inspect(plan.id);
  assert.equal(accepted.nextAction, 'wait');
  assert.equal(accepted.stages[0].attempt.failure, undefined);
  assert.equal(accepted.stages[0].note, '');
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review');
  assert.equal(executor.submissions.length, 1);
});

test('pause preserves active work but prevents dispatch after review', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd));
  await queue.pause(plan.id);
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  await queue.review(reviewRequest(queue.get(plan.id)));
  assert.equal(executor.submissions.length, 1);
  await queue.resume(plan.id);
  assert.equal(executor.submissions.length, 2);
});

test('review revision rejects stale decisions and revision retries are idempotent', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  const stale = reviewRequest(queue.get(plan.id));
  await queue.pause(plan.id);
  await assert.rejects(queue.review(stale), /Plan changed/);
  const correction = reviewRequest(queue.get(plan.id), 'revise');
  await queue.review(correction);
  await queue.review(correction);
  await queue.resume(plan.id);
  assert.equal(executor.submissions.length, 2);
  assert.equal(executor.submissions[0].id, executor.submissions[1].id);
});

test('待审核会话不妨碍同目录其他会话执行', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const secondCwd = join(cwd, 'other');
  const firstCwd = join(cwd, 'first');
  await mkdir(secondCwd); await mkdir(firstCwd);
  const first = await queue.submit(planRequest(firstCwd, 1));
  const same = await queue.submit(planRequest(firstCwd, 1));
  const second = await queue.submit(planRequest(secondCwd, 1));
  executor.finish(first.stages[0].sessionId);
  await refresh(queue);
  assert.equal(queue.get(same.id).stages[0].executionState, 'running');
  assert.equal(queue.get(second.id).stages[0].executionState, 'running');
});

test('restart recovers completed response and keeps interrupted work for inspection', async t => {
  const { cwd, queue, executor, store } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  await queue.close();
  executor.finish(plan.stages[0].sessionId);
  executor.sessions.get(plan.stages[0].sessionId).live = false;
  const recovered = testQueue(cwd, { executor, store });
  await recovered.queue.start();
  assert.equal(recovered.queue.get(plan.id).stages[0].executionState, 'awaiting_review');
  assert.equal(executor.submissions.length, 1);
  await recovered.queue.close();
});

test('a cold incomplete turn is never blindly replayed after restart', async t => {
  const { cwd, queue, executor, store } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  await queue.close();
  Object.assign(executor.sessions.get(plan.stages[0].sessionId), { running: false, live: false });
  const recovered = testQueue(cwd, { executor, store });
  await recovered.queue.start();
  assert.equal(recovered.queue.get(plan.id).stages[0].executionState, 'needs_attention');
  assert.equal(executor.submissions.length, 1);
  await recovered.queue.close();
});

test('pending approvals and failed terminal turns stay distinct', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.event(sessionId, 'approval/asked', { id: 'approval-1', toolName: 'shell' });
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'waiting_approval');
  executor.event(sessionId, 'approval/decided', { id: 'approval-1', outcome: 'rejected' });
  executor.finish(sessionId, 'error');
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'failed');
});

test('background work prevents completion and confirmed cancellation waits for it', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.sessions.get(sessionId).backgroundBusy = true;
  executor.finish(sessionId);
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'waiting_background');
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'cancel_requested');
  executor.sessions.get(sessionId).backgroundBusy = false;
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'cancelled');
});

test('completion racing cancellation retains the successful result for review', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.cancel = async id => executor.finish(id);
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review');
});

test('bounded wait returns updates and can be interrupted without cancelling task', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const wait = queue.wait({ planId: plan.id, afterRevision: plan.revision, timeoutSeconds: 2 });
  await queue.pause(plan.id);
  assert.equal(await wait, true, '暂停是状态变化，等待立即结束');
  assert.equal(queue.get(plan.id).paused, true);
  const controller = new AbortController();
  const current = queue.get(plan.id);
  const interrupted = queue.wait({ planId: plan.id, afterRevision: current.revision, timeoutSeconds: 30 }, controller.signal);
  controller.abort();
  await interrupted;
  assert.equal(executor.sessions.get(plan.stages[0].sessionId).running, true);
});

test('follow-up is deduplicated and uses the same session', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const followup = { planId: plan.id, stageId: plan.stages[0].id, requestId: randomUUID(), instructions: 'Also verify the edge case.' };
  await assert.rejects(queue.followup(followup), /OWNED_WORK_ACTIVE/);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  await queue.followup(followup);
  await queue.followup(followup);
  assert.equal(executor.submissions.length, 2);
  assert.equal(executor.submissions[0].id, executor.submissions[1].id);
});

test('canonical directory validation rejects symlink escapes', async t => {
  const { cwd, queue } = await fixture(t);
  const escape = join(cwd, 'escape');
  await symlink(tmpdir(), escape, 'junction');
  await assert.rejects(queue.submit(planRequest(escape)), /allowedRoots/);
});

test('event gaps fail closed instead of fabricating a successful result', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.sessions.get(plan.stages[0].sessionId).events[1].seq = 3;
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'needs_attention');
  assert.match(queue.get(plan.id).stages[0].note, /gap/);
});

test('待审后短补充唤醒等待，旧审核失效，纯模型设置不使审核失效', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.finish(sessionId); await refresh(queue);
  const before = queue.get(plan.id);
  const oldReview = reviewRequest(before);
  const waiting = queue.wait({ planId: plan.id, afterRevision: before.revision, timeoutSeconds: 1 });
  const session = executor.sessions.get(sessionId);
  executor.event(sessionId, 'turn/start', { turn: ++session.turn });
  executor.event(sessionId, 'user/message', { source: { kind: 'user' } });
  executor.finish(sessionId); await refresh(queue);
  assert.equal(await waiting, true);
  await assert.rejects(queue.review(oldReview), /Plan changed/);
  const latest = queue.get(plan.id);
  executor.event(sessionId, 'model/selection', { provider: 'host', model: 'new' });
  await refresh(queue);
  assert.equal(queue.get(plan.id).revision, latest.revision);
  assert.equal((await queue.review(reviewRequest(latest))).stages[0].executionState, 'passed');
  assert.equal(executor.submissions.length, 1);
});

test('同目录两个会话并行，取消只影响目标会话', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const a = await queue.submit(planRequest(cwd, 1));
  const b = await queue.submit(planRequest(cwd, 1));
  const first = a.stages[0], second = b.stages[0];
  assert.ok(executor.sessions.get(first.sessionId).running && executor.sessions.get(second.sessionId).running);
  await queue.cancel({ planId: a.id, stageId: first.id });
  await refresh(queue);
  assert.equal(queue.get(a.id).stages[0].executionState, 'cancelled');
  assert.equal(queue.get(b.id).stages[0].executionState, 'running');
  executor.finish(second.sessionId); await refresh(queue);
  assert.equal(queue.get(b.id).stages[0].executionState, 'awaiting_review');
});
