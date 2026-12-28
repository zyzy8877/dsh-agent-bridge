import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest, staticBindings } from './fixtures.mjs';
import { statusView, planListView } from '../src/plan-views.mjs';
import { HarnessSessions } from '../src/harness.mjs';

// 查询与派发路径上的读取次数。聚合装配、宿主调用与完整会话历史的读取都随计划数或会话长度增长，
// 这里钉住改进后的上界，防止循环里重新出现整批装配或从头读取。
async function fixture(t, sessionBindings) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-reads-')));
  const setup = testQueue(cwd, { sessionBindings });
  t.after(async () => { await setup.queue.close(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, ...setup };
}

function countCalls(target, method) {
  const calls = [];
  const original = target[method].bind(target);
  target[method] = (...args) => { calls.push(args); return original(...args); };
  return calls;
}

test('会话事件分 20 页只多读 19 条，尝试末尾不越界、不再打开读取器', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  const { id: stageId, sessionId } = plan.stages[0];
  for (let i = 0; i < 996; i++) executor.event(sessionId, 'test/page', {});
  executor.finish(sessionId); await refresh(queue);
  const events = executor.sessions.get(sessionId).events;
  const reads = [];
  const adapter = new HarnessSessions({ sessions: new Map(), sessionPersistence: { open: async () => ({
    read: async (offset, length = Number.MAX_SAFE_INTEGER) => {
      const batch = events.slice(offset, offset + length);
      reads.push({ offset, length, returned: batch.length });
      return { events: batch };
    },
    close: async () => {},
  }) } });
  executor.read = adapter.read.bind(adapter);
  const address = { planId: plan.id, stageId, limit: 50 };
  const sequences = [];
  let afterSeq = -1;
  for (let page = 1; page <= 20; page++) {
    const slice = await queue.stageEvents({ ...address, scope: 'session', afterSeq });
    sequences.push(...slice.events.map(event => event.seq));
    assert.equal(slice.hasMore, page < 20);
    afterSeq = slice.nextSeq;
  }
  assert.deepEqual(sequences, Array.from({ length: 1000 }, (_, seq) => seq));
  assert.equal(reads.reduce((sum, read) => sum + read.returned, 0), 1019);
  executor.event(sessionId, 'test/later', {});
  const last = await queue.stageEvents({ ...address, scope: 'attempt', afterSeq: 997 });
  assert.deepEqual(reads.at(-1), { offset: 998, length: 2, returned: 2 });
  assert.equal(last.hasMore, false);
  assert.equal(last.nextSeq, 999);
  const empty = await queue.stageEvents({ ...address, scope: 'attempt', afterSeq: 999 });
  assert.equal(empty.nextSeq, 999);
  assert.equal(reads.length, 21);
});

test('8 个运行计划每轮只装配一次，不写回静止状态，下轮仍读取新事实', async t => {
  const { cwd, queue, store, executor } = await fixture(t);
  const plans = [];
  for (let index = 0; index < 8; index++) plans.push(await queue.submit(planRequest(cwd, 1)));
  await refresh(queue); await refresh(queue);
  const assemblies = countCalls(store, 'assemble');
  const reads = countCalls(store, 'unfinishedPlans');
  const writes = countCalls(store, 'commit');
  await refresh(queue);
  assert.equal(assemblies.length, 8);
  assert.equal(reads.length, 1);
  assert.equal(writes.length, 0);
  executor.finish(plans[0].stages[0].sessionId);
  await refresh(queue);
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 1);
  assert.equal(queue.get(plans[0].id).stages[0].executionState, 'awaiting_review');
});

test('计划清单：多个排队计划只读一遍未结束计划，不调宿主', async t => {
  const { cwd, queue, store, executor } = await fixture(t);
  queue.dispatch = async () => {};
  for (let index = 0; index < 8; index++) await queue.submit(planRequest(cwd, 1));
  const associations = []; executor.workspaceAssociation = async plan => { associations.push(plan.id); return { state: 'registered' }; };
  const assemblies = countCalls(store, 'assemble');
  const unfinishedReads = countCalls(store, 'unfinishedPlans');
  const listed = planListView(queue.list({ finishedLimit: 5 }));
  assert.equal(listed.unfinished.length, 8);
  assert.ok(listed.unfinished.every(plan => plan.nextAction === 'wait' && plan.dispatchHold === null));
  assert.equal(unfinishedReads.length, 1);
  assert.equal(assemblies.length, 9, '第一个排队计划触发一次全量读取，之后复用（改进前 72 次）');
  assert.equal(associations.length, 0);
});

