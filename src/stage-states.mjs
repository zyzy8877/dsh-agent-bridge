// 阶段状态机：每个执行状态的性质，以及由宿主观察推出状态的规则。对账、停止、续跑、验收与下一步都从这里取值。
//   executing   已派发的工作尚未收敛，取消和宿主退出前都要核对
//   reconcile   对账时需要读取会话
//   abandonable 会话确认停止后可以直接放弃（不发停止请求）
//   blocksPlan  计划因此需要 Codex 处理
//   stoppable   stage_cancel 可以请宿主停止
//   reviewable  stage_review 可以记录结论
//   continuable stage_followup 可以开始下一次尝试（会话仍须确认空闲）
//   next        当前阶段处于该状态时的默认下一步
export const stageStates = {
  queued: { executing: false, reconcile: false, abandonable: false, blocksPlan: false, stoppable: false, reviewable: false, continuable: false, next: 'wait' },
  submitting: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: false, next: 'wait' },
  running: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: true, next: 'wait' },
  waiting_approval: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: true, next: 'hand-to-user-in-harness' },
  waiting_input: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: true, next: 'hand-to-user-in-harness' },
  waiting_background: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: true, next: 'wait' },
  cancel_requested: { executing: true, reconcile: true, abandonable: false, blocksPlan: false, stoppable: true, reviewable: false, continuable: false, next: 'wait' },
  awaiting_review: { executing: false, reconcile: true, abandonable: true, blocksPlan: false, stoppable: false, reviewable: true, continuable: true, next: 'review-stage' },
  needs_attention: { executing: false, reconcile: true, abandonable: true, blocksPlan: true, stoppable: true, reviewable: false, continuable: true, next: 'reconcile-without-replay' },
  failed: { executing: false, reconcile: true, abandonable: true, blocksPlan: true, stoppable: false, reviewable: false, continuable: true, next: 'inspect-effects-and-repair' },
  interrupted: { executing: false, reconcile: true, abandonable: true, blocksPlan: true, stoppable: false, reviewable: false, continuable: true, next: 'inspect-effects-before-resuming' },
  // 放弃单个阶段后，后续阶段不会越过它派发，只能重排或取消计划。
  cancelled: { executing: false, reconcile: false, abandonable: false, blocksPlan: true, stoppable: false, reviewable: false, continuable: true, next: 'replan-or-cancel-plan' },
  passed: { executing: false, reconcile: false, abandonable: false, blocksPlan: false, stoppable: false, reviewable: false, continuable: false, next: null },
};

const statesWhere = predicate => Object.keys(stageStates).filter(name => predicate(stageStates[name]));
export const executingStates = statesWhere(state => state.executing);
export const executing = new Set(executingStates);
export const reconciled = new Set(statesWhere(state => state.reconcile));
export const abandonable = new Set(statesWhere(state => state.abandonable));
export const planBlocking = new Set(statesWhere(state => state.blocksPlan));

// 会话或它归属的工作（后台作业、子代理、收件箱）仍有活动。无法确认已停止也按仍有活动处理。
// 不含“会话是否存在”：各调用方对会话缺失的处理不同，由它们自己判断。
export function ownedWorkActive(snapshot) {
  return Boolean(snapshot.running || snapshot.backgroundBusy || snapshot.uncertainty);
}

// 由一次宿主观察推出阶段的执行状态与备注。stage 是已折算本次事件的阶段，其 executionState 仍是观察前的状态。
// 取消中的阶段在归属工作停止前保持取消中，备注保留，提示是否需要重发停止请求。
export function observedStageState(stage, snapshot) {
  const { attempt, executionState: previous } = stage;
  const cancelling = previous === 'cancel_requested';
  const unchanged = { executionState: previous, note: stage.note };
  if (!snapshot.exists) return { executionState: cancelling ? previous : 'needs_attention', note: 'Session is missing; submission was not replayed' };
  // 会话确实在工作时，先前派发失败或读取延迟留下的备注已不成立。
  if (snapshot.running) {
    if (cancelling) return unchanged;
    return { executionState: snapshot.waitingInput ? 'waiting_input' : attempt.pendingApprovals.length ? 'waiting_approval' : 'running', note: '' };
  }
  if (snapshot.backgroundBusy) return cancelling ? unchanged : { executionState: 'waiting_background', note: '' };
  if (snapshot.uncertainty) return { executionState: cancelling ? previous : 'needs_attention', note: snapshot.uncertainty };
  if (attempt.endReason === 'error' && attempt.failure) {
    return { executionState: attempt.failure.category === 'explicit-limit' ? 'interrupted' : 'failed', note: attempt.failure.message };
  }
  if (attempt.promptSeq < 0) return { executionState: 'needs_attention', note: 'No durable acceptance of the submitted request; not replayed' };
  if (!attempt.endReason) return { executionState: 'needs_attention', note: snapshot.runtimeError || 'Execution has no confirmed terminal turn' };
  // 会话未加载说明 Desktop 重启过。若完成是在重启后才看到的，重启前的工具操作与后台工作可能没有善后；
  // 已在会话加载时确认过完成（观察前已待审）则不受影响。
  if (!snapshot.live && previous !== 'awaiting_review' && (attempt.backgroundObserved || attempt.toolObserved)) {
    return { executionState: 'needs_attention', note: 'Desktop restarted after tool work; verify side effects and background work before continuing' };
  }
  if (attempt.endReason === 'completed') return { executionState: 'awaiting_review', note: '' };
  if (cancelling && ['aborted', 'cancelled', 'interrupted'].includes(attempt.endReason)) {
    return { executionState: 'cancelled', note: 'Cancellation observed after owned work settled' };
  }
  return { executionState: ['max-tokens', 'interrupted'].includes(attempt.endReason) ? 'interrupted' : 'failed', note: 'Harness terminal reason: ' + attempt.endReason };
}
