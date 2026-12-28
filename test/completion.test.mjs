import test from 'node:test';
import { restrictTestDirectory } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';
import { submitSchema, reviewSchema, planReviewSchema, followupSchema, replanSchema } from '../src/records.mjs';
import { artifactDigest } from './fixtures.mjs';

async function fixture(t, sessionBindings) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-completion-')));
  const setup = testQueue(cwd, { sessionBindings });
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true }); });
  return { cwd, ...setup };
}

function contractRequest(cwd, access = 'workspace-write') {
  return submitSchema.parse({ ...planRequest(cwd, 1),
    contract: { objective: '核实答案并交付证据', criteria: [{ id: 'answer', description: '答案应为42' }], permissionCeiling: access, writePaths: access === 'read-only' ? [] : ['answer.txt'] },
    stages: [{ title: '完成答案', instructions: '核实答案42', acceptance: '用独立证据核实', access, writePaths: access === 'read-only' ? [] : ['answer.txt'] }],
  });
}

async function proof(cwd) {
  assert.equal(await readFile(join(cwd, 'answer.txt'), 'utf8'), '42');
  return { id: 'answer-proof', kind: 'observation', summary: '独立读取文件，答案为42', verifiedBy: 'codex',
    artifacts: [{ path: 'answer.txt', sha256: await artifactDigest(cwd, 'answer.txt') }], sources: [], assertions: [{ expected: '42', observed: '42' }] };
}

async function stagePass(queue, plan, proofs, extra = {}) {
  return queue.review(reviewSchema.parse({ ...reviewRequest(queue.get(plan.id)), evidenceItems: proofs, ...extra }));
}

function taskReview(plan, proofs, extra = {}) {
  return planReviewSchema.parse({ planId: plan.id, requestId: randomUUID(), expectedRevision: plan.revision, verdict: 'pass',
    evidence: '逐项检查原始目标', criteria: [{ criterionId: 'answer', verdict: 'pass', evidenceIds: proofs.map(item => item.id), explanation: '已读取并核实答案42' }],
    evidenceItems: proofs, backgroundDisposition: '没有需要保留的后台工作', limitations: [], ...extra });
}

test('阶段通过后仍需Codex最终验收；状态查询不重新读取文件', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd));
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const proofs = [await proof(cwd)]; await stagePass(queue, plan, proofs);
  assert.equal((await queue.inspect(plan.id)).completion, 'ready_for_final_review');
  const reviewed = await queue.reviewPlan(taskReview(queue.get(plan.id), proofs));
  assert.equal(reviewed.completion, 'completed');
  await writeFile(join(cwd, 'answer.txt'), 'changed');
  const stale = await queue.inspect(plan.id);
  assert.equal(stale.completion, 'completed'); assert.equal(stale.affectedCriteria, null);
  assert.equal(stale.fileAudit.evidenceFreshness, 'not-rechecked');
  assert.equal(stale.taskReviews[0].verdict, 'pass', '历史验收保持原样，不改写历史');
});

test('最终验收记录拒绝缺项、未验证、自述、重复证据和仅退出码证据', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd));
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const proofs = [await proof(cwd)]; await stagePass(queue, plan, proofs);
  const current = queue.get(plan.id);
  await assert.rejects(queue.reviewPlan(taskReview(current, proofs, { criteria: [{ criterionId: 'other', verdict: 'pass', evidenceIds: ['answer-proof'], explanation: '错误条件' }] })), /CRITERIA_MISMATCH/);
  await assert.rejects(queue.reviewPlan(taskReview(current, proofs, { criteria: [{ criterionId: 'answer', verdict: 'unverified', evidenceIds: [], explanation: '未验证' }] })), /CRITERION_UNVERIFIED/);
  const self = [{ id: 'self', kind: 'self-report', summary: '模型声称完成', verifiedBy: 'harness', artifacts: [], sources: [], assertions: [] }];
  await assert.rejects(queue.reviewPlan(taskReview(current, self)), /INDEPENDENT_EVIDENCE_REQUIRED/);
  assert.throws(() => taskReview(current, [{ id: 'syntax', kind: 'test', summary: '退出码0', verifiedBy: 'codex', command: 'node --check', exitCode: 0 }]), /实际行为断言/);
  await writeFile(join(cwd, 'answer.txt'), 'changed');
  await assert.rejects(queue.reviewPlan(taskReview(current, [...proofs, ...proofs])), /EVIDENCE_DUPLICATE/);
});

