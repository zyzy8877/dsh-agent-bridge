import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { boundedText as text, accessSchema, contractSchema, stageInputSchema, artifactSchema,
  evidenceItemSchema, changeReviewSchema, checkpointSchema, failureSchema, routeSchema,
  workspaceCheckSchema, snapshotSchema, changeSchema, validateStageContract } from './contracts.mjs';

const executionSchema = z.object({
  reasoningEffort: z.string().trim().min(1).max(48).optional().describe('Deprecated. Accepted for compatibility and ignored. DSH selects reasoning effort.'),
  maxSteps: z.number().int().min(1).max(10000).optional().describe('Deprecated. Accepted for compatibility and ignored. The bridge does not limit model steps.'),
}).strict();
export const submitSchema = z.object({
  requestId: z.string().uuid(), title: text.max(200), cwd: text,
  codexThreadId: z.string().uuid().optional(),
  sourceGroup: z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/).optional()
    .describe('Exact original Codex project/sidebar group name, without the codex- prefix. Omit only for an ungrouped chat.'),
  stages: z.array(stageInputSchema).min(1).max(50), execution: executionSchema.optional(),
  contract: contractSchema.optional(), relatedPlanId: z.string().uuid().optional(),
}).strict().superRefine((request, context) => validateStageContract(request.contract, request.stages, context));
export const stageAddressSchema = z.object({ planId: z.string().uuid(), stageId: z.string().uuid() }).strict();
export const planAddressSchema = z.object({ planId: z.string().uuid() }).strict();
export const planCancelSchema = planAddressSchema.extend({
  expectedRevision: z.number().int().nonnegative().optional().describe('Latest plan revision you read. If the plan changed since (e.g. a new attempt started), the cancel is rejected so a delayed request cannot abandon newer work.'),
});
// 取消针对的是某一次尝试：带上它的 requestId，迟到的旧请求就不会停掉之后开始的尝试。省略时取消当前尝试。
export const stageCancelSchema = stageAddressSchema.extend({
  attemptRequestId: z.string().uuid().optional().describe('requestId of the attempt you mean to stop (stage.attempt.requestId from plan_wait/plan_get). Rejected with ATTEMPT_SUPERSEDED if a newer attempt has started.'),
});
// 已结束计划的条数设上限：清单的大小不能由调用方放大到随历史增长，更早的计划按编号查。
export const planListSchema = z.object({ codexThreadId: z.string().uuid().optional(), finishedLimit: z.number().int().min(0).max(50).default(5) }).strict();
const revisionFields = { requestId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() };
export const followupSchema = stageAddressSchema.extend({
  requestId: z.string().uuid(), expectedRevision: z.number().int().nonnegative().optional(), instructions: text,
  checkpoint: checkpointSchema.optional(),
  changeReview: z.array(changeReviewSchema).max(500).optional(),
  recovery: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('same-session') }).strict(),
    z.object({ kind: z.literal('from-checkpoint'), checkpoint: checkpointSchema }).strict(),
  ]).optional(),
});
export const reviewSchema = stageAddressSchema.extend({
  ...revisionFields, verdict: z.enum(['pass', 'revise']), evidence: text,
  evidenceItems: z.array(evidenceItemSchema).max(100).optional(),
  changeReview: z.array(changeReviewSchema).max(500).optional(),
  checkpoint: checkpointSchema.optional(),
});
export const replanSchema = planAddressSchema.extend({ ...revisionFields, reason: text, stages: z.array(stageInputSchema).min(1).max(50) });
const criterionVerdictSchema = z.object({
  criterionId: z.string(), verdict: z.enum(['pass', 'fail', 'unverified']),
  evidenceIds: z.array(z.string()).max(100), explanation: text,
}).strict();
export const planReviewSchema = planAddressSchema.extend({
  ...revisionFields, verdict: z.enum(['pass', 'revise']), evidence: text,
  criteria: z.array(criterionVerdictSchema).min(1).max(100),
  evidenceItems: z.array(evidenceItemSchema).max(100),
  changeReview: z.array(changeReviewSchema).max(500).optional(),
  backgroundDisposition: text, limitations: z.array(text).max(100).default([]),
});
export const waitSchema = planAddressSchema.extend({ afterRevision: z.number().int().min(0), timeoutSeconds: z.number().int().min(0).max(30).default(25) });
export const eventsSchema = stageAddressSchema.extend({ afterSeq: z.number().int().min(-1).optional(), scope: z.enum(['attempt', 'session']).optional(), limit: z.number().int().min(1).max(100).default(50) });
const receiptSchema = z.object({ requestId: z.string().uuid(), fingerprint: z.string() }).strict();
const attemptSchema = z.object({
  requestId: z.string().uuid(), instructions: z.string(), promptSeq: z.number().int(),
  currentTurn: z.number().nullable(), endReason: z.string().nullable(), endSeq: z.number().int(),
  finalText: z.string(), pendingApprovals: z.array(z.string()), pendingQuestions: z.array(z.string()),
  toolObserved: z.boolean(), backgroundObserved: z.boolean(),
  sessionId: z.string().optional(), startedAt: z.string().optional(), endedAt: z.string().optional(),
  failure: failureSchema.optional(), observedRoute: routeSchema.extend({ reasoningEffort: z.string().optional() }).optional(),
  evidenceItems: z.array(evidenceItemSchema).optional(), checkpoint: checkpointSchema.optional(),
  steps: z.number().int().optional(), toolCalls: z.number().int().optional(),
  usage: z.object({ input: z.number(), output: z.number(), cacheRead: z.number() }).optional(),
}).strict();
// 阶段的存储记录结构。计划记录与对账写库前的检查共用这一份。
export const stageRecordSchema = z.object({
  id: z.string().uuid(), title: z.string(), instructions: z.string(), acceptance: z.string(),
  access: accessSchema.optional(), writePaths: z.array(z.string()).optional(),
  sessionId: z.string().uuid(), executionState: z.enum([
    'queued', 'submitting', 'running', 'waiting_approval', 'waiting_input', 'waiting_background',
    'awaiting_review', 'failed', 'needs_attention', 'cancel_requested', 'cancelled', 'passed', 'interrupted',
  ]),
  reviewState: z.enum(['pending', 'passed', 'changes_requested']), cursor: z.number().int(),
  attempt: attemptSchema.nullable(), note: z.string(), receipts: z.array(receiptSchema),
  reviews: z.array(z.object({
    verdict: z.enum(['pass', 'revise']), evidence: z.string(), reviewedAt: z.string(),
    evidenceItems: z.array(evidenceItemSchema).optional(), changeReview: z.array(changeReviewSchema).optional(),
  }).strict()),
  attemptHistory: z.array(attemptSchema).optional(), checkpoint: checkpointSchema.optional(),
  // 仅兼容读取旧记录；新版本不再生成或重算工作区快照。
  baseline: snapshotSchema.optional(), changes: z.array(changeSchema).optional(),
  settledSnapshot: snapshotSchema.optional(), snapshotAttemptId: z.string().optional(),
  continuationChangeReview: z.array(changeReviewSchema).optional(),
  workspaceCheck: workspaceCheckSchema.optional(), route: routeSchema.optional(),
}).strict();
const taskReviewRecord = planReviewSchema.omit({ planId: true, requestId: true, expectedRevision: true }).extend({ reviewedAt: z.string(), workspaceSnapshot: snapshotSchema.optional(), stageFingerprint: z.string().optional() });
export const planRecordSchema = z.object({
  id: z.string().uuid(), requestId: z.string().uuid(), fingerprint: z.string(),
  title: z.string(), cwd: z.string(), paused: z.boolean(), revision: z.number().int(),
  createdAt: z.string(), updatedAt: z.string(), stages: z.array(stageRecordSchema),
  codexThreadId: z.string().uuid().optional(),
  sourceGroup: z.string().optional(), execution: executionSchema.optional(), workspaceCheck: workspaceCheckSchema.optional(),
  contract: contractSchema.optional(), relatedPlanId: z.string().uuid().optional(),
  retiredStages: z.array(stageRecordSchema).optional(), receipts: z.array(receiptSchema).optional(),
  taskReviews: z.array(taskReviewRecord).optional(),
  replans: z.array(z.object({ reason: z.string(), recordedAt: z.string(), retiredStageIds: z.array(z.string()) }).strict()).optional(),
}).strict();

