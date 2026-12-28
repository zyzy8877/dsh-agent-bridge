import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, staticBindings } from './fixtures.mjs';
import { planStatus } from '../src/plan-status.mjs';

async function fixture(t, sessionBindings) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-next-')));
  const a = join(root, 'a'); const b = join(root, 'b');
  await mkdir(a); await mkdir(b);
  const setup = testQueue(root, { sessionBindings });
  t.after(async () => { await setup.queue.close(); await rm(root, { recursive: true, force: true }); });
  return { root, a, b, ...setup };
}

test('排队阶段：下一步为等待，暂停有明确原因且不影响其他会话', async t => {
  const { a, b, queue } = await fixture(t);
  const running = await queue.submit(planRequest(a, 1));
  const otherDirectory = await queue.submit(planRequest(b, 1));
  const sameDirectory = await queue.submit(planRequest(a, 1));
  let status = await queue.inspect(otherDirectory.id);
  assert.equal(status.nextAction, 'wait');
  assert.equal(status.dispatchHold, null);
  await queue.pause(sameDirectory.id);
  status = await queue.inspect(sameDirectory.id);
  assert.equal(status.paused, true);
  assert.equal(status.stages[0].executionState, 'running', '暂停不打断当前执行');
  assert.equal((await queue.inspect(running.id)).dispatchHold, null, '执行中的计划没有派发等待原因');
});

test('同目录不同会话不等待；状态字段排在返回的最前面', async t => {
  const { a, queue, executor } = await fixture(t);
  const first = await queue.submit(planRequest(a, 1));
  executor.finish(first.stages[0].sessionId); await refresh(queue);
  const waiting = await queue.submit(planRequest(a, 1));
  const status = await queue.inspect(waiting.id);
  assert.equal(status.dispatchHold, null);
  assert.equal(status.stages[0].executionState, 'running');
  assert.deepEqual(Object.keys(status).slice(0, 6), ['id', 'title', 'cwd', 'revision', 'completion', 'nextAction']);
});

test('等待审批交给用户；需要关注且无失败分类时先核对；放弃单个阶段后提示重排或取消计划', async t => {
  const { a, b, queue, executor } = await fixture(t);
  const approval = await queue.submit(planRequest(a, 1));
  executor.event(approval.stages[0].sessionId, 'approval/asked', { id: 'approval-1', toolName: 'bash' });
  await refresh(queue);
  assert.equal(queue.get(approval.id).stages[0].executionState, 'waiting_approval');
  assert.equal((await queue.inspect(approval.id)).nextAction, 'hand-to-user-in-harness');
  const session = executor.sessions.get(approval.stages[0].sessionId);
  session.running = false;
  await refresh(queue);
  const stuck = await queue.inspect(approval.id);
  assert.equal(stuck.stages[0].executionState, 'needs_attention');
  assert.equal(stuck.nextAction, 'reconcile-without-replay');
  const abandoned = await queue.submit(planRequest(b, 2));
  executor.finish(abandoned.stages[0].sessionId); await refresh(queue);
  await queue.cancel({ planId: abandoned.id, stageId: abandoned.stages[0].id });
  const dead = await queue.inspect(abandoned.id);
  assert.equal(dead.nextAction, 'replan-or-cancel-plan');
  assert.equal(dead.dispatchHold, null);
});

test('同一 Codex 会话已有未结束计划时，拒绝消息带上计划 ID、下一步与放弃方式', async t => {
  const bindings = staticBindings();
  const { a, queue, executor } = await fixture(t, bindings);
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  await executor.create(sessionId);
  bindings.ready.push({ codexThreadId, sessionId, cwd: a });
  const first = await queue.submit({ ...planRequest(a, 1), codexThreadId });
  executor.finish(sessionId); await refresh(queue);
  await assert.rejects(queue.submit({ ...planRequest(a, 1), codexThreadId }), error =>
    error.message.includes('SESSION_PLAN_ACTIVE') && error.message.includes(first.id) && error.message.includes('review-stage') && error.message.includes('plan_cancel'));
});

test('失败分类给的建议只在阶段卡住时采用：执行中残留的旧失败不打断等待', () => {
  const failure = { category: 'uncertain', code: 'TIMEOUT', message: 'send timed out', nextAction: 'reconcile-without-replay' };
  const plan = state => ({ id: 'p', paused: false, stages: [{ id: 's', sessionId: 'x', executionState: state, reviewState: 'pending', note: '', attempt: { failure } }] });
  for (const state of ['running', 'waiting_approval', 'waiting_input', 'waiting_background', 'cancel_requested', 'submitting']) {
    assert.notEqual(planStatus(plan(state), () => []).nextAction, 'reconcile-without-replay', state);
  }
  assert.equal(planStatus(plan('running'), () => []).nextAction, 'wait');
  for (const state of ['needs_attention', 'failed', 'interrupted']) assert.equal(planStatus(plan(state), () => []).nextAction, 'reconcile-without-replay', state);
  assert.equal(planStatus(plan('cancelled'), () => []).nextAction, 'none');
});