test('只读任务不需要可写目录且保留源文件', async t => {
  const { cwd, queue, executor } = await fixture(t);
  await writeFile(join(cwd, 'answer.txt'), '42');
  const restore = await restrictTestDirectory(cwd, 'read-only');
  try {
    const before = await readdir(cwd);
    executor.preflight = async () => ({ checkedAt: new Date().toISOString(), mode: 'read-only' });
    const plan = await queue.submit(contractRequest(cwd, 'read-only'));
    executor.finish(plan.stages[0].sessionId); await refresh(queue);
    const proofs = [await proof(cwd)]; await stagePass(queue, plan, proofs);
    assert.equal((await queue.reviewPlan(taskReview(queue.get(plan.id), proofs))).completion, 'completed');
    assert.equal(queue.get(plan.id).stages[0].access, 'read-only'); assert.deepEqual(await readdir(cwd), before); assert.equal(await readFile(join(cwd, 'answer.txt'), 'utf8'), '42');
  } finally { await restore(); }
});

test('范围外变化由Codex核查并记录，桥接不自动覆盖或回滚用户内容', async t => {
  const { cwd, queue, executor } = await fixture(t);
  await writeFile(join(cwd, 'user-note.txt'), 'original');
  const plan = await queue.submit(contractRequest(cwd));
  await writeFile(join(cwd, 'answer.txt'), '42'); await writeFile(join(cwd, 'user-note.txt'), 'user edited');
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const proofs = [await proof(cwd)];
  assert.equal(await readFile(join(cwd, 'user-note.txt'), 'utf8'), 'user edited');
  await stagePass(queue, plan, proofs, { changeReview: [{ path: 'user-note.txt', sha256: await artifactDigest(cwd, 'user-note.txt'), origin: 'user', explanation: '用户在阶段执行时自行补充笔记，保持不变' }] });
});

test('Codex可以记录执行结束后的用户修改，桥接不代替其核查', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd));
  await writeFile(join(cwd, 'answer.txt'), '41'); executor.finish(plan.stages[0].sessionId); await refresh(queue);
  await writeFile(join(cwd, 'answer.txt'), '42');
  const proofs = [await proof(cwd)];
  await stagePass(queue, plan, proofs, { changeReview: [{ path: 'answer.txt', sha256: proofs[0].artifacts[0].sha256, origin: 'user', explanation: '用户在执行结束后自行修正；Codex核实当前结果' }] });
});

test('最终验收后的复核由Codex主动提交，保留历史决定', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd));
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const proofs = [await proof(cwd)]; await stagePass(queue, plan, proofs);
  await queue.reviewPlan(taskReview(queue.get(plan.id), proofs));
  await writeFile(join(cwd, 'user-note.txt'), 'added later');
  const changed = await queue.inspect(plan.id);
  assert.equal(changed.completion, 'completed'); assert.equal(changed.workspaceChanges, null);
  const revise = await queue.reviewPlan(taskReview(queue.get(plan.id), proofs, { verdict: 'revise', evidence: 'Codex发现修改，需重新核查' }));
  assert.equal(revise.completion, 'needs_attention');
  assert.equal(revise.nextAction, 'address-review-findings');
  const accepted = await queue.reviewPlan(taskReview(queue.get(plan.id), proofs, { changeReview: [{ path: 'user-note.txt', sha256: await artifactDigest(cwd, 'user-note.txt'), mode: 0o644, origin: 'user', explanation: '用户补充笔记，与答案无关；保留原文件' }] }));
  assert.equal(accepted.completion, 'completed'); assert.equal(accepted.taskReviews.length, 3);
});

