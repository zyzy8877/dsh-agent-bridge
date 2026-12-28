import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest, artifactDigest } from './fixtures.mjs';
import { HarnessSessions } from '../src/harness.mjs';

async function setup(t) {
  // 仅使用插件原有内存队列替身，不连接Harness或提交真实会话。
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workflow-audit-')));
  const { queue, executor } = testQueue(cwd);
  t.after(() => queue.close());
  const plan = await queue.submit({ ...planRequest(cwd, 1),
    contract: { objective: '隔离验证审核状态', criteria: [{ id: 'C1', description: '行为符合约定' }], permissionCeiling: 'read-only', writePaths: [] },
    stages: [{ title: '测试', instructions: '仅内存替身', acceptance: '审核真实结果', access: 'read-only', writePaths: [] }],
  });
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  await writeFile(join(cwd, 'answer.txt'), '42');
  const proof = { id: 'mock-proof', kind: 'observation', summary: '离线替身独立核实42', verifiedBy: 'codex', artifacts: [{path:'answer.txt',sha256:await artifactDigest(cwd,'answer.txt')}], sources:[], assertions:[{expected:'42',observed:'42'}] };
  return { queue, executor, id: plan.id, proof };
}
function finalRevise(queue, id) {
  return { planId: id, requestId: randomUUID(), expectedRevision: queue.get(id).revision,
    verdict: 'revise', evidence: '独立复核确认未通过，不得伪标完成',
    criteria: [{ criterionId: 'C1', verdict: 'fail', evidenceIds: [], explanation: '已复现失败' }],
    evidenceItems: [], backgroundDisposition: '内存替身已结束，无真实后台作业', limitations: ['目标尚未通过'] };
}
test('最终revise后状态应反映未通过', async t => {
  const { queue, id, proof } = await setup(t);
  await queue.review({...reviewRequest(queue.get(id)), evidenceItems:[proof]});
  const reviewed = await queue.reviewPlan(finalRevise(queue, id));
  assert.equal(reviewed.taskReviews.at(-1).verdict, 'revise');
  assert.equal(reviewed.completion, 'needs_attention');
});
test('停止的阶段未通过时也应允许记录最终revise，且不派发', async t => {
  const { queue, executor, id } = await setup(t);
  const before = executor.submissions.length;
  await queue.reviewPlan(finalRevise(queue, id));
  assert.equal(executor.submissions.length, before);
  assert.notEqual((await queue.inspect(id)).completion, 'completed');
});
test('未通过阶段仍不能记录最终pass', async t => {
  const { queue, id } = await setup(t);
  await assert.rejects(queue.reviewPlan({ ...finalRevise(queue,id), verdict: 'pass' }), /STAGES_INCOMPLETE|CRITERION_UNVERIFIED/);
});
test('后代初次异步检查可产生短暂busy：仅复现机制，不证明历史故障根因', async () => {
  let notify;
  const settled = new Promise(resolve => { notify = resolve; });
  const service = new HarnessSessions({}, notify);
  const agent = { id: 'mock-only', session: { seq: 7 }, ctx: new Map([['subagents', { waitForTreeWork: async () => {} }]]) };
  assert.equal(service.childrenPending(agent), true);
  await settled;
  assert.equal(service.childrenPending(agent), false);
});

