import test from 'node:test';
import assert from 'node:assert/strict';
import { stageStates, executingStates, observedStageState, ownedWorkActive } from '../src/stage-states.mjs';
import { planRecordSchema } from '../src/records.mjs';

test('状态性质表与记录结构的状态枚举完全一致，每个状态都登记了全部性质', () => {
  const recorded = planRecordSchema.shape.stages.element.shape.executionState.options;
  assert.deepEqual(Object.keys(stageStates).sort(), [...recorded].sort());
  for (const [name, state] of Object.entries(stageStates)) {
    assert.deepEqual(Object.keys(state).sort(), ['abandonable', 'blocksPlan', 'continuable', 'executing', 'next', 'reconcile', 'reviewable', 'stoppable'], name);
    assert.equal(typeof state.executing, 'boolean', name);
    // 宿主尚未收敛的执行阶段需要继续观察，也都可以请求停止。
    if (state.executing) { assert.equal(state.reconcile, true, name); assert.equal(state.stoppable, true, name); }
  }
  assert.deepEqual(executingStates, ['submitting', 'running', 'waiting_approval', 'waiting_input', 'waiting_background', 'cancel_requested']);
  const where = column => Object.keys(stageStates).filter(name => stageStates[name][column]);
  assert.deepEqual(where('reviewable'), ['awaiting_review']);
  assert.deepEqual(where('stoppable'), [...executingStates, 'needs_attention']);
  assert.deepEqual(Object.keys(stageStates).filter(name => !stageStates[name].continuable), ['queued', 'submitting', 'cancel_requested', 'passed']);
});

test('会话或归属工作仍有活动：运行、后台作业、无法确认都算，会话是否存在另行判断', () => {
  assert.equal(ownedWorkActive({ exists: true, running: false, backgroundBusy: false }), false);
  for (const busy of [{ running: true }, { backgroundBusy: true }, { uncertainty: '子会话无法检查' }]) assert.equal(ownedWorkActive({ exists: true, ...busy }), true);
  assert.equal(ownedWorkActive({ exists: false }), false);
});

// 由宿主观察推出阶段状态的判定表，与对账原先的分支逐条对应。
const attempt = overrides => ({ promptSeq: 3, endReason: 'completed', pendingApprovals: [], toolObserved: false, backgroundObserved: false, ...overrides });
const idle = overrides => ({ exists: true, live: true, running: false, backgroundBusy: false, ...overrides });
const derive = (executionState, attemptOverrides, snapshot, note = 'earlier') => observedStageState({ executionState, note, attempt: attempt(attemptOverrides) }, snapshot);

test('宿主观察推出的阶段状态：执行中、待审、失败与中断', () => {
  assert.deepEqual(derive('running', {}, { exists: false }), { executionState: 'needs_attention', note: 'Session is missing; submission was not replayed' });
  assert.deepEqual(derive('running', { endReason: null }, idle({ running: true })), { executionState: 'running', note: '' });
  assert.deepEqual(derive('running', { endReason: null }, idle({ running: true, waitingInput: true })), { executionState: 'waiting_input', note: '' });
  assert.deepEqual(derive('running', { endReason: null, pendingApprovals: ['a'] }, idle({ running: true })), { executionState: 'waiting_approval', note: '' });
  assert.deepEqual(derive('running', {}, idle({ backgroundBusy: true })), { executionState: 'waiting_background', note: '' });
  assert.deepEqual(derive('running', {}, idle({ uncertainty: '子会话无法检查' })), { executionState: 'needs_attention', note: '子会话无法检查' });
  assert.deepEqual(derive('running', { endReason: 'error', failure: { category: 'explicit-limit', message: '步数上限' } }, idle()), { executionState: 'interrupted', note: '步数上限' });
  assert.deepEqual(derive('running', { endReason: 'error', failure: { category: 'execution', message: '执行失败' } }, idle()), { executionState: 'failed', note: '执行失败' });
  assert.deepEqual(derive('submitting', { promptSeq: -1, endReason: null }, idle()), { executionState: 'needs_attention', note: 'No durable acceptance of the submitted request; not replayed' });
  assert.deepEqual(derive('running', { endReason: null }, idle({ runtimeError: '模型报错' })), { executionState: 'needs_attention', note: '模型报错' });
  assert.deepEqual(derive('running', { endReason: null }, idle()), { executionState: 'needs_attention', note: 'Execution has no confirmed terminal turn' });
  assert.deepEqual(derive('running', { toolObserved: true }, idle({ live: false })).executionState, 'needs_attention', '重启前做过工具操作');
  assert.deepEqual(derive('awaiting_review', { toolObserved: true }, idle({ live: false })), { executionState: 'awaiting_review', note: '' }, '会话加载时已确认完成');
  assert.deepEqual(derive('running', {}, idle()), { executionState: 'awaiting_review', note: '' });
  assert.deepEqual(derive('running', { endReason: 'max-tokens' }, idle()), { executionState: 'interrupted', note: 'Harness terminal reason: max-tokens' });
  assert.deepEqual(derive('running', { endReason: 'refused' }, idle()), { executionState: 'failed', note: 'Harness terminal reason: refused' });
});

test('宿主观察推出的阶段状态：取消中只在归属工作停止后才变', () => {
  assert.deepEqual(derive('cancel_requested', {}, { exists: false }), { executionState: 'cancel_requested', note: 'Session is missing; submission was not replayed' });
  assert.deepEqual(derive('cancel_requested', { endReason: null }, idle({ running: true })), { executionState: 'cancel_requested', note: 'earlier' }, '保留备注，提示是否需要重试');
  assert.deepEqual(derive('cancel_requested', {}, idle({ backgroundBusy: true })), { executionState: 'cancel_requested', note: 'earlier' });
  assert.deepEqual(derive('cancel_requested', {}, idle({ uncertainty: '子会话无法检查' })), { executionState: 'cancel_requested', note: '子会话无法检查' });
  assert.deepEqual(derive('cancel_requested', { endReason: 'aborted' }, idle()), { executionState: 'cancelled', note: 'Cancellation observed after owned work settled' });
  assert.deepEqual(derive('cancel_requested', {}, idle()), { executionState: 'awaiting_review', note: '' }, '完成先于取消时保留成果待审');
});
