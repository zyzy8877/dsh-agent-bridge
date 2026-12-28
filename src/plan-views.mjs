// MCP 返回给 Codex 的分层视图：完整记录（plan_record）、工作视图（plan_get）、状态摘要（plan_wait 与各变更操作）、
// 计划清单（plan_list）。后三层都从完整记录投影而来。
// 一份计划里有两类内容：Codex 自己写的（契约、指令、证据、审核意见）和桥接与 Harness 产生的
// （执行状态、回复正文、失败、下一步）。工作视图与状态摘要只含后者；Codex 需要回看自己写过的内容时读完整记录。
// 状态字段在前、阶段明细与回复正文在后：客户端从中间截断长返回时，计划级状态不会丢。
// 键名沿用存储记录（id、attempt.finalText、checkpoint），技能脚本的字段挑选因此继续适用。

// 完整记录：存储的计划加上判定结果（plan-status.mjs）与固定说明。workspaceAssociation 要问宿主，只有 plan_get 与
// plan_record 需要，其他视图不传。staleEvidenceIds 等恒为 null 的字段是旧版本返回过的，调用方仍在读取，保留。
export function recordView(plan, status, workspaceAssociation) {
  const { completion, nextAction, dispatchHold, currentBlocker, finalReview } = status;
  const allStages = [...plan.stages, ...(plan.retiredStages ?? [])];
  return { id: plan.id, title: plan.title, cwd: plan.cwd, revision: plan.revision, completion, nextAction, dispatchHold, currentBlocker, finalReview, paused: plan.paused,
    ...plan, verification: plan.contract ? 'contract' : 'legacy', staleEvidenceIds: null, affectedCriteria: null, workspaceAssociation,
    // completed 是已记录的 Codex 验收决定，不宣称查询时重新检查过当前文件。
    fileAudit: { owner: 'codex', scope: 'task-scoped', automaticWorkspaceScan: false, evidenceFreshness: 'not-rechecked', lastReviewAt: finalReview?.reviewedAt ?? null },
    permissionBoundaries: {
      workspaceRoot: plan.cwd,
      writePaths: '阶段 writePaths 记录约定的修改范围，供任务验收使用。',
      shellWrites: '文件操作、Bash、审批与缓存写入遵循 DSH 有效策略。',
    },
    workspaceChanges: null, workspaceIssue: null,
    continuation: { default: 'same-session', checkpointRestores: 'same-session', newSessionRequires: 'explicit-human-request-outside-task-tools' },
    // 先找现行阶段，退役阶段只作历史兜底。各组内优先靠后的阶段及其最近一次存档。
    latestCheckpoint: [...(plan.retiredStages ?? []), ...plan.stages].reverse().map(stage => stage.checkpoint
      ?? [...(stage.attemptHistory ?? [])].reverse().find(attempt => attempt.checkpoint)?.checkpoint).find(Boolean) ?? null,
    attempts: allStages.flatMap(stage => [...new Map([...(stage.attemptHistory ?? []), ...(stage.attempt ? [stage.attempt] : [])].map(attempt => [attempt.requestId, attempt])).values()].map(attempt => ({
      stageId: stage.id, sessionId: attempt.sessionId ?? stage.sessionId, requestId: attempt.requestId,
      stageDisposition: plan.stages.includes(stage) ? 'current' : 'retired',
      startedAt: attempt.startedAt, endedAt: attempt.endedAt, endReason: attempt.endReason,
      failure: attempt.failure, steps: attempt.steps, toolCalls: attempt.toolCalls, usage: attempt.usage,
    }))),
  };
}

function attemptStatus(attempt) {
  if (!attempt) return null;
  return { requestId: attempt.requestId, startedAt: attempt.startedAt, endedAt: attempt.endedAt, endReason: attempt.endReason,
    steps: attempt.steps, toolCalls: attempt.toolCalls, pendingApprovals: attempt.pendingApprovals, pendingQuestions: attempt.pendingQuestions,
    observedRoute: attempt.observedRoute, endSeq: attempt.endSeq, failure: attempt.failure };
}

// 阶段声明的访问模式是任务约定，桥接不强制、也不切换会话模式。派发时会话的实际模式与声明不同就如实标出：
// 例如只读阶段跑在可写会话上，Codex 可据此决定是否额外核对有无意外改动。一致或未声明时不带这个字段。
function accessMismatch(stage) {
  const actual = stage.workspaceCheck?.mode;
  return stage.access && actual && actual !== stage.access ? { accessMismatch: { declared: stage.access, actual } } : {};
}

const stageStatus = stage => ({ id: stage.id, title: stage.title, sessionId: stage.sessionId,
  executionState: stage.executionState, reviewState: stage.reviewState, ...accessMismatch(stage), note: stage.note, attempt: attemptStatus(stage.attempt) });

function planHeader(plan) {
  const ignoredExecutionFields = Object.keys(plan.execution ?? {});
  return {
    ...(ignoredExecutionFields.length ? { ignoredExecutionFields,
      executionNotice: '已停用指定的执行参数。推理强度由 DSH 管理，桥接不限制模型步数。' } : {}),
    id: plan.id, title: plan.title, cwd: plan.cwd, revision: plan.revision,
    completion: plan.completion, nextAction: plan.nextAction, dispatchHold: plan.dispatchHold, currentBlocker: plan.currentBlocker, paused: plan.paused,
    // 审核意见是 Codex 写的，只保留结论与未通过的条件。
    finalReview: plan.finalReview && { verdict: plan.finalReview.verdict, reviewedAt: plan.finalReview.reviewedAt, current: plan.finalReview.current,
      unmetCriteria: plan.finalReview.unmetCriteria.map(item => ({ criterionId: item.criterionId, verdict: item.verdict })) },
  };
}

// 状态摘要：等待与各变更操作的返回，约 1 KB。
export function statusView(plan) {
  return { ...planHeader(plan), stages: plan.stages.map(stageStatus) };
}

// 工作视图：plan_get 的返回。在状态摘要之外补上尝试摘要，以及未通过阶段的检查点与 Harness 回复正文。
export function workView(plan) {
  return {
    ...planHeader(plan),
    workspaceAssociation: plan.workspaceAssociation, workspaceCheck: plan.workspaceCheck, fileAudit: plan.fileAudit,
    permissionBoundaries: plan.permissionBoundaries, attempts: plan.attempts,
    stages: plan.stages.map(stage => {
      const status = stageStatus(stage);
      if (stage.reviewState === 'passed') return status;
      return { ...status, ...(stage.checkpoint ? { checkpoint: stage.checkpoint } : {}),
        attempt: status.attempt && { ...status.attempt, finalText: stage.attempt.finalText } };
    }),
  };
}

// 计划清单：plan_list 的返回，是状态摘要在“多个计划”上的对应物。
// 未结束的计划给与 plan_wait 同形的状态摘要，并带上所属线程，便于认出是哪个聊天的；
// 已结束的每个只占一行，带完成度与下一步：阶段都结束不等于事情办完（例如终审要求修改）。
// 大小只取决于未结束计划数与条数上限，不随历史增长；省略数量放在最前，被截断时也不会丢。
export function planListView({ finishedOmitted, unfinished, finished }) {
  return {
    finishedOmitted,
    unfinished: unfinished.map(plan => ({ codexThreadId: plan.codexThreadId ?? null, ...statusView(plan) })),
    finished: finished.map(plan => ({ id: plan.id, title: plan.title, cwd: plan.cwd, codexThreadId: plan.codexThreadId ?? null,
      completion: plan.completion, nextAction: plan.nextAction, updatedAt: plan.updatedAt })),
  };
}