test('输出截断后的检查点恢复仍在原会话恢复并保留历史', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd)); const stage = plan.stages[0];
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'interrupted');
  assert.deepEqual((await queue.inspect(plan.id)).latestCheckpoint.artifacts, []);
  assert.equal((await queue.inspect(plan.id)).latestCheckpoint.evidenceItems.length, 0, '自动检查点不能伪造独立验收');
  const proofs = [await proof(cwd)];
  const checkpoint = { summary: '文件已完成，剩余验证', confirmedFacts: ['目标答案42'], completedWork: ['answer.txt已写入'], ruledOut: [], remainingWork: ['独立检查内容'], artifacts: proofs[0].artifacts, evidenceItems: proofs, backgroundDisposition: '已确认无后台作业' };
  const request = followupSchema.parse({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), expectedRevision: queue.get(plan.id).revision,
    instructions: '只核实已有答案，不重做写入', recovery: { kind: 'from-checkpoint', checkpoint } });
  const resumed = await queue.followup(request);
  assert.equal(resumed.stages[0].sessionId, stage.sessionId);
  assert.equal(resumed.stages[0].attemptHistory[0].endReason, 'max-tokens');
  assert.equal(resumed.stages[0].attemptHistory[0].sessionId, stage.sessionId);
  assert.equal(queue.bindingForSession(stage.sessionId).active, true);
  assert.match(executor.submissions.at(-1).instructions, /恢复检查点/);
  await queue.followup(request); assert.equal(executor.submissions.length, 2, '同一恢复请求不重复执行');
});

test('恢复前等待旧作业结束，检查点文件由Codex负责复核', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd)); const stage = plan.stages[0];
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  const proofs = [await proof(cwd)];
  const checkpoint = { summary: '已有答案', confirmedFacts: [], completedWork: [], ruledOut: [], remainingWork: ['验证'], artifacts: proofs[0].artifacts, evidenceItems: proofs, backgroundDisposition: '无后台工作' };
  executor.sessions.get(stage.sessionId).backgroundBusy = true;
  const request = { planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '继续', recovery: { kind: 'from-checkpoint', checkpoint } };
  await assert.rejects(queue.followup(request), /OWNED_WORK_ACTIVE/);
  executor.sessions.get(stage.sessionId).backgroundBusy = false;
  await writeFile(join(cwd, 'answer.txt'), 'other');
  const resumed = await queue.followup({ ...request, requestId: randomUUID() });
  assert.equal(resumed.stages[0].sessionId, stage.sessionId);
  assert.equal((await queue.inspect(plan.id)).fileAudit.evidenceFreshness, 'not-rechecked');
});

test('重排后的退役阶段只允许核对已有续跑和返工回执，优先返回现行检查点', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const request = contractRequest(cwd);
  const plan = await queue.submit(request);
  const stage = plan.stages[0];
  executor.finish(stage.sessionId); await refresh(queue);
  const revise = reviewRequest(queue.get(plan.id), 'revise');
  await queue.review(revise);
  executor.finish(stage.sessionId); await refresh(queue);
  const resume = { planId: plan.id, stageId: stage.id, instructions: '复查', requestId: randomUUID() };
  await queue.followup(resume);
  executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  const revised = await queue.replan({ planId: plan.id, requestId: randomUUID(), expectedRevision: queue.get(plan.id).revision,
    reason: '替换未完成阶段', stages: request.stages });
  executor.finish(revised.stages[0].sessionId, 'interrupted'); await refresh(queue);
  const current = queue.get(plan.id);
  const count = executor.submissions.length;
  assert.deepEqual(await queue.followup(resume), current);
  assert.deepEqual(await queue.review(revise), current);
  await assert.rejects(queue.followup({ ...resume, instructions: '不相同' }), /different instructions/);
  await assert.rejects(queue.review({ ...revise, evidence: '另一份记录' }), /conflict/);
  await assert.rejects(queue.followup({ ...resume, requestId: randomUUID() }), /Unknown stage/);
  await assert.rejects(queue.review({ ...revise, requestId: randomUUID() }), /Unknown stage/);
  assert.equal(executor.submissions.length, count);
  const recorded = await queue.inspect(plan.id);
  assert.match(recorded.retiredStages[0].checkpoint.summary, /max-tokens/);
  assert.match(recorded.latestCheckpoint.summary, /interrupted/);
});

test('重排仅替换未完成阶段，保留目标、已通过阶段及尝试历史', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const request = contractRequest(cwd); request.stages.push({ ...request.stages[0], title: '后续验证' });
  const plan = await queue.submit(request);
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(plan.stages[0].sessionId); await refresh(queue);
  await queue.pause(plan.id); await stagePass(queue, plan, [await proof(cwd)]);
  const current = queue.get(plan.id);
  const revised = await queue.replan(replanSchema.parse({ planId: plan.id, requestId: randomUUID(), expectedRevision: current.revision, reason: '把后续验证改为只读核查', stages: [{ title: '只读核查', instructions: '核查42', acceptance: '引用已有文件', access: 'read-only' }] }));
  assert.deepEqual(revised.contract, request.contract); assert.equal(revised.stages[0].id, plan.stages[0].id);
  assert.equal(revised.stages[0].reviewState, 'passed'); assert.equal(revised.retiredStages[0].id, plan.stages[1].id);
  await assert.rejects(queue.replan({ planId: plan.id, requestId: randomUUID(), expectedRevision: revised.revision, reason: '越界', stages: [{ title: '越界', instructions: '写其他文件', acceptance: '不允许', access: 'workspace-write', writePaths: ['.'] }] }), /写入范围/);
});