test('按线程过滤的计划清单：没有排队计划时只读本线程的计划', async t => {
  const bindings = staticBindings();
  const { cwd, queue, store, executor } = await fixture(t, bindings);
  const bound = async () => {
    const binding = { codexThreadId: randomUUID(), sessionId: randomUUID(), cwd };
    bindings.ready.push(binding); await executor.create(binding.sessionId);
    return queue.submit({ ...planRequest(cwd, 1), codexThreadId: binding.codexThreadId });
  };
  for (let index = 0; index < 3; index++) await bound();
  const mine = await bound();
  assert.equal(mine.stages[0].executionState, 'running');
  const assemblies = countCalls(store, 'assemble');
  const listed = queue.list({ codexThreadId: mine.codexThreadId, finishedLimit: 5 });
  assert.deepEqual(listed.unfinished.map(plan => plan.id), [mine.id]);
  assert.equal(assemblies.length, 1, '其他线程的 3 个未结束计划不读');
});

test('状态摘要只读状态库；工作视图与完整记录才问宿主工作区关联', async t => {
  const { cwd, queue, executor } = await fixture(t);
  const plan = await queue.submit(planRequest(cwd, 1));
  let associations = 0; executor.workspaceAssociation = async () => { associations++; return { state: 'registered' }; };
  statusView(queue.status(plan.id));
  assert.equal(associations, 0);
  const record = await queue.inspect(plan.id);
  assert.equal(associations, 1);
  assert.deepEqual(record.workspaceAssociation, { state: 'registered' });
});

test('绑定会话：已知位置之后才读，后续计划提交与后续阶段派发不再读完整会话历史', async t => {
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  const bindings = staticBindings();
  const { cwd, queue, executor } = await fixture(t, bindings);
  bindings.ready.push({ codexThreadId, sessionId, cwd });
  await executor.create(sessionId);
  for (let index = 0; index < 20; index++) executor.event(sessionId, 'step/start', { turn: 0 });
  const reads = countCalls(executor, 'observe');
  const fromStart = () => reads.filter(([, cursor]) => cursor === -1).length;
  const first = await queue.submit({ ...planRequest(cwd, 2), codexThreadId });
  assert.equal(fromStart(), 2, '会话第一次用于计划时没有已知位置');
  executor.finish(sessionId); await refresh(queue);
  reads.length = 0;
  await queue.review(reviewRequest(queue.get(first.id)));
  assert.equal(queue.get(first.id).stages[1].executionState, 'running');
  assert.equal(fromStart(), 0, '后续阶段派发从已知位置读起');
  executor.finish(sessionId); await refresh(queue);
  const current = queue.get(first.id);
  await queue.review({ ...reviewRequest(current), stageId: current.stages[1].id });
  reads.length = 0;
  const second = await queue.submit({ ...planRequest(cwd, 1), codexThreadId });
  assert.equal(second.stages[0].executionState, 'running');
  assert.equal(fromStart(), 0, '后续计划的空闲预检与派发都从已知位置读起');
});

test('终审核对：同一会话上的多个阶段只读一次会话', async t => {
  const codexThreadId = randomUUID(); const sessionId = randomUUID();
  const bindings = staticBindings();
  const { cwd, queue, executor } = await fixture(t, bindings);
  bindings.ready.push({ codexThreadId, sessionId, cwd });
  await executor.create(sessionId);
  const contract = { objective: '核对', criteria: [{ id: 'c', description: '完成' }], permissionCeiling: 'read-only', writePaths: [] };
  const stages = [0, 1, 2].map(index => ({ title: 'S' + index, instructions: '只读核对', acceptance: '核对', access: 'read-only' }));
  const plan = await queue.submit({ ...planRequest(cwd, 3), codexThreadId, contract, stages });
  const proof = { id: 'p', kind: 'observation', summary: '核对', verifiedBy: 'codex', artifacts: [], sources: [], assertions: [{ expected: 'a', observed: 'a' }] };
  for (let index = 0; index < 3; index++) {
    executor.finish(sessionId); await refresh(queue);
    const current = queue.get(plan.id);
    await queue.review({ ...reviewRequest(current), stageId: current.stages[index].id, evidenceItems: [proof] });
  }
  const reads = countCalls(executor, 'observe');
  const current = queue.get(plan.id);
  const reviewed = await queue.reviewPlan({ planId: plan.id, requestId: randomUUID(), expectedRevision: current.revision, verdict: 'pass', evidence: '终审',
    criteria: [{ criterionId: 'c', verdict: 'pass', evidenceIds: ['p'], explanation: '核对' }], evidenceItems: [proof], backgroundDisposition: '无', limitations: [] });
  assert.equal(reviewed.completion, 'completed');
  assert.equal(reads.length, 1, '改进前每个阶段各读一次');
  assert.notEqual(reads[0][1], -1, '不从头读');
});