// 最终审核只记录结论，显式续跑后旧结论保留但不再约束新尝试。
test('最终revise幂等且显式续跑保留历史，恢复当前执行状态', async t => {
  const {queue,executor,id}=await setup(t);
  const request=finalRevise(queue,id);
  await queue.reviewPlan(request);
  const before=executor.submissions.length;
  await queue.reviewPlan(request);
  await refresh(queue);
  assert.equal(executor.submissions.length,before);
  let snapshot=await queue.inspect(id);
  assert.equal(snapshot.finalReview.current,true);
  assert.equal(snapshot.nextAction,'address-review-findings');
  await assert.rejects(queue.reviewPlan({...request,requestId:randomUUID(),expectedRevision:0}), /Plan changed/);
  await queue.followup({planId:id,stageId:snapshot.stages[0].id,requestId:randomUUID(),expectedRevision:snapshot.revision,instructions:'在原授权内修正失败'});
  snapshot=await queue.inspect(id);
  assert.equal(snapshot.stages[0].executionState,'running');
  assert.equal(snapshot.finalReview.verdict,'revise');
  assert.equal(snapshot.finalReview.current,false);
  assert.equal(snapshot.nextAction,'wait');
  assert.equal(executor.sessions.size,1);
});
test('最终revise遇活动作业仍拒绝', async t => {
  const {queue,executor,id}=await setup(t);
  executor.sessions.get(queue.get(id).stages[0].sessionId).backgroundBusy=true;
  await assert.rejects(queue.reviewPlan(finalRevise(queue,id)), /OWNED_WORK_ACTIVE/);
});
function activityFixture() {
  const agents=new Map();
  agents.list=()=>[...agents.values()];
  const jobRows=[];
  const values={subagentCatalog:[],inbox:{'next-turn':[],'next-step':[]},userQuestions:{active:[]}};
  const ctx={agents,jobs:{list:owner=>jobRows.filter(j=>!owner||j.owner===owner)},sessions:new Map([['bound',{}]]),sessionPersistence:{stat:async()=>null},sessionController:{projections:async()=>({values})}};
  const service=new HarnessSessions(ctx,()=>{});
  return {agents,jobRows,values,service};
}
test('子任务检查失败后限频重试，事件序号不变也可恢复，成功后复用', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { agents, service } = activityFixture();
  let checks = 0;
  const subagents = { waitForTreeWork: async () => { if (++checks <= 2) throw new Error('temporarily unavailable'); } };
  agents.set('bound', { id: 'bound', status: 'idle', session: { seq: 8 }, ctx: new Map([['subagents', subagents]]) });
  const activity = async () => (await service.activity([{ sessionId: 'bound' }])).boundSessions[0].state;
  assert.equal(await activity(), 'unknown');
  assert.equal(await activity(), 'unknown');
  assert.equal(checks, 1);
  t.mock.timers.tick(2000);
  assert.equal(await activity(), 'unknown');
  assert.equal(checks, 2);
  t.mock.timers.tick(2000);
  assert.equal(await activity(), 'idle');
  t.mock.timers.tick(2000);
  assert.equal(await activity(), 'idle');
  assert.equal(checks, 3);
});

test('重挂时同序号重新检查，旧宿主迟到的失败不能覆盖新结果', async () => {
  const { agents, service } = activityFixture();
  let failOld;
  const subagents = { waitForTreeWork: () => new Promise((resolve, reject) => { failOld = reject; }) };
  agents.set('bound', { id: 'bound', status: 'idle', session: { seq: 8 }, ctx: new Map([['subagents', subagents]]) });
  assert.equal((await service.observeWork('bound')).backgroundBusy, true);
  subagents.waitForTreeWork = async () => {};
  service.attachHost({ ...service.ctx });
  assert.equal((await service.observeWork('bound')).backgroundBusy, false);
  failOld(new Error('old host'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.activity([{ sessionId: 'bound' }])).boundSessions[0].state, 'idle');
});

test('另一轮子任务检查已开始时，旧观察不能将未完成的重试报告为空闲', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { agents, service, values } = activityFixture();
  const subagents = { waitForTreeWork: async () => { throw new Error('retry'); } };
  agents.set('bound', { id: 'bound', status: 'idle', session: { seq: 8 }, ctx: new Map([['subagents', subagents]]) });
  assert.ok((await service.observeWork('bound')).uncertainty);
  subagents.waitForTreeWork = () => new Promise(() => {});
  service.descendants = async () => [];
  const controller = service.ctx.sessionController;
  const projections = controller.projections;
  controller.projections = async () => {
    controller.projections = projections;
    t.mock.timers.tick(2000);
    assert.equal((await service.observeWork('bound')).backgroundBusy, true);
    return { values };
  };
  assert.equal((await service.observeWork('bound')).backgroundBusy, true);
});

test('读取收件箱时发生重挂，旧宿主的空闲结论不用于升级', async () => {
  const { service, values } = activityFixture();
  const next = activityFixture();
  next.values.inbox['next-turn'].push({});
  service.ctx.sessionController.projections = async () => {
    service.attachHost(next.service.ctx);
    return { values };
  };
  // 后代清单读取完成后，活动观察还要单独读取收件箱。
  service.descendants = async () => [];
  const bindings = [{ sessionId: 'bound' }];
  assert.equal((await service.activity(bindings)).verified, false);
  assert.equal((await service.activity(bindings)).boundSessions[0].state, 'busy');
});