test('旧计划继续兼容读取和阶段验收，不伪造任务级证据', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.finish(plan.stages[0].sessionId); await refresh(queue); await queue.review(reviewRequest(queue.get(plan.id)));
  const snapshot = await queue.inspect(plan.id);
  assert.equal(snapshot.verification, 'legacy'); assert.equal(snapshot.completion, 'legacy_completed'); assert.equal(snapshot.taskReviews, undefined);
  await assert.rejects(queue.reviewPlan(taskReview(queue.get(plan.id), [])), /CONTRACT_REQUIRED/);
});

test('模型参数在请求持久化前失败时保留真实原因', async t => {
  const { cwd, queue, executor } = await fixture(t);
  executor.submit = async (id) => {
    const session = executor.sessions.get(id); session.running = false;
    executor.event(id, 'turn/start', { turn: 1 });
    executor.event(id, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNSUPPORTED_REASONING_EFFORT', message: '模型配置不支持该档位' } } });
  };
  const plan = await queue.submit(contractRequest(cwd)); await refresh(queue);
  const stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'failed'); assert.equal(stage.attempt.failure.category, 'configuration');
  assert.equal(stage.note, '模型配置不支持该档位');
});


test('默认续跑、检查点恢复和普通返工始终沿用原会话', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd)); const stage = plan.stages[0];
  executor.finish(stage.sessionId, 'error'); await refresh(queue);
  const checkpoint = { summary: '环境故障已修复', confirmedFacts: [], completedWork: [], ruledOut: [], remainingWork: ['继续原任务'], artifacts: [], evidenceItems: [], backgroundDisposition: '已停止' };
  for (const recovery of [undefined, { kind: 'from-checkpoint', checkpoint }]) {
    const continued = await queue.followup(followupSchema.parse({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '环境修复后继续', ...(recovery ? { recovery } : {}) }));
    assert.equal(continued.stages[0].sessionId, stage.sessionId);
    executor.finish(stage.sessionId); await refresh(queue);
  }
  const revised = await queue.review(reviewSchema.parse({ ...reviewRequest(queue.get(plan.id), 'revise'), evidence: '普通修正：答案应为42' }));
  assert.equal(revised.stages[0].sessionId, stage.sessionId);
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(stage.sessionId); await refresh(queue);
  const proofs = [await proof(cwd)]; await stagePass(queue, plan, proofs);
  assert.equal((await queue.reviewPlan(taskReview(queue.get(plan.id), proofs))).completion, 'completed');
  assert.equal(executor.sessions.size, 1);
  assert.equal(new Set((await queue.inspect(plan.id)).attempts.map(attempt => attempt.sessionId)).size, 1);
  assert.throws(() => followupSchema.parse({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '环境修复', recovery: { kind: 'new-session', reason: 'environment-repaired', checkpoint } }));
});


