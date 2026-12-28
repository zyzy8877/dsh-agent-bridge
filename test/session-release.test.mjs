import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testQueue, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';

async function fixture(t, sessionBindings) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-release-')));
  const setup = testQueue(cwd, { sessionBindings });
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, ...setup };
}

for (const ending of ['awaiting_review', 'needs_attention']) {
  test('取消后复用会话再续跑，旧尝试不吸收其他计划的事件和用量：' + ending, async t => {
    const bindings = staticBindings();
    const { cwd, queue, executor } = await fixture(t, bindings);
    const codexThreadId = randomUUID(), sessionId = randomUUID();
    await executor.create(sessionId);
    bindings.ready.push({ codexThreadId, sessionId, cwd });
    const run = async (text, inputTokens) => {
      const plan = await queue.submit({ ...planRequest(cwd, 1), codexThreadId });
      const session = executor.sessions.get(sessionId);
      executor.event(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] }, usage: { inputTokens } });
      if (text === 'B' || ending === 'awaiting_review') executor.event(sessionId, 'turn/end', { turn: session.turn, reason: { kind: 'completed' } });
      session.running = false;
      await refresh(queue);
      return queue.get(plan.id);
    };
    const first = await run('A', 11);
    assert.equal(first.stages[0].executionState, ending);
    const address = { planId: first.id, stageId: first.stages[0].id };
    const stopped = ending === 'awaiting_review' ? await queue.cancelPlan(address) : await queue.cancel(address);
    const last = stopped.stages[0].cursor;
    const second = await queue.review(reviewRequest(await run('B', 100)));
    const page = scope => queue.stageEvents({ ...address, scope, limit: 50 });
    assert.equal((await page('attempt')).nextSeq, last);
    assert.ok((await page('session')).nextSeq > last);
    const resume = { ...address, requestId: randomUUID(), instructions: '继续 A' };
    await assert.rejects(queue.followup({ ...resume, expectedRevision: first.revision }), /Plan changed/);
    if (ending === 'awaiting_review') resume.expectedRevision = stopped.revision;
    await queue.followup(resume);
    await queue.followup(resume);
    const stage = queue.get(first.id).stages[0];
    assert.deepEqual(stage.attemptHistory, [stopped.stages[0].attempt]);
    assert.equal(stage.attemptHistory[0].usage.input, 11);
    assert.equal(stage.sessionId, sessionId);
    assert.deepEqual(queue.get(second.id), second);
    assert.equal(executor.submissions.length, 3);
  });
}

for (const cancel of ['cancel', 'cancelPlan']) {
  test(cancel + ' 保留待审期间最后一次人工补充，忽略取消后的会话变动', async t => {
    const { cwd, queue, executor } = await fixture(t);
    const plan = await queue.submit(planRequest(cwd, 1));
    const { id: stageId, sessionId } = plan.stages[0];
    executor.finish(sessionId); await refresh(queue);
    executor.event(sessionId, 'turn/start', { turn: 2 });
    executor.event(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: '人工补充' }] } });
    executor.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
    const stopped = await queue[cancel]({ planId: plan.id, stageId });
    assert.equal(stopped.stages[0].attempt.finalText, '人工补充');
    assert.equal(stopped.stages[0].cursor, 6);
    executor.event(sessionId, 'turn/start', { turn: 3 });
    const resumed = await queue.followup({ planId: plan.id, stageId, requestId: randomUUID(), instructions: '继续' });
    assert.equal(resumed.stages[0].attemptHistory[0].finalText, '人工补充');
  });
}

test('会话的计划都结束后放开：不再归桥接管，用户直接使用不被拦截', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const sessionId = plan.stages[0].sessionId;
  assert.equal(queue.bindingForSession(sessionId).active, true, '执行期间归桥接管');
  executor.finish(sessionId); await refresh(queue);
  await queue.review(reviewRequest(queue.get(plan.id)));
  assert.equal(queue.bindingForSession(sessionId), undefined, '全部通过后放开');
  assert.equal(queue.ownsSession(sessionId), false);
});

test('整个计划被取消后同样放开', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 2));
  const sessionId = plan.stages[0].sessionId;
  executor.finish(sessionId); await refresh(queue);
  await queue.cancelPlan({ planId: plan.id });
  assert.equal(queue.bindingForSession(sessionId), undefined);
});

test('放弃单个阶段后停止关联该会话的运行时错误', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 2));
  const sessionId = plan.stages[0].sessionId;
  executor.finish(sessionId); await refresh(queue);
  await queue.cancel({ planId: plan.id, stageId: plan.stages[0].id });
  assert.equal(queue.bindingForSession(sessionId), undefined);
  assert.equal(queue.ownsSession(sessionId), false);
});
