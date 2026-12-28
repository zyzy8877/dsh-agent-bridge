import test from 'node:test';
import { assertPrivatePath } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openPlanStore, canonicalJson } from '../src/plan-store.mjs';
import { newAttempt } from '../src/records.mjs';
import { PlanRequestRejected } from '../src/errors.mjs';

function stage(overrides = {}) {
  return { id: randomUUID(), title: '阶段', instructions: '执行', acceptance: '核对', sessionId: randomUUID(),
    executionState: 'queued', reviewState: 'pending', cursor: -1, attempt: null, note: '', receipts: [], reviews: [], attemptHistory: [], ...overrides };
}

function plan(overrides = {}) {
  const stamp = new Date().toISOString();
  return { id: randomUUID(), requestId: randomUUID(), fingerprint: 'f', title: '计划', cwd: '/workspace', paused: false, revision: 1,
    createdAt: stamp, updatedAt: stamp, stages: [stage()], ...overrides };
}

const contract = { objective: '目标', criteria: [{ id: 'c1', description: '条件' }], permissionCeiling: 'workspace-write', writePaths: ['src'] };

function bump(record) { record.revision += 1; return record; }

async function fileStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'plan-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'nested', 'state.sqlite');
}

test('建库后可重开，文件仅属主可读写，拒绝外来库与更高版本库', async t => {
  const path = await fileStore(t);
  const first = openPlanStore(path);
  const record = plan();
  first.commit(record);
  first.close();
  await assertPrivatePath(path, 0o600);
  const reopened = openPlanStore(path);
  assert.equal(reopened.load(record.id).id, record.id);
  reopened.close();
  const raw = new DatabaseSync(path); raw.exec('PRAGMA user_version = 2'); raw.close();
  assert.throws(() => openPlanStore(path), /PLAN_STORE_VERSION_UNSUPPORTED/);
  const foreign = join(path, '..', 'foreign.sqlite');
  const other = new DatabaseSync(foreign); other.exec('CREATE TABLE notes (body TEXT)'); other.close();
  assert.throws(() => openPlanStore(foreign), /PLAN_STORE_FOREIGN/);
  assert.throws(() => openPlanStore('relative.sqlite'), /absolute/);
});

test('契约计划含多次尝试、评审、终审、重排、退役阶段与旧快照时往返一致', () => {
  const store = openPlanStore(':memory:');
  const first = stage({ executionState: 'passed', reviewState: 'passed' });
  const archived = newAttempt(randomUUID(), '第一次', first.sessionId);
  const current = newAttempt(randomUUID(), '返工', first.sessionId);
  Object.assign(current, { promptSeq: 3, currentTurn: 2, endReason: 'completed', endSeq: 9, finalText: '完成',
    failure: { category: 'execution', code: 'E', message: 'm', nextAction: 'n' }, usage: { input: 1, output: 2, cacheRead: 3 } });
  first.attemptHistory = [archived]; first.attempt = current; first.cursor = 9;
  first.receipts = [{ requestId: current.requestId, fingerprint: 'r' }];
  first.reviews = [{ verdict: 'revise', evidence: '改', reviewedAt: 'a' }, { verdict: 'pass', evidence: '过', reviewedAt: 'b',
    evidenceItems: [{ id: 'e', kind: 'observation', summary: 's', verifiedBy: 'codex', artifacts: [], sources: [], expectedExitCode: 0, assertions: [{ expected: '1', observed: '1' }] }] }];
  first.baseline = { capturedAt: 'x', files: { a: 'b'.repeat(64) }, excludedDirectories: ['.git'] };
  const retiredAttempt = newAttempt(randomUUID(), '旧', first.sessionId);
  const retired = stage({ executionState: 'failed', attempt: retiredAttempt, attemptHistory: [structuredClone(retiredAttempt)], access: 'workspace-write', writePaths: ['src'] });
  const record = plan({ contract, codexThreadId: randomUUID(), stages: [first, stage({ access: 'read-only' })], retiredStages: [retired],
    receipts: [{ requestId: randomUUID(), fingerprint: 'p' }], replans: [{ reason: '改', recordedAt: 'c', retiredStageIds: [retired.id] }],
    taskReviews: [{ verdict: 'revise', evidence: '终审', criteria: [{ criterionId: 'c1', verdict: 'fail', evidenceIds: [], explanation: 'x' }],
      evidenceItems: [], backgroundDisposition: '无', limitations: [], reviewedAt: 'd', stageFingerprint: 'work:1' }] });
  store.commit(record);
  const loaded = store.load(record.id);
  assert.equal(canonicalJson(loaded), canonicalJson(record));
  assert.deepEqual(loaded.retiredStages.map(item => item.id), [retired.id]);
  const legacy = plan();
  store.commit(legacy);
  const legacyLoaded = store.load(legacy.id);
  for (const name of ['retiredStages', 'receipts', 'taskReviews', 'replans']) assert.equal(name in legacyLoaded, false);
  const fresh = plan({ contract, taskReviews: [], receipts: [], retiredStages: [] });
  store.commit(fresh);
  const freshLoaded = store.load(fresh.id);
  assert.ok(['retiredStages', 'receipts', 'taskReviews'].every(name => Array.isArray(freshLoaded[name]) && !freshLoaded[name].length));
  assert.equal('replans' in freshLoaded, false);
});

