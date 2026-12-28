import test from 'node:test';
import assert from 'node:assert/strict';
import { testQueue } from './fixtures.mjs';
import { planStatus, dispatchHold, currentStage, finalReviewStamp } from '../src/plan-status.mjs';

// 终审是否仍然有效靠工作指纹判断。指纹写进了历史终审记录，算法或对象键序一变，
// 已完成的计划就会退回“待终审”。这里用固定值钉住三代记录格式。
const stageIds = ['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333'];
const attemptIds = ['22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-444444444444'];
const goldenFingerprints = {
  current: 'work-v2:19f2660f3ae365254d9f91e1d64f5bc2340d4d3f0c7629e5f086b18353dc0b1f',
  legacyWork: 'work:5b5a9fe32eec90a04f11825ef07d3995700e2d211bd8f70fa1a8c880ea6da629',
  legacyStages: 'c8bd9e8b3a2814dfc4825f570f378a5ae21b16d3df4aee986001b57985862c53',
};

function finishedAttempt(requestId, endSeq) {
  return { requestId, instructions: '只读核对', promptSeq: endSeq - 3, currentTurn: 1, endReason: 'completed', endSeq,
    finalText: '完成', pendingApprovals: [], pendingQuestions: [], toolObserved: false, backgroundObserved: false,
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z', steps: 1, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0 } };
}

function reviewedPlan(stageFingerprint) {
  const review = (index) => ({ verdict: 'pass', evidence: '核对第 ' + index + ' 次', reviewedAt: '2026-01-01T00:02:00.000Z' });
  const stage = (index, endSeq, reviews) => ({ id: stageIds[index], title: 'S' + index, instructions: '只读核对', acceptance: '核对', access: 'read-only',
    sessionId: '55555555-5555-4555-8555-555555555555', executionState: 'passed', reviewState: 'passed', cursor: endSeq,
    attempt: finishedAttempt(attemptIds[index], endSeq), note: '', receipts: [], reviews, attemptHistory: [] });
  return {
    id: crypto.randomUUID(), requestId: crypto.randomUUID(), fingerprint: 'f', title: '指纹', cwd: '/fixed', paused: false, revision: 3,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:03:00.000Z',
    contract: { objective: '核对', criteria: [{ id: 'c', description: '完成' }], permissionCeiling: 'read-only', writePaths: [] },
    receipts: [], retiredStages: [],
    stages: [stage(0, 5, [review(1)]), stage(1, 11, [review(1), review(2)])],
    taskReviews: [{ verdict: 'pass', evidence: '终审', criteria: [{ criterionId: 'c', verdict: 'pass', evidenceIds: ['p'], explanation: '核对' }],
      evidenceItems: [{ id: 'p', kind: 'observation', summary: '核对', verifiedBy: 'codex', artifacts: [], sources: [], expectedExitCode: 0, assertions: [{ expected: 'a', observed: 'a' }] }],
      backgroundDisposition: '无', limitations: [], reviewedAt: '2026-01-01T00:03:00.000Z', ...(stageFingerprint ? { stageFingerprint } : {}) }],
  };
}

// 阶段 ID 是固定值，每条记录用一份独立的内存库。
async function inspectRecorded(plan) {
  const { queue, store } = testQueue('/fixed');
  try { store.commit(plan); return await queue.inspect(plan.id); }
  finally { await queue.close(); }
}

test('三代终审指纹的固定值仍判为当前有效；指纹不符时失效', async () => {
  for (const fingerprint of Object.values(goldenFingerprints)) {
    const inspected = await inspectRecorded(reviewedPlan(fingerprint));
    assert.equal(inspected.finalReview.current, true, fingerprint);
    assert.equal(inspected.completion, 'completed', fingerprint);
  }
  assert.equal((await inspectRecorded(reviewedPlan(undefined))).completion, 'completed', '最早的记录没有指纹，按尝试开始时间判断');
  const stale = await inspectRecorded(reviewedPlan('work-v2:' + '0'.repeat(64)));
  assert.equal(stale.finalReview.current, false);
  assert.equal(stale.completion, 'ready_for_final_review');
});

const stageOf = (executionState, overrides = {}) => ({ id: crypto.randomUUID(), sessionId: 's', executionState,
  reviewState: executionState === 'passed' ? 'passed' : 'pending', reviews: [], attempt: executionState === 'queued' ? null : { requestId: 'r' }, note: '', ...overrides });
const planOf = (stages, overrides = {}) => ({ id: crypto.randomUUID(), paused: false, stages, ...overrides });
const unexpectedRead = () => assert.fail('当前阶段不在排队时不读取其他计划');

test('计划判定只在当前阶段排队时读取其他未结束计划', () => {
  assert.deepEqual(pick(planStatus(planOf([stageOf('running')]), unexpectedRead)), ['in_progress', 'wait', null]);
  assert.deepEqual(pick(planStatus(planOf([stageOf('awaiting_review')]), unexpectedRead)), ['in_progress', 'review-stage', null]);
  assert.deepEqual(pick(planStatus(planOf([stageOf('passed')]), unexpectedRead)), ['legacy_completed', 'deliver', null]);
  assert.deepEqual(pick(planStatus(planOf([stageOf('passed'), stageOf('cancelled')]), unexpectedRead)), ['cancelled', 'none', null]);
  const failed = stageOf('failed', { attempt: { requestId: 'r', failure: { nextAction: 'repair-environment' } } });
  const blocked = planStatus(planOf([failed], { contract: {} }), unexpectedRead);
  assert.deepEqual(pick(blocked), ['needs_attention', 'repair-environment', null], '失败分类给出的建议优先');
  assert.equal(blocked.currentBlocker.stageId, failed.id);
});

test('排队阶段的派发等待原因：暂停、会话被其他计划占用、终审要求修改', () => {
  let reads = 0;
  const others = [];
  const unfinished = () => { reads++; return others; };
  assert.deepEqual(planStatus(planOf([stageOf('queued')], { paused: true }), unfinished).dispatchHold, { reason: 'paused' });
  assert.equal(planStatus(planOf([stageOf('queued')], { paused: true }), unfinished).nextAction, 'resume-when-ready');
  const waiting = planOf([stageOf('queued')]);
  assert.equal(planStatus(waiting, unfinished).dispatchHold, null);
  others.push(planOf([stageOf('awaiting_review')]));
  assert.deepEqual(dispatchHold(waiting, unfinished), { reason: 'session-busy', planId: others[0].id });
  assert.equal(reads, 2, '暂停时不读取其他计划');
  const revised = planOf([stageOf('passed', { reviews: [{}] }), stageOf('queued')], { contract: {} });
  revised.taskReviews = [{ verdict: 'revise', criteria: [], stageFingerprint: finalReviewStamp(revised) }];
  assert.deepEqual(dispatchHold(revised, unfinished), { reason: 'task-review-revise' }, '终审要求修改且仍有效时不派发后续阶段');
  assert.equal(planStatus(revised, unfinished).nextAction, 'address-review-findings');
  assert.equal(currentStage(planOf([stageOf('passed'), stageOf('queued', { id: 'next' })])).id, 'next');
});

function pick({ completion, nextAction, dispatchHold }) { return [completion, nextAction, dispatchHold]; }