test('以Codex会话ID一对一复用，跨阶段和新计划不创建Harness会话', async t => {
  const bindings = staticBindings();
  const { cwd, queue, executor } = await fixture(t, bindings);
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  await executor.create(sessionId);
  bindings.ready.push({ codexThreadId, sessionId, cwd });
  executor.create = () => assert.fail('不能创建任何新的Harness会话');
  const request = contractRequest(cwd); request.codexThreadId = codexThreadId;
  request.stages.push({ ...request.stages[0], title: '第二阶段' });
  const plan = await queue.submit(request);
  assert.equal(plan.stages[0].sessionId, sessionId); assert.equal(plan.stages[1].sessionId, sessionId);
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(sessionId); await refresh(queue);
  await stagePass(queue, plan, [await proof(cwd)]);
  executor.finish(sessionId); await refresh(queue);
  const current = queue.get(plan.id); const second = current.stages[1];
  await queue.review(reviewSchema.parse({ ...reviewRequest(current), stageId: second.id, evidenceItems: [await proof(cwd)] }));
  const complete = await queue.reviewPlan(taskReview(queue.get(plan.id), [await proof(cwd)]));
  assert.equal(complete.completion, 'completed');
  const next = await queue.submit({ ...contractRequest(cwd), codexThreadId });
  assert.equal(next.stages[0].sessionId, sessionId);
  assert.equal(queue.bindingForSession(sessionId).plan.id, next.id);
  assert.equal(executor.sessions.size, 1);
  await assert.rejects(queue.submit({ ...contractRequest(cwd), codexThreadId: randomUUID() }), /SESSION_BINDING_REQUIRED/);
  assert.throws(() => followupSchema.parse({ planId: next.id, stageId: next.stages[0].id, requestId: randomUUID(), instructions: '上下文失效', recovery: {kind:'new-session', reason:'context-invalid', checkpoint:{}} }));
});

test('交接仅列出独立核查且符合预期的成果，完整评审保留全部证据', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const request = contractRequest(cwd);
  request.stages.push({ ...request.stages[0], title: '第二阶段' });
  const plan = await queue.submit(request);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const observation = { id: 'seen', kind: 'observation', summary: '已观察到异常', verifiedBy: 'codex',
    assertions: [{ expected: '退出码 1', observed: '退出码 1' }] };
  const unexpected = { ...observation, kind: 'test', id: 'unexpected', command: 'node test.mjs', exitCode: 1, summary: '未达到预期' };
  await stagePass(queue, plan, [observation, { ...observation, kind: 'self-report', id: 'self', summary: '仅有自述' },
    unexpected, { ...unexpected, id: 'expected', expectedExitCode: 1, summary: '预期失败的复现' }]);
  const prompt = executor.submissions.at(-1).instructions;
  assert.match(prompt, /已观察到异常/);
  assert.match(prompt, /预期失败的复现/);
  assert.doesNotMatch(prompt, /仅有自述|未达到预期/);
  assert.equal(queue.get(plan.id).stages[0].reviews[0].evidenceItems.length, 4);
});

// 派发提示词的全文快照：提示词拼装从队列搬到记录模块时，内容与顺序不能变。
test('提示词全文：契约、前序阶段已核查成果、恢复检查点', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const request = contractRequest(cwd); request.stages.push({ ...request.stages[0], title: '第二阶段', instructions: '在第一阶段基础上继续' });
  const plan = await queue.submit(request);
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  const proof = { id: 'p1', kind: 'observation', summary: '第一阶段成果已核查', verifiedBy: 'codex',
    artifacts: [{ path: 'answer.txt', sha256: 'a'.repeat(64) }], sources: ['answer.txt'], assertions: [{ expected: '42', observed: '42' }] };
  await stagePass(queue, plan, [proof]);
  const second = queue.get(plan.id).stages[1];
  executor.finish(second.sessionId, 'max-tokens'); await refresh(queue);
  const checkpoint = { summary: '输出截断', confirmedFacts: ['已写入一半'], completedWork: ['前半部分'], ruledOut: [], remainingWork: ['后半部分'],
    artifacts: [], evidenceItems: [], backgroundDisposition: '无后台工作' };
  await queue.followup(followupSchema.parse({ planId: plan.id, stageId: second.id, requestId: randomUUID(), instructions: '继续后半部分',
    recovery: { kind: 'from-checkpoint', checkpoint } }));
  assert.equal(executor.submissions.at(-1).instructions, PROMPT_SNAPSHOT);
});
const PROMPT_SNAPSHOT = "完成本阶段约定的成果，保持原始目标和已授权范围。工具、文件沙箱与审批遵循 DSH 会话设置。\n\n文件变更和业务验收由 Codex 按任务范围核查；桥接不做全目录扫描，也不自动验证文件证据。\n\nStage: 第二阶段\n\nAccess: workspace-write\n\nPlanned writes: answer.txt\n\nTask:\n继续后半部分\n\n原始任务目标：核实答案并交付证据\n\n必需完成条件：\nanswer: 答案应为42\n\n恢复检查点（桥接仅记录执行状态；文件事实须由Codex核对）：\n{\"summary\":\"输出截断\",\"confirmedFacts\":[\"已写入一半\"],\"completedWork\":[\"前半部分\"],\"ruledOut\":[],\"remainingWork\":[\"后半部分\"],\"artifacts\":[],\"evidenceItems\":[],\"backgroundDisposition\":\"无后台工作\"}\n\n前序阶段已独立核查的成果（若文件已变化，应重新核对相关事实）：\n[{\"summary\":\"第一阶段成果已核查\",\"artifacts\":[{\"path\":\"answer.txt\",\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}],\"sources\":[\"answer.txt\"]}]\n\nAcceptance criteria:\n用独立证据核实\n\n验证方法和次数应覆盖实际风险；调查结论、复现测试、补丁均可作为阶段成果。遵守任务授权范围。验收标准尚未全部满足、又没有自己解决不了的阻碍时，继续工作，不要以进展汇报结束本轮。遇到阻碍时说明原因、已完成工作、证据和建议下一步，不把未验证内容报告为完成。最终由 Codex 独立验收。\n\n命令验证应保留被测命令本身的退出码；管道末尾的 head、tail 或后续命令成功，不能证明前面的测试成功。报告实际行为断言及失败输出，不以工具调用成功替代任务验证。";