test('进度提交只写变化的行', () => {
  const store = openPlanStore(':memory:');
  const record = plan();
  record.stages[0].attempt = newAttempt(randomUUID(), '执行', record.stages[0].sessionId);
  record.stages[0].executionState = 'running';
  store.commit(record);
  const writes = [];
  const original = store.statement.bind(store);
  store.statement = sql => {
    const prepared = original(sql);
    if (!/^(INSERT|UPDATE)/.test(sql)) return prepared;
    return { run: (...values) => { writes.push(sql.split(' ')[sql.startsWith('INSERT') ? 2 : 1]); return prepared.run(...values); } };
  };
  const loaded = store.load(record.id);
  loaded.stages[0].cursor = 4; loaded.stages[0].attempt.promptSeq = 2; bump(loaded);
  store.commit(loaded);
  assert.deepEqual(writes.sort(), ['attempts', 'plans', 'stages']);
  writes.length = 0;
  store.commit(loaded);
  assert.deepEqual(writes, [], '无变化时不写任何行');
});

test('库约束：requestId 唯一、每线程一个未结束计划、同会话互斥、按序派发', () => {
  const store = openPlanStore(':memory:');
  const threadId = randomUUID();
  const first = plan({ codexThreadId: threadId, stages: [stage(), stage()] });
  store.commit(first);
  assert.throws(() => store.commit(plan({ requestId: first.requestId })), error => error instanceof PlanRequestRejected && /requestId/.test(error.message));
  assert.throws(() => store.commit(plan({ codexThreadId: threadId })), error => error instanceof PlanRequestRejected && /SESSION_PLAN_ACTIVE/.test(error.message));
  assert.equal(store.stageOverview().planCount, 1, '失败的提交整体回滚');
  const loaded = store.load(first.id);
  loaded.stages[1].executionState = 'submitting'; bump(loaded);
  assert.throws(() => store.commit(loaded), /DISPATCH_GUARD: 前序阶段/);
  const ordered = store.load(first.id);
  ordered.stages[0].executionState = 'submitting'; bump(ordered);
  store.commit(ordered);
  const other = plan({ cwd: '/elsewhere' });
  store.commit(other);
  const parallel = store.load(other.id);
  parallel.stages[0].executionState = 'submitting'; bump(parallel);
  store.commit(parallel);
  const shared = plan({ stages: [stage({ sessionId: ordered.stages[0].sessionId })] });
  store.commit(shared);
  const conflicting = store.load(shared.id);
  conflicting.stages[0].executionState = 'submitting'; bump(conflicting);
  assert.throws(() => store.commit(conflicting), error => error instanceof PlanRequestRejected && /同一会话/.test(error.message));
  const observed = store.load(other.id);
  observed.stages[0].executionState = 'running'; bump(observed);
  store.commit(observed);
  assert.equal(store.load(other.id).stages[0].executionState, 'running', '核对得到的宿主事实不受派发守卫限制');
});

test('已通过阶段与追加型记录不可改写，过期或缺少基线的聚合被拒绝', () => {
  const store = openPlanStore(':memory:');
  const record = plan({ stages: [stage({ attempt: newAttempt(randomUUID(), '做', randomUUID()) })] });
  record.stages[0].reviews = [{ verdict: 'revise', evidence: '改', reviewedAt: 'a' }];
  store.commit(record);
  const edited = store.load(record.id);
  edited.stages[0].reviews[0].evidence = '篡改'; bump(edited);
  assert.throws(() => store.commit(edited), /APPEND_ONLY/);
  const removed = store.load(record.id);
  removed.stages[0].reviews = []; bump(removed);
  assert.throws(() => store.commit(removed), /PLAN_STORE_ROW_REMOVED/);
  const passed = store.load(record.id);
  passed.stages[0].executionState = 'passed'; passed.stages[0].reviewState = 'passed'; passed.stages[0].attempt.finalText = '通过时可写'; bump(passed);
  store.commit(passed);
  const after = store.load(record.id);
  after.stages[0].cursor = 99; bump(after);
  assert.throws(() => store.commit(after), /STAGE_PASSED_IMMUTABLE/);
  const attemptEdit = store.load(record.id);
  attemptEdit.stages[0].attempt.finalText = '改写'; bump(attemptEdit);
  assert.throws(() => store.commit(attemptEdit), /STAGE_PASSED_IMMUTABLE/);
  const stale = store.load(record.id); const fresh = store.load(record.id);
  fresh.paused = true; bump(fresh); store.commit(fresh);
  stale.paused = true; bump(stale);
  assert.throws(() => store.commit(stale), /PLAN_STORE_STALE/);
  assert.throws(() => store.commit(bump(structuredClone(store.load(record.id)))), /PLAN_STORE_BASELINE_MISSING/);
  const invalid = store.load(record.id);
  invalid.stages[0].executionState = 'unknown'; bump(invalid);
  assert.throws(() => store.commit(invalid), /PLAN_RECORD_INVALID/);
});