test('状态与observe共用活动判定，不读历史事件', async () => {
  const {agents,jobRows,values,service}=activityFixture();
  service.read=async()=>{throw new Error('状态不得读取事件历史')};
  let work=await service.activity([{sessionId:'bound'}]);
  assert.equal(work.boundSessions[0].state,'idle');
  agents.set('bound',{id:'bound',status:'running'});
  jobRows.push({id:'job',owner:'bound',status:'running'});
  values.inbox['next-turn'].push({});
  work=await service.activity([{sessionId:'bound'}]);
  assert.deepEqual(work.boundSessions[0].busyReasons,['model','job','inbox']);
  assert.equal(work.boundSessions[0].state,'busy');
  const observed=await service.observeWork('bound');
  assert.deepEqual(observed.busyReasons,work.boundSessions[0].busyReasons);
});
test('取消后遗留的作业结束通知不算待处理工作，其余收件箱内容仍算', async () => {
  const { agents, values, service } = activityFixture();
  agents.set('bound', { id: 'bound', status: 'idle', session: { seq: 1 }, ctx: new Map() });
  const jobNotice = { source: { kind: 'tool-jobs', form: 'notice' } };
  values.inbox['next-step'].push(jobNotice);
  let work = await service.observeWork('bound');
  assert.deepEqual(work.busyReasons, []);
  assert.equal(work.running, false);
  assert.equal((await service.activity([{ sessionId: 'bound' }])).boundSessions[0].state, 'idle');
  // 用户消息、来源认不出的条目，以及宿主用来唤醒空闲会话的 next-turn 通知，都还会被执行。
  for (const [queueName, message] of [['next-step', { source: { kind: 'user' } }], ['next-step', {}], ['next-turn', jobNotice]]) {
    values.inbox = { 'next-turn': [], 'next-step': [jobNotice] };
    values.inbox[queueName].push(message);
    work = await service.observeWork('bound');
    assert.deepEqual(work.busyReasons, ['inbox'], queueName + ' ' + JSON.stringify(message));
    assert.equal(work.running, true);
  }
});
test('后代检查、缺失会话、观察失败返回准确原因且不冒充空闲', async () => {
  const {agents,values,service}=activityFixture();
  agents.set('bound',{id:'bound',status:'idle',session:{seq:1},ctx:new Map([['subagents',{waitForTreeWork:async()=>{}}]])});
  // 没有子任务时宿主立即给出结果：首次观察就是空闲，不再先报一次“后台有活动”。
  let observed=await service.observeWork('bound');
  assert.deepEqual(observed.busyReasons,[]);assert.equal(observed.backgroundBusy,false);
  // 真有子任务在跑（等待迟迟不结束）时仍报告检查中，不冒充空闲。
  agents.set('bound',{id:'bound',status:'idle',session:{seq:2},ctx:new Map([['subagents',{waitForTreeWork:()=>new Promise(()=>{})}]])});
  observed=await service.observeWork('bound');
  assert.ok(observed.busyReasons.includes('descendant-check'));assert.equal(observed.backgroundBusy,true);
  values.subagentCatalog.push({id:'unobservable',mode:'unknown'});
  assert.equal((await service.activity([{sessionId:'bound'}])).boundSessions[0].state,'unknown');
  assert.equal((await service.activity([{sessionId:'absent'}])).boundSessions[0].state,'unknown');
  service.descendants=async()=>{throw new Error('do not expose exception details')};
  const work=await service.activity([{sessionId:'bound'}]);
  assert.deepEqual(work.boundSessions[0],{sessionId:'bound',state:'unknown',busyReasons:['observation-failed']});
});

test('新审核记录不增加旧版schema外字段', async t => {
  const {queue,id}=await setup(t);
  await queue.reviewPlan(finalRevise(queue,id));
  const review=queue.get(id).taskReviews.at(-1);
  const legacyKeys=new Set(['verdict','evidence','criteria','evidenceItems','changeReview','backgroundDisposition','limitations','reviewedAt','workspaceSnapshot','stageFingerprint']);
  assert.ok(Object.keys(review).every(key=>legacyKeys.has(key)));
  assert.ok(review.stageFingerprint.startsWith('work-v2:'));
});
