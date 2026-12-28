import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessSessions, reportableTimeZone } from '../src/harness.mjs';
import { attemptFootprint, summarizeEvent } from '../src/host-events.mjs';
import { SessionObservationDelayed } from '../src/errors.mjs';
import { testQueue, planRequest } from './fixtures.mjs';

test('子任务等待使用 waitForTreeWork；缺失接口（含仅有旧接口）或拒绝会结束检查并报告不确定性', async () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));
  {
    let calls = 0; const service = { waitForTreeWork: async () => { calls++; } };
    const agent = { id: 'tree', session: { seq: 1 }, ctx: { get: () => service } };
    const adapter = new HarnessSessions({}, () => {});
    assert.equal(adapter.childrenPending(agent), true); await settle();
    assert.equal(adapter.childrenPending(agent), false); assert.equal(calls, 1);
  }
  for (const service of [{}, { waitForChildren: async () => {} }, { waitForTreeWork: () => { throw new Error('native join failed'); } }]) {
    const agent = { id: 'failed', session: { seq: 1 }, ctx: { get: () => service } };
    const adapter = new HarnessSessions({}, () => {});
    assert.equal(adapter.childrenPending(agent), true); await settle();
    assert.equal(adapter.childrenPending(agent), false);
    assert.match(adapter.childChecks.get(agent.id).failure, /CODEX_SUBAGENT_WAIT_UNAVAILABLE|native join failed/);
  }
});

test('目录失效时不创建会话或提交模型请求', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-directory-'));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true }); });
  await assert.rejects(queue.submit(planRequest(join(cwd, 'missing'))), /ENOENT/);
  assert.equal(executor.sessions.size, 0);
  assert.equal(executor.submissions.length, 0);
});

test('派发不比对也不修改 DSH 会话模式：照常提交并返回当时的实际模式，只有会话目录不符才拒绝', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-host-policy-'));
  t.after(() => rm(cwd, { recursive: true }));
  const session = { header: { cwd } };
  const prompts = [];
  let mode = 'workspace-write';
  const executor = new HarnessSessions({
    agents: { get: () => ({ session }) },
    sessions: { get: () => session, flush: async () => {} },
    sessionController: { prompt: async request => prompts.push(request) },
    sandboxPolicy: { resolve: ({ session: target }) => { assert.equal(target, session); return { mode }; } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) },
    llm: { resolveModelInfo: async () => ({}) },
  });
  assert.deepEqual(await readdir(cwd), []);
  assert.equal(await executor.submit('session', 'first', 'task', cwd), 'workspace-write');
  mode = 'read-only';
  assert.equal(await executor.submit('session', 'next', 'continue', cwd), 'read-only', '每次派发都重新读取');
  mode = 'danger-full-access';
  assert.equal(await executor.submit('session', 'third', 'continue', cwd), 'danger-full-access');
  assert.deepEqual(prompts.map(request => request.requestId), ['first', 'next', 'third']);
  await assert.rejects(executor.submit('session', 'elsewhere', 'task', join(cwd, 'other')), /SESSION_BINDING_CWD/);
  assert.equal(prompts.length, 3, '目录不符时不提交');
});

test('主动取消只对当前轮、确认归属的作业及新建一次性子任务发出停止请求', async () => {
  const stopped = [];
  const subagents = { interruptByUser: id => stopped.push(['subagent', id]) };
  const root = { status: 'running', session: { seq: 7 }, ctx: { get: () => subagents } };
  const adapter = new HarnessSessions({
    agents: new Map([['a', root], ['a-child', { status: 'running' }], ['b', { status: 'running' }]]),
    jobs: { list: owner => owner === 'a' ? [{ id: 'owned', owner, status: 'running' }, { id: 'unrelated', owner, status: 'running' }] : [],
      kill: (id, owner) => stopped.push(['job', id, owner]) },
    sessionController: { cancel: ({ sessionId }) => stopped.push(['turn', sessionId]) },
  });
  adapter.read = async () => [
    { type: 'tool/call', data: { callId: 'tool-1' } },
    { type: 'job/registered', data: { owner: 'a', jobId: 'owned', toolCall: { rootCallId: 'tool-1' } } },
    { type: 'subagent/catalog', data: { childId: 'a-child' } },
  ];
  adapter.descendants = async () => [{ id: 'a-child', mode: 'one-shot' }];
  await assert.rejects(adapter.cancel('a', { promptSeq: 1, currentTurn: 1 }), /unrelated/);
  assert.deepEqual(stopped, [['turn', 'a'], ['job', 'owned', 'a'], ['subagent', 'a-child']]);
  adapter.descendants = async () => { root.session.seq++; return []; };
  await assert.rejects(adapter.cancel('a', { promptSeq: 1, currentTurn: 1 }), /会话刚发生变化/);
  assert.equal(stopped.length, 3);
});

