import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testQueue, planRequest, refresh } from './fixtures.mjs';
import { foldStage, EventShapeChanged } from '../src/host-events.mjs';
import { PlanRequestRejected } from '../src/errors.mjs';

test('事件缺少必需字段时在推进位置之前报错，指出事件与字段', () => {
  const stage = { cursor: 0, attempt: { requestId: 'r', promptSeq: 0, currentTurn: 1, endReason: null, endSeq: -1, finalText: '', pendingApprovals: [], pendingQuestions: [] } };
  assert.throws(() => foldStage(stage, [{ seq: 1, type: 'step/start', data: { turn: 1 } }, { seq: 2, type: 'turn/end', data: { turn: 1, reason: {} } }]),
    error => error instanceof EventShapeChanged && /turn\/end/.test(error.message) && /reason\.kind/.test(error.message));
  assert.equal(stage.cursor, 1, '之前的事件已折算，出错的事件没有被跳过');
  assert.equal(stage.attempt.steps, 1);
});

test('队列：阶段停在缺字段的事件处并报告；字段补上后从同一位置继续', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-shape-'));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  const session = executor.sessions.get(sessionId);
  executor.event(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } });
  executor.event(sessionId, 'turn/end', { turn: session.turn, reason: { renamed: 'completed' } });
  session.running = false;
  await refresh(queue);
  let stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'needs_attention');
  assert.match(stage.note, /EVENT_SHAPE_CHANGED.*turn\/end.*reason\.kind/);
  assert.equal(stage.cursor, session.events.length - 2, '停在缺字段的事件之前');
  assert.deepEqual([...queue.eventShapeIssues.values()].map(issue => [issue.type, issue.fields]), [['turn/end', ['reason.kind']]]);
  session.events.at(-1).data.reason = { kind: 'completed' };
  await refresh(queue);
  stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'awaiting_review');
  assert.equal(stage.cursor, session.events.length - 1);
});

// 单条事件要么整体折算并推进位置，要么什么都不改：折算到一半抛错时不能留下半条事件的结果。
const freshAttempt = () => ({ requestId: 'r', promptSeq: 0, currentTurn: 1, endReason: null, endSeq: -1, finalText: '', pendingApprovals: [], pendingQuestions: [], usage: { input: 0, output: 0, cacheRead: 0 } });

test('折算单条事件出错时位置与尝试都停在上一条事件，报错指出事件与序号', () => {
  const stage = { cursor: 0, attempt: freshAttempt() };
  assert.throws(() => foldStage(stage, [{ seq: 1, type: 'turn/end', time: undefined, data: { turn: 1, reason: { kind: 'completed' } } }]),
    error => /turn\/end/.test(error.message) && /seq 1/.test(error.message));
  assert.equal(stage.cursor, 0);
  assert.equal(stage.attempt.endReason, null, '终止原因不能先于时间校验写入');
  assert.equal(stage.attempt.endSeq, -1);
  const before = structuredClone(stage);
  assert.throws(() => foldStage(stage, [{ seq: 1, type: 'assistant/message', time: 0, data: { message: { content: 'not-an-array' }, usage: { inputTokens: 5 } } }]),
    /assistant\/message/);
  assert.deepEqual(stage, before, '内容格式不对时不改用量与正文');
});

test('队列：折算出错的事件不被跳过，阶段不会凭半条事件进入待审；事件修正后从原位置继续', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-fold-'));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.finish(sessionId);
  const session = executor.sessions.get(sessionId);
  session.events.at(-1).time = undefined;
  await refresh(queue); await refresh(queue);
  let stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'needs_attention');
  assert.match(stage.note, /turn\/end/);
  assert.equal(stage.cursor, session.events.length - 2, '停在出错的事件之前');
  assert.equal(stage.attempt.endReason, null);
  session.events.at(-1).time = Date.now();
  await refresh(queue);
  stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'awaiting_review');
  assert.equal(stage.cursor, session.events.length - 1);
});

