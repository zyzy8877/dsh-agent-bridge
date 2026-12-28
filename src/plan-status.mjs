import { stageStates, executing, planBlocking } from './stage-states.mjs';
import { fingerprint } from './fingerprint.mjs';

// 计划级判定：当前阶段、派发等待原因、完成度、下一步、终审是否仍然有效。只读传入的计划，不读库、不调宿主。
// 派发等待原因要看其他未结束计划是否占着同一会话，由调用方通过 unfinishedPlans() 提供；只在当前阶段排队时才调用它，
// 运行中的计划查询状态不会因此多读一遍库。

// 终审记录里存着当时的工作指纹，之后再有新的尝试或评审，旧终审就不再代表当前工作。三代格式都要继续识别：
// 键名、键序或取值方式任何变化都会让历史终审失效，已完成的计划随之退回待终审。
const stageReviewFingerprint = plan => fingerprint(plan.stages.map(stage => ({ id: stage.id, reviews: stage.reviews.length })));
const legacyWorkFingerprint = plan => fingerprint(plan.stages.map(stage => ({ id: stage.id, reviews: stage.reviews.length, attempt: stage.attempt?.requestId ?? null })));
const workFingerprint = plan => fingerprint({ previous: legacyWorkFingerprint(plan), ends: plan.stages.map(stage => stage.attempt?.endSeq ?? null) });

// 新终审记录要写入的工作指纹。
export const finalReviewStamp = plan => 'work-v2:' + workFingerprint(plan);

// 最近一次终审是否仍对应当前的工作。
export function finalReviewCurrent(plan) {
  const review = plan.taskReviews?.at(-1);
  if (!review) return false;
  if (review.stageFingerprint?.startsWith('work-v2:')) return review.stageFingerprint === finalReviewStamp(plan);
  if (review.stageFingerprint?.startsWith('work:')) return review.stageFingerprint === 'work:' + legacyWorkFingerprint(plan);
  // 旧记录没有尝试指纹；审核后开始的新尝试不能沿用旧结论。
  return (!review.stageFingerprint || review.stageFingerprint === stageReviewFingerprint(plan))
    && plan.stages.every(stage => !stage.attempt?.startedAt || stage.attempt.startedAt <= review.reviewedAt);
}

// 当前阶段：第一个未通过的阶段。阶段按顺序执行，派发、下一步与终审都以它为准。
export const currentStage = plan => plan.stages.find(stage => stage.reviewState !== 'passed');

// 排队的当前阶段为什么还没开始；派发与状态报告共用这一个判断。返回 null 表示可以派发。
export function dispatchHold(plan, unfinishedPlans) {
  if (plan.paused) return { reason: 'paused' };
  if (finalReviewCurrent(plan) && plan.taskReviews.at(-1).verdict === 'revise') return { reason: 'task-review-revise' };
  const stage = currentStage(plan);
  const occupant = unfinishedPlans().find(other => other.id !== plan.id && other.stages.some(candidate =>
    candidate.sessionId === stage?.sessionId && candidate.attempt && candidate.executionState !== 'cancelled' && candidate.reviewState !== 'passed'));
  if (occupant) return { reason: 'session-busy', planId: occupant.id };
  return null;
}

// 计划完成度与下一步。完成度区分三件事：阶段工作结束（全部通过）≠ 任务完成（契约计划还要有当前有效的终审 pass）；
// 全部阶段通过或取消而有未通过的，计划已被放弃。下一步按当前阶段的状态取值，失败分类给出的建议优先。
export function planStatus(plan, unfinishedPlans) {
  const allPassed = plan.stages.every(stage => stage.reviewState === 'passed');
  const active = plan.stages.some(stage => executing.has(stage.executionState));
  const blocked = plan.stages.find(stage => planBlocking.has(stage.executionState));
  const current = currentStage(plan);
  let completion = plan.contract ? (allPassed ? 'ready_for_final_review' : blocked ? 'needs_attention' : 'in_progress') : allPassed ? 'legacy_completed' : blocked ? 'needs_attention' : 'in_progress';
  const cancelled = !allPassed && plan.stages.every(stage => stage.reviewState === 'passed' || stage.executionState === 'cancelled');
  if (cancelled) completion = 'cancelled';
  const taskReview = plan.taskReviews?.at(-1);
  const reviewCurrent = finalReviewCurrent(plan);
  if (plan.contract && reviewCurrent && !active && !cancelled) {
    if (taskReview.verdict === 'pass' && allPassed) completion = 'completed';
    else if (taskReview.verdict === 'revise') completion = 'needs_attention';
  }
  const hold = current?.executionState === 'queued' ? dispatchHold(plan, unfinishedPlans) : null;
  let nextAction;
  if (completion === 'cancelled') nextAction = 'none';
  else if (completion === 'completed' || completion === 'legacy_completed') nextAction = 'deliver';
  else if (completion === 'ready_for_final_review') nextAction = 'review-task-evidence';
  else if (reviewCurrent && taskReview.verdict === 'revise' && !active) nextAction = 'address-review-findings';
  else if (current?.executionState === 'queued') nextAction = hold?.reason === 'paused' ? 'resume-when-ready' : 'wait';
  // 失败分类给的建议只在阶段卡住时有意义；执行中、等审批时残留的旧失败不能打断调用方的等待。
  else if (current) nextAction = (planBlocking.has(current.executionState) && current.executionState !== 'cancelled' && current.attempt?.failure?.nextAction) || stageStates[current.executionState].next;
  else nextAction = 'wait';
  return {
    completion, nextAction, dispatchHold: hold,
    currentBlocker: blocked ? { stageId: blocked.id, executionState: blocked.executionState, failure: blocked.attempt?.failure, note: blocked.note } : null,
    finalReview: taskReview ? { verdict: taskReview.verdict, reviewedAt: taskReview.reviewedAt, current: reviewCurrent,
      unmetCriteria: taskReview.criteria.filter(item => item.verdict !== 'pass') } : null,
  };
}