test('取消范围核对遇到缺字段的事件：点名报告为未确认，能归属的工作照常请求停止', async () => {
  const stopped = [];
  const root = { status: 'running', session: { seq: 7 }, ctx: { get: () => ({}) } };
  const adapter = new HarnessSessions({
    agents: new Map([['a', root]]),
    jobs: { list: owner => owner === 'a' ? [{ id: 'owned', owner, status: 'running' }, { id: 'renamed', owner, status: 'running' }] : [],
      kill: (id, owner) => stopped.push(['job', id, owner]) },
    sessionController: { cancel: ({ sessionId }) => stopped.push(['turn', sessionId]) },
  });
  adapter.read = async () => [
    { seq: 3, type: 'tool/call', data: { callId: 'tool-1' } },
    { seq: 4, type: 'job/registered', data: { owner: 'a', jobId: 'owned', toolCall: { rootCallId: 'tool-1' } } },
    // 宿主把 jobId 改了名：这条事件对应的作业无法归到本次尝试。
    { seq: 5, type: 'job/registered', data: { owner: 'a', id: 'renamed', toolCall: { rootCallId: 'tool-1' } } },
  ];
  adapter.descendants = async () => [];
  const rejection = await adapter.cancel('a', { promptSeq: 1, currentTurn: 1 }).then(() => null, fault => fault);
  assert.match(rejection.message, /CANCEL_SCOPE_UNKNOWN.*job\/registered 缺少字段 jobId（EVENT_SHAPE_CHANGED，seq 5）.*后台作业 renamed/);
  assert.deepEqual(rejection.eventShape, { type: 'job/registered', fields: ['jobId'] });
  assert.deepEqual(stopped, [['turn', 'a'], ['job', 'owned', 'a']], '缺字段的事件不妨碍停止能归属的工作');
  // 轮次事件缺字段时无法确认正在跑的是不是本次尝试的那一轮：不请求停止会话。
  stopped.length = 0;
  adapter.read = async () => [{ seq: 3, type: 'turn/start', data: { number: 1 } }];
  await assert.rejects(adapter.cancel('a', { promptSeq: 1, currentTurn: 1 }), /turn\/start 缺少字段 turn.*当前会话轮次/);
  assert.deepEqual(stopped, []);
});

test('宿主通知：会话事件与状态变化唤醒队列；Agent 报错交给调用方处理，错误不是 Error 对象时也能记下', () => {
  const listeners = new Map(); let wakes = 0; const failures = [];
  const ctx = { on: (name, listener) => { listeners.set(name, listener); return () => listeners.delete(name); } };
  const adapter = new HarnessSessions({}, () => { wakes++; });
  const subscriptions = adapter.watchHost(ctx, (sessionId, fault) => failures.push([sessionId, fault]));
  assert.deepEqual([...listeners.keys()], ['session/event', 'agent/status', 'agent/error']);
  listeners.get('session/event')({}, {}); listeners.get('agent/status')({ agent: { id: 'a' }, status: 'idle' });
  assert.equal(wakes, 2);
  listeners.get('agent/error')({ agent: { id: 'a' }, turn: 1, step: 1, error: 'provider closed the stream' });
  assert.deepEqual(failures, [['a', 'provider closed the stream']]);
  assert.equal(wakes, 2, 'Agent 报错后是否唤醒由调用方决定');
  for (const [fault, recorded] of [[new Error('boom'), 'boom'], ['plain text', 'plain text'],
    [undefined, 'Agent failed without an error message'], [{ code: 'E' }, 'Agent failed without an error message']]) {
    adapter.noteRuntimeError('a', fault);
    assert.equal(adapter.runtimeErrors.get('a'), recorded);
  }
  for (const unsubscribe of subscriptions) unsubscribe();
  assert.equal(listeners.size, 0);
});