// 宿主历史事件不可改：折算失败的事件不能挡住停止请求，也不能让取消中的阶段永远停不下来。
test('运行中遇到折算失败的事件：取消照常请宿主停止，归属工作停止后转为已取消', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-fold-cancel-'));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  executor.event(sessionId, 'assistant/message', { message: { content: 'not-an-array' } });
  await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'needs_attention');
  let stops = 0; const stop = executor.cancel.bind(executor);
  executor.cancel = async (...args) => { stops++; return stop(...args); };
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  assert.equal(stops, 1, '折算失败不影响发出停止请求');
  await refresh(queue);
  const stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'cancelled');
  assert.match(stage.note, /assistant\/message/);
  assert.equal((await queue.cancelPlan({ planId: plan.id })).stages[0].executionState, 'cancelled', '计划可以结束');
});

test('取消时发现事件缺字段：阶段备注点名，状态报告里记下这种事件', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-cancel-shape-'));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.cancel = async () => {
    throw Object.assign(new PlanRequestRejected('CANCEL_SCOPE_UNKNOWN: 以下工作未确认停止，请在 DSH 核查：宿主事件 job/registered 缺少字段 jobId（EVENT_SHAPE_CHANGED，seq 5）'),
      { eventShape: { type: 'job/registered', fields: ['jobId'] } });
  };
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  const stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'cancel_requested');
  assert.match(stage.note, /Cancellation needs reconciliation.*job\/registered 缺少字段 jobId/);
  assert.deepEqual([...queue.eventShapeIssues.values()].map(issue => [issue.type, issue.fields]), [['job/registered', ['jobId']]]);
});

// 提示被接收之前，同一个会话可能先跑完别的轮次（例如用户刚好在 DSH 里发了消息）。那些轮次的结束与步数不属于本次尝试。
test('提示被接收前的其他轮次不算到本次尝试上：接收时清掉它们留下的结束原因、失败与步数', () => {
  const unreceived = () => ({ cursor: 0, attempt: { ...freshAttempt(), promptSeq: -1, currentTurn: null, steps: 0 } });
  const ownTurn = [
    { seq: 4, type: 'turn/start', time: 4, data: { turn: 2 } },
    { seq: 5, type: 'step/start', time: 5, data: { turn: 2 } },
    { seq: 6, type: 'user/message', time: 6, data: { source: { kind: 'user', rpcId: 'r' } } },
  ];
  for (const reason of [{ kind: 'completed' }, { kind: 'error', error: { code: 'PROVIDER', message: 'upstream failed' } }]) {
    const stage = unreceived();
    foldStage(stage, [
      { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
      { seq: 2, type: 'step/start', time: 2, data: { turn: 1 } },
      { seq: 3, type: 'turn/end', time: 3, data: { turn: 1, reason } },
      ...ownTurn,
    ]);
    assert.equal(stage.attempt.promptSeq, 6);
    assert.equal(stage.attempt.endReason, null, '别的轮次的结束原因不留给本次尝试');
    assert.equal(stage.attempt.endSeq, -1, '否则按尝试读事件时上界早于提示，整页为空');
    assert.equal(stage.attempt.failure, undefined);
    assert.equal(stage.attempt.endedAt, undefined);
    assert.equal(stage.attempt.steps, 1, '只算本轮的步，宿主先写 step/start 再写 user/message');
  }
  // 本轮在 user/message 落盘前就因参数校验失败结束：没有后续的接收，真实终止原因保留。
  const rejected = unreceived();
  foldStage(rejected, [{ seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 2, type: 'turn/end', time: 2, data: { turn: 1, reason: { kind: 'error', error: { code: 'BAD_REQUEST', message: 'invalid' } } } }]);
  assert.equal(rejected.attempt.endReason, 'error');
  assert.equal(rejected.attempt.failure.code, 'BAD_REQUEST');
});