export function classifyFailure(code = '', message = '') {
  let category = 'execution'; let nextAction = 'inspect-effects-and-repair';
  if (/PERMISSION|SANDBOX|WORKSPACE_UNAVAILABLE|CLEANUP|EACCES|EPERM/.test(code + message)) { category = 'permission'; nextAction = 'repair-environment'; }
  else if (/REASONING|MODEL|ROUTE|UNSUPPORTED/.test(code + message)) { category = 'configuration'; nextAction = 'check-session-route'; }
  else if (/max-tokens|OUTPUT_LIMIT/.test(code)) { category = 'output-limit'; nextAction = 'inspect-artifacts-and-continue'; }
  else if (/STEP_LIMIT/.test(code + message)) { category = 'explicit-limit'; nextAction = 'inspect-checkpoint'; }
  else if (/BASELINE|WORKSPACE_CHANGE|EVIDENCE_STALE/.test(code + message)) { category = 'workspace-changed'; nextAction = 'review-workspace-changes'; }
  else if (/aborted|cancelled|interrupted/.test(code)) { category = 'interrupted'; nextAction = 'inspect-effects-before-resuming'; }
  else if (/uncertain|acknowledgement|gap/i.test(code + message)) { category = 'uncertain'; nextAction = 'reconcile-without-replay'; }
  return { category, code: code || 'EXECUTION_ERROR', message: message.slice(0, 4000), nextAction };
}

// 新阶段的初始记录：排队、未审、还没有尝试。sessionId 在绑定模式下是该 Codex 线程绑定的会话。
export function newStage(input, sessionId) {
  return { id: randomUUID(), ...input, sessionId, executionState: 'queued', reviewState: 'pending',
    cursor: -1, attempt: null, note: '', receipts: [], reviews: [], attemptHistory: [] };
}

export function newAttempt(requestId, instructions, sessionId) {
  return {
    requestId, instructions, promptSeq: -1, currentTurn: null, endReason: null, endSeq: -1,
    finalText: '', pendingApprovals: [], pendingQuestions: [], toolObserved: false, backgroundObserved: false,
    ...(sessionId ? { sessionId } : {}), startedAt: new Date().toISOString(), steps: 0, toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0 },
  };
}