test('未结束计划、会话归属和概览投影', () => {
  const store = openPlanStore(':memory:');
  const sessionId = randomUUID();
  const done = plan({ stages: [stage({ sessionId, executionState: 'passed', reviewState: 'passed' })] });
  const active = plan({ execution: { maxSteps: 3 }, stages: [stage({ sessionId, executionState: 'running', access: 'read-only',
    attempt: newAttempt(randomUUID(), '做', sessionId) })] });
  active.stages[0].attempt.pendingApprovals = ['a1'];
  store.commit(done); store.commit(active);
  assert.deepEqual(store.unfinishedPlans().map(item => item.id), [active.id]);
  const rows = store.stagesForSession(sessionId);
  assert.deepEqual(rows.map(row => [row.plan.id, row.current]), [[done.id, false], [active.id, true]]);
  assert.equal(rows[1].plan.execution.maxSteps, 3); assert.equal(rows[1].stage.access, 'read-only');
  const overview = store.stageOverview({ limit: 1 });
  assert.equal(overview.planCount, 2);
  assert.deepEqual(overview.plans.map(item => item.id), [active.id]);
  assert.equal(overview.plans[0].stages[0].pendingApprovalCount, 1);
  assert.equal(store.findPlanByRequest(active.requestId).id, active.id);
});

test('启动时校验未结束计划，坏记录拒绝打开并指明计划', async t => {
  const path = await fileStore(t);
  const store = openPlanStore(path);
  const record = plan();
  store.commit(record);
  store.close();
  const raw = new DatabaseSync(path);
  raw.prepare(`UPDATE plans SET contract = '{"objective":""}' WHERE id = ?`).run(record.id);
  raw.close();
  assert.throws(() => openPlanStore(path), new RegExp('PLAN_RECORD_INVALID: ' + record.id));
});

test('库约束：需要关注的阶段只占用原会话；打开旧库时原地替换派发约束', async t => {
  const path = await fileStore(t);
  const store = openPlanStore(path);
  const attention = plan({ cwd: '/a', stages: [stage({ executionState: 'needs_attention' })] });
  const other = plan({ cwd: '/b' });
  store.commit(attention); store.commit(other);
  const parallel = store.load(other.id);
  parallel.stages[0].executionState = 'submitting'; bump(parallel);
  store.commit(parallel);
  store.close();
  // 模拟 0.7.0 之前的库：派发约束把 needs_attention 也算作占用全局通道。
  const db = new DatabaseSync(path);
  const current = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'stages_dispatch_guard'").get().sql;
  assert.ok(current.includes('session_id = NEW.session_id'));
  const legacy = current.replace(' AND session_id = NEW.session_id', '');
  db.exec('DROP TRIGGER stages_dispatch_guard'); db.exec(legacy);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  db.close();
  const reopened = openPlanStore(path);
  reopened.close();
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'stages_dispatch_guard'").get().sql, current);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, version, '只替换触发器，不升版本号');
    assert.equal(check.prepare('SELECT count(*) AS count FROM plans').get().count, 2);
  } finally { check.close(); }
});

test('计划清单骨架：未结束按创建顺序，已结束按最后更新倒序并受条数约束，可按线程过滤；目录去重', () => {
  const store = openPlanStore(':memory:');
  const settled = () => [stage({ executionState: 'passed', reviewState: 'passed' })];
  const threadA = randomUUID(); const threadB = randomUUID();
  // 创建得最早却最后更新：应排在已结束的最前面。
  const revisited = plan({ codexThreadId: threadA, cwd: '/a', updatedAt: '2026-01-03T00:00:00.000Z', stages: settled() });
  const later = plan({ codexThreadId: threadB, cwd: '/b', updatedAt: '2026-01-02T00:00:00.000Z', stages: settled() });
  const unowned = plan({ cwd: '/a', updatedAt: '2026-01-01T00:00:00.000Z', stages: settled() });
  const running = plan({ codexThreadId: threadA, cwd: '/c' });
  for (const record of [revisited, later, unowned, running]) store.commit(record);
  assert.deepEqual(store.planRoster({ finishedLimit: 5 }), { unfinishedIds: [running.id], recentFinishedIds: [revisited.id, later.id, unowned.id], finishedCount: 3 });
  assert.deepEqual(store.planRoster({ finishedLimit: 1 }).recentFinishedIds, [revisited.id]);
  assert.deepEqual(store.planRoster({ finishedLimit: 0 }), { unfinishedIds: [running.id], recentFinishedIds: [], finishedCount: 3 });
  assert.deepEqual(store.planRoster({ codexThreadId: threadA, finishedLimit: 5 }), { unfinishedIds: [running.id], recentFinishedIds: [revisited.id], finishedCount: 1 });
  assert.deepEqual(store.planRoster({ codexThreadId: threadB, finishedLimit: 5 }), { unfinishedIds: [], recentFinishedIds: [later.id], finishedCount: 1 });
  assert.deepEqual(store.planWorkingDirectories().sort(), ['/a', '/b', '/c']);
  store.close();
});
