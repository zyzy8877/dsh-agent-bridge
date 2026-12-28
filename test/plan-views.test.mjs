import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh } from './fixtures.mjs';
import { statusView, workView, planListView } from '../src/plan-views.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-bridge-views-'));
  const setup = testQueue(cwd);
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, ...setup };
}
const marker = 'CODEX-WROTE-THIS';
const request = cwd => ({ ...planRequest(cwd, 2),
  contract: { objective: marker + ' objective', criteria: [{ id: 'c1', description: marker + ' criterion' }], permissionCeiling: 'workspace-write', writePaths: ['src'] },
  stages: [0, 1].map(index => ({ title: 'Stage ' + index, instructions: marker + ' instructions', acceptance: marker + ' acceptance', access: 'workspace-write', writePaths: ['src'] })) });
const evidence = { id: 'e1', kind: 'test', summary: marker + ' evidence', verifiedBy: 'codex', command: 'npm test', exitCode: 0, expectedExitCode: 0, artifacts: [], sources: [], assertions: [{ expected: 'ok', observed: 'ok' }] };

test('状态摘要与工作视图不含 Codex 自己写的内容；工作视图只带未通过阶段的回复正文', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(request(cwd));
  executor.finish(plan.stages[0].sessionId); await refresh(queue);
  await queue.review({ requestId: randomUUID(), planId: plan.id, stageId: plan.stages[0].id, expectedRevision: queue.get(plan.id).revision,
    verdict: 'pass', evidence: marker + ' review', evidenceItems: [evidence] });
  executor.finish(plan.stages[1].sessionId); await refresh(queue);
  const full = await queue.inspect(plan.id);
  assert.ok(JSON.stringify(full).includes(marker), '完整记录保留全部内容');
  const status = statusView(full); const work = workView(full);
  for (const view of [status, work]) assert.equal(JSON.stringify(view).includes(marker), false);
  assert.deepEqual(Object.keys(status).slice(0, 6), ['id', 'title', 'cwd', 'revision', 'completion', 'nextAction']);
  assert.equal(Object.keys(work).at(-1), 'stages', '阶段明细与回复正文在最后');
  assert.equal(work.stages[0].attempt.finalText, undefined, '已通过阶段不带回复正文');
  assert.equal(work.stages[1].attempt.finalText, 'Finished stage');
  assert.equal(status.stages[1].attempt.finalText, undefined, '状态摘要不带回复正文');
  assert.ok(Buffer.byteLength(JSON.stringify(status)) < 2048);
});

test('等待只在状态变化时提前结束；进度更新等满超时并返回 stateChanged=false', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  const seen = queue.get(plan.id).revision;
  const progress = queue.wait({ planId: plan.id, afterRevision: seen, timeoutSeconds: 1 });
  executor.event(sessionId, 'step/start', { turn: 1 });
  executor.event(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: 'working' }] } });
  await refresh(queue);
  assert.ok(queue.get(plan.id).revision > seen, '进度已落盘');
  const started = Date.now();
  assert.equal(await progress, false);
  assert.ok(Date.now() - started >= 500, '进度更新不结束等待');
  const latest = queue.get(plan.id).revision;
  const finishing = queue.wait({ planId: plan.id, afterRevision: latest, timeoutSeconds: 5 });
  executor.finish(sessionId); await refresh(queue);
  assert.equal(await finishing, true);
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review');
});

test('重启后的首次等待以当时的 revision 为起点，至多多返回一次', async t => {
  const { cwd, queue, executor, store } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  executor.event(plan.stages[0].sessionId, 'step/start', { turn: 1 }); await refresh(queue);
  const restarted = testQueue(cwd, { store, executor }).queue;
  t.after(() => restarted.close());
  const old = plan.revision;
  // 重启后不知道上次状态变化在哪个 revision，以当时的 revision 为起点：这一次会多返回。
  assert.equal(await restarted.wait({ planId: plan.id, afterRevision: old, timeoutSeconds: 0 }), true);
  const current = restarted.get(plan.id).revision;
  executor.event(plan.stages[0].sessionId, 'step/start', { turn: 1 }); await refresh(restarted);
  assert.equal(await restarted.wait({ planId: plan.id, afterRevision: current, timeoutSeconds: 1 }), false, '之后的进度更新不再提前返回');
});

// 直接写入状态库的已结束计划；标题与时间等宽，便于比较返回大小。
function settledRecord(cwd, index, overrides = {}) {
  const stamp = '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z';
  return { id: randomUUID(), requestId: randomUUID(), fingerprint: 'f', title: '已结束计划 ' + String(index).padStart(2, '0'), cwd, paused: false, revision: 1,
    createdAt: stamp, updatedAt: stamp, ...overrides,
    stages: [{ id: randomUUID(), title: '阶段', instructions: marker + ' instructions', acceptance: '核对', sessionId: randomUUID(),
      executionState: 'passed', reviewState: 'passed', cursor: -1, attempt: null, note: '', receipts: [], reviews: [], attemptHistory: [] }] };
}
const byteSize = value => Buffer.byteLength(JSON.stringify(value));