test('派发时报告本机时区；不是宿主接受的写法时不报告', async () => {
  for (const zone of ['Asia/Shanghai', 'UTC', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince']) assert.equal(reportableTimeZone(zone), zone);
  for (const zone of ['CST6CDT', 'GMT', 'Etc/Unknown', 'Etc/UTC', '', null]) assert.equal(reportableTimeZone(zone), undefined);
  const session = { header: { cwd: '/workspace' } };
  const prompts = [];
  const executor = new HarnessSessions({
    agents: { get: () => ({ session }) }, sessions: { get: () => session, flush: async () => {} },
    sessionController: { prompt: async request => prompts.push(request) }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  });
  await executor.submit('session', 'first', 'task', '/workspace');
  const zone = reportableTimeZone();
  assert.equal(Object.hasOwn(prompts[0], 'clientTimeZone'), zone !== undefined);
  assert.equal(prompts[0].clientTimeZone, zone);
});

test('只撤回尚在宿主收件箱的本次桥接请求，保留同会话手动输入', async () => {
  const inbox = { nextTurn: [
    { id: 'human', source: { kind: 'user', rpcId: 'desktop' } },
    { id: 'bridge', source: { kind: 'user', rpcId: 'planned' } },
  ], nextStep: [] };
  const adapter = new HarnessSessions({ agents: new Map([['active', { inbox, session: { seq: 1 } }]]),
    sessionController: { updateQueue: async ({ sessionId, itemId, action }) => {
      assert.equal(sessionId, 'active');
      assert.deepEqual(action, { kind: 'remove' });
      inbox.nextTurn.splice(inbox.nextTurn.findIndex(item => item.id === itemId), 1);
    } } });
  assert.deepEqual(await adapter.cancel('active', { promptSeq: -1, requestId: 'planned' }), { withdrawn: true });
  assert.deepEqual(inbox.nextTurn.map(item => item.id), ['human']);
  await assert.rejects(adapter.cancel('active', { promptSeq: -1, requestId: 'unknown' }), /CANCEL_SCOPE_UNKNOWN/);
});

test('读取会话时有新输入，重新观察后返回最新事件，持续变化时按读取延迟拒绝', async () => {
  const session = { seq: 1 };
  const adapter = new HarnessSessions({ sessions: new Map([['active', session]]) });
  adapter.read = async () => [{ seq: session.seq }];
  let observations = 0;
  adapter.observeWork = async () => {
    if (++observations === 1) session.seq++;
    return { exists: true, running: false };
  };
  const observed = await adapter.observe('active', 0);
  assert.deepEqual(observed.events, [{ seq: 2 }]);
  assert.equal(observations, 2);
  adapter.observeWork = async () => { session.seq++; return { exists: true, running: false }; };
  await assert.rejects(adapter.observe('active', 0), error => error instanceof SessionObservationDelayed && error.message === 'SESSION_OBSERVATION_CHANGED');
});

test('审批事件摘要带上 DSH 给出的申请理由，过长时截断', () => {
  const asked = reason => summarizeEvent({ seq: 7, type: 'approval/asked', time: 1, data: { id: 'a1', toolName: 'bash', callId: 'c1', reason } });
  assert.deepEqual(asked('escalate sandbox to danger-full-access: 读取工作区外样本'),
    { seq: 7, eventType: 'approval/asked', time: 1, toolName: 'bash', reason: 'escalate sandbox to danger-full-access: 读取工作区外样本' });
  assert.equal(asked('x'.repeat(800)).reason.length, 500);
  assert.equal('reason' in asked(undefined), false, '旧宿主没有理由字段时不补空值');
});

test('会话读取分段计时：累计次数与最大值，超过 500 毫秒记为慢读取并标出慢在哪一步', async () => {
  const live = { seq: 3 };
  let flushDelay = 0;
  const ctx = {
    sessions: { get: id => id === 'active' ? live : undefined, flush: () => new Promise(resolve => setTimeout(resolve, flushDelay)) },
    sessionPersistence: { open: async () => ({ read: async () => ({ events: [{ seq: 0 }, { seq: 1 }] }), close: async () => {} }) },
  };
  const adapter = new HarnessSessions(ctx);
  await adapter.read('active', -1);
  assert.equal(adapter.readTimings.reads, 1);
  assert.equal(adapter.readTimings.slowReads, 0);
  assert.equal(adapter.readTimings.lastSlow, null);
  flushDelay = 520;
  await adapter.read('active', 5);
  assert.equal(adapter.readTimings.reads, 2);
  assert.equal(adapter.readTimings.slowReads, 1);
  assert.ok(adapter.readTimings.maxFlushMs >= 500);
  assert.deepEqual({ ...adapter.readTimings.lastSlow, at: undefined, flushMs: undefined, readMs: undefined },
    { at: undefined, step: 'read', flushMs: undefined, readMs: undefined, fromStart: false, eventCount: 2 });
  adapter.noteActivityTiming(700);
  assert.equal(adapter.readTimings.slowActivityChecks, 1);
  assert.equal(adapter.readTimings.lastSlow.step, 'activity');
});

test('取消范围只算本轮：本轮结束或别的轮次开始之后的作业与子任务不归本次尝试', () => {
  const later = [
    { seq: 6, type: 'tool/call', data: { callId: 'tool-2' } },
    { seq: 7, type: 'job/registered', data: { owner: 'a', jobId: 'later-job', toolCall: { rootCallId: 'tool-2' } } },
    { seq: 8, type: 'subagent/catalog', data: { childId: 'later-child' } },
  ];
  const own = [
    { seq: 1, type: 'tool/call', data: { callId: 'tool-1' } },
    { seq: 2, type: 'job/registered', data: { owner: 'a', jobId: 'own-job', toolCall: { rootCallId: 'tool-1' } } },
    { seq: 3, type: 'subagent/catalog', data: { childId: 'own-child' } },
  ];
  for (const boundary of [[{ seq: 4, type: 'turn/end', data: { turn: 1 } }, { seq: 5, type: 'turn/start', data: { turn: 2 } }], [{ seq: 5, type: 'turn/start', data: { turn: 2 } }]]) {
    const footprint = attemptFootprint([...own, ...boundary, ...later], 'a', 1);
    assert.deepEqual([...footprint.jobsStarted], ['own-job']);
    assert.deepEqual([...footprint.childrenCreated], ['own-child']);
    assert.equal(footprint.turnPassed, true);
  }
  const running = attemptFootprint(own, 'a', 1);
  assert.deepEqual([...running.jobsStarted], ['own-job']);
  assert.equal(running.turnPassed, false);
});

test('会话历史上有过外部子任务不妨碍取消：不是本次尝试建的、也没有活动就跳过', async () => {
  const stopped = [];
  const root = { status: 'running', session: { seq: 3 }, ctx: { get: () => ({}) } };
  const adapter = new HarnessSessions({
    agents: new Map([['a', root]]), jobs: { list: () => [], kill() {} },
    sessionController: { cancel: ({ sessionId }) => stopped.push(['turn', sessionId]) },
  });
  adapter.descendants = async () => [{ id: 'old-external', mode: 'external' }];
  adapter.read = async () => [];
  await adapter.cancel('a', { promptSeq: 1, currentTurn: 1 });
  assert.deepEqual(stopped, [['turn', 'a']]);
  // 本次尝试建的外部子任务桥接停不了，仍然报未确认。
  adapter.read = async () => [{ seq: 2, type: 'subagent/catalog', data: { childId: 'old-external' } }];
  await assert.rejects(adapter.cancel('a', { promptSeq: 1, currentTurn: 1 }), /CANCEL_SCOPE_UNKNOWN.*old-external/);
});

test('前台命令登记的附着作业不算后台工作', async () => {
  const jobs = [{ id: 'foreground', owner: 'a', status: 'running', attached: true }, { id: 'background', owner: 'a', status: 'running', attached: false }];
  const adapter = new HarnessSessions({ agents: { list: () => [], get: () => undefined }, jobs: { list: () => jobs } });
  assert.deepEqual((await adapter.activity()).activeJobs.map(job => job.id), ['background']);
});

test('事件摘要遇到读不出预期字段的事件：省略对应项，不让整页读取失败', () => {
  for (const type of ['assistant/message', 'tool/call', 'turn/end', 'approval/asked', 'approval/decided']) {
    assert.deepEqual(Object.keys(summarizeEvent({ seq: 3, type, time: 1, data: {} })).filter(key => summarizeEvent({ seq: 3, type, time: 1, data: {} })[key] !== undefined), ['seq', 'eventType', 'time'], type);
    assert.equal(summarizeEvent({ seq: 3, type, time: 1 }).eventType, type);
  }
  assert.equal(summarizeEvent({ seq: 3, type: 'turn/end', time: 1, data: { reason: { kind: 'completed' } } }).reason, 'completed');
});