// 会话丢失时，只要该会话上有过尝试（含已通过阶段），重排与终审都必须拒绝，不能当作“已停止”放行。
test('绑定会话丢失且有已通过阶段：重排与终审都报 SESSION_MISSING', async t => {
  const bindings = staticBindings();
  const { cwd, queue, executor } = await fixture(t, bindings);
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  await executor.create(sessionId);
  bindings.ready.push({ codexThreadId, sessionId, cwd });
  const request = contractRequest(cwd); request.codexThreadId = codexThreadId;
  request.stages.push({ ...request.stages[0], title: '第二阶段' });
  const plan = await queue.submit(request);
  await writeFile(join(cwd, 'answer.txt'), '42'); executor.finish(sessionId); await refresh(queue);
  await stagePass(queue, plan, [await proof(cwd)]);
  executor.finish(sessionId); await refresh(queue);
  assert.equal(queue.get(plan.id).stages[1].executionState, 'awaiting_review');
  executor.sessions.delete(sessionId);
  const current = queue.get(plan.id);
  await assert.rejects(queue.replan(replanSchema.parse({ planId: plan.id, requestId: randomUUID(), expectedRevision: current.revision, reason: '改为核查',
    stages: [{ title: '核查', instructions: '核查', acceptance: '核查', access: 'read-only' }] })), /SESSION_MISSING/);
  await assert.rejects(queue.reviewPlan(taskReview(current, [await proof(cwd)], { verdict: 'revise' })), /SESSION_MISSING/);
});

// 检查点是一次尝试结束时的交接记录，只交给紧接着的下一次尝试；之后有尝试正常完成，它就作废。
test('尝试边界：续跑沿用中断检查点，正常完成后的续跑与返工不再带旧检查点，也不把它写到后一次尝试上', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(contractRequest(cwd)); const stage = plan.stages[0];
  executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  const first = queue.get(plan.id).stages[0].attempt.requestId;
  await queue.followup({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '继续写完' });
  assert.match(executor.submissions.at(-1).instructions, /恢复检查点/, '中断后的续跑带上中断检查点');
  const second = queue.get(plan.id).stages[0].attempt.requestId;
  executor.finish(stage.sessionId); await refresh(queue);
  await queue.followup({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '再补一处' });
  assert.doesNotMatch(executor.submissions.at(-1).instructions, /恢复检查点/, '上一次已正常完成，旧检查点作废');
  const history = queue.get(plan.id).stages[0].attemptHistory;
  assert.ok(history.find(attempt => attempt.requestId === first).checkpoint, '中断的那次尝试保留自己的检查点');
  assert.equal(history.find(attempt => attempt.requestId === second).checkpoint, undefined, '后一次尝试不被写上更早的检查点');
  assert.deepEqual((await queue.inspect(plan.id)).latestCheckpoint, history.find(attempt => attempt.requestId === first).checkpoint, '最近记录的检查点仍可查，只是不再交给新尝试');
  executor.finish(stage.sessionId); await refresh(queue);
  await queue.review(reviewSchema.parse({ ...reviewRequest(queue.get(plan.id), 'revise'), evidence: '答案仍需核对' }));
  assert.doesNotMatch(executor.submissions.at(-1).instructions, /恢复检查点/, '返工同样不带旧检查点');
});