test('计划清单：未结束项与 plan_wait 同形并带线程，已结束项只占一行，都不含 Codex 自己写的内容', async t => {
  const { cwd, queue, store } = await fixture(t);
  const thread = randomUUID();
  const plan = await queue.submit(request(cwd));
  store.commit(settledRecord(cwd, 1, { codexThreadId: thread }));
  const listed = planListView(await queue.list({ finishedLimit: 5 }));
  assert.deepEqual(Object.keys(listed), ['finishedOmitted', 'unfinished', 'finished'], '省略数量在最前，截断时不丢');
  assert.equal(listed.finishedOmitted, 0);
  assert.deepEqual(listed.unfinished, [{ codexThreadId: null, ...statusView(await queue.inspect(plan.id)) }]);
  assert.deepEqual(Object.keys(listed.finished[0]), ['id', 'title', 'cwd', 'codexThreadId', 'completion', 'nextAction', 'updatedAt']);
  assert.deepEqual([listed.finished[0].codexThreadId, listed.finished[0].completion, listed.finished[0].nextAction], [thread, 'legacy_completed', 'deliver']);
  assert.equal(JSON.stringify(listed).includes(marker), false);
  const mine = planListView(await queue.list({ codexThreadId: thread, finishedLimit: 5 }));
  assert.deepEqual([mine.unfinished.length, mine.finished.length, mine.finishedOmitted], [0, 1, 0], '按线程过滤时不含其他聊天的计划');
});

test('计划清单的大小不随已结束计划的数量增长', async t => {
  const { cwd, queue, store } = await fixture(t);
  for (let index = 0; index < 10; index++) store.commit(settledRecord(cwd, index));
  const few = planListView(await queue.list({ finishedLimit: 5 }));
  for (let index = 10; index < 60; index++) store.commit(settledRecord(cwd, index));
  const many = planListView(await queue.list({ finishedLimit: 5 }));
  assert.deepEqual([few.finishedOmitted, many.finishedOmitted], [5, 55]);
  assert.deepEqual(many.finished.map(entry => entry.title), [59, 58, 57, 56, 55].map(index => '已结束计划 ' + index), '最近更新的在前');
  assert.equal(byteSize(many.finished), byteSize(few.finished));
  assert.ok(byteSize(many) < 2048);
  assert.equal(planListView(await queue.list({ finishedLimit: 0 })).finished.length, 0);
});

test('阶段声明与会话实际模式不符时照常派发并如实标出；一致或未声明时不带标记', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const submit = executor.submit.bind(executor);
  let sessionMode = 'workspace-write';
  executor.submit = async (...args) => { await submit(...args); return sessionMode; };
  const readOnly = { ...planRequest(cwd, 1), stages: [{ title: '只读调查', instructions: '查清原因', acceptance: '给出结论', access: 'read-only' }] };
  const plan = await queue.submit(readOnly);
  const stage = queue.get(plan.id).stages[0];
  assert.equal(stage.executionState, 'running', '模式不符不拦截派发');
  assert.equal(stage.workspaceCheck.mode, 'workspace-write', '记录派发那一刻的实际模式');
  assert.match(executor.submissions[0].instructions, /Access: read-only（本阶段约定只读/);
  const status = statusView(await queue.inspect(plan.id));
  assert.deepEqual(status.stages[0].accessMismatch, { declared: 'read-only', actual: 'workspace-write' });
  assert.equal(status.completion, 'in_progress');

  // 用户在 DSH 里把会话改成只读后续跑：重新读取，标记消失。
  executor.finish(stage.sessionId); await refresh(queue);
  sessionMode = 'read-only';
  await queue.followup({ requestId: randomUUID(), planId: plan.id, stageId: stage.id, expectedRevision: queue.get(plan.id).revision, instructions: '补充一处' });
  await refresh(queue);
  assert.equal(statusView(await queue.inspect(plan.id)).stages[0].accessMismatch, undefined);

  const undeclared = statusView({ id: 'p', stages: [{ id: 's', workspaceCheck: { mode: 'danger-full-access' } }] });
  assert.equal(Object.hasOwn(undeclared.stages[0], 'accessMismatch'), false, '未声明访问模式的旧计划不比较');
});

// 派发时的会话模式属于那一次尝试。新尝试派发失败或回执丢失时模式未知，不能沿用上一次的模式报告不符。
test('新尝试派发失败或回执丢失时不沿用上一次的会话模式', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const submit = executor.submit.bind(executor);
  let failBeforeSending = false;
  executor.submit = async (...args) => {
    if (failBeforeSending) throw new Error('EPIPE: 宿主连接中断');
    await submit(...args); return 'workspace-write';
  };
  const plan = await queue.submit({ ...planRequest(cwd, 1), stages: [{ title: '只读调查', instructions: '查清原因', acceptance: '给出结论', access: 'read-only' }] });
  const stage = queue.get(plan.id).stages[0];
  assert.deepEqual(statusView(await queue.inspect(plan.id)).stages[0].accessMismatch, { declared: 'read-only', actual: 'workspace-write' });
  for (const fault of ['dispatch-failed', 'acknowledgement-lost']) {
    executor.finish(stage.sessionId); await refresh(queue);
    failBeforeSending = fault === 'dispatch-failed';
    executor.loseAcknowledgement = fault === 'acknowledgement-lost';
    await queue.followup({ requestId: randomUUID(), planId: plan.id, stageId: stage.id, instructions: '补充一处' });
    const current = queue.get(plan.id).stages[0];
    assert.equal(current.executionState, 'needs_attention', fault);
    assert.equal(current.workspaceCheck.mode, undefined, fault);
    assert.ok(current.workspaceCheck.checkedAt, '保留该对象里的其他记录');
    assert.equal(statusView(await queue.inspect(plan.id)).stages[0].accessMismatch, undefined, fault);
    failBeforeSending = false; executor.loseAcknowledgement = false;
    executor.sessions.get(stage.sessionId).running = false;
  }
});
