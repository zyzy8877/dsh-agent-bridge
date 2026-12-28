import test from 'node:test';
import { restrictTestDirectory } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, open, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { testQueue, planRequest, refresh, reviewRequest } from './fixtures.mjs';
import { submitSchema } from '../src/records.mjs';

test('大文件和不可枚举子目录不阻碍派发、续跑、审查记录或状态查询', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-no-audit-')));
  const protectedDirectory = join(cwd, 'original-material');
  await mkdir(protectedDirectory);
  const restore = await restrictTestDirectory(protectedDirectory, 'no-list');
  const large = await open(join(cwd, 'existing-large.bin'), 'w');
  await large.truncate(256 * 1024 * 1024); await large.close();
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await restore(); await rm(cwd, { recursive: true }); });
  const request = submitSchema.parse({ ...planRequest(cwd, 1),
    contract: { objective: '记录Codex按任务范围作出的验收', criteria: [{ id: 'done', description: 'Codex完成独立检查' }], permissionCeiling: 'workspace-write', writePaths: ['output.txt'] },
    stages: [{ title: '任务', instructions: '按任务范围执行', acceptance: 'Codex独立验收', access: 'workspace-write', writePaths: ['output.txt'] }],
  });
  const plan = await queue.submit(request); const stage = plan.stages[0];
  assert.equal(stage.baseline, undefined);
  assert.equal((await queue.submit(request)).id, plan.id);
  assert.equal(executor.submissions.length, 1);
  executor.finish(stage.sessionId, 'max-tokens'); await refresh(queue);
  const interrupted = await queue.inspect(plan.id);
  assert.equal(interrupted.stages[0].executionState, 'interrupted');
  assert.deepEqual(interrupted.latestCheckpoint.artifacts, []);
  await queue.followup({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '继续原会话' });
  executor.finish(stage.sessionId); await refresh(queue);
  const proof = { id: 'codex-review', kind: 'observation', verifiedBy: 'codex', summary: '测试中的Codex审查记录',
    artifacts: [{ path: 'original-material/not-opened.bin', sha256: 'a'.repeat(64) }], sources: [], assertions: [{ expected: '任务范围已核查', observed: '由Codex提供核查记录' }] };
  await queue.review({ ...reviewRequest(queue.get(plan.id)), evidenceItems: [proof] });
  const reviewed = await queue.reviewPlan({ planId: plan.id, requestId: randomUUID(), expectedRevision: queue.get(plan.id).revision,
    verdict: 'pass', evidence: '记录Codex独立验收', criteria: [{ criterionId: 'done', verdict: 'pass', evidenceIds: [proof.id], explanation: 'Codex确认' }],
    evidenceItems: [proof], backgroundDisposition: '无后台工作', limitations: [] });
  assert.equal(reviewed.completion, 'completed');
  assert.equal(reviewed.fileAudit.owner, 'codex');
  assert.equal(reviewed.fileAudit.automaticWorkspaceScan, false);
  assert.equal(reviewed.fileAudit.evidenceFreshness, 'not-rechecked');
  assert.equal(reviewed.workspaceChanges, null);
  assert.equal(reviewed.stages[0].settledSnapshot, undefined);
  assert.equal(executor.sessions.size, 1);
});

test('超过旧文件数上限的工作区不再按数量拒绝派发', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-many-files-')));
  const { queue, executor } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true }); });
  for (let start = 0; start < 20001; start += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 20001 - start) }, (_, index) => writeFile(join(cwd, 'existing-' + (start + index)), '')));
  }
  const request = submitSchema.parse({ ...planRequest(cwd, 1), contract: { objective: '大目录派发', criteria: [{ id: 'done', description: '完成' }], permissionCeiling: 'read-only', writePaths: [] },
    stages: [{ title: '只读任务', instructions: '执行指定只读任务', acceptance: 'Codex核对', access: 'read-only' }] });
  const plan = await queue.submit(request);
  assert.equal(plan.stages[0].executionState, 'running');
  assert.equal(plan.stages[0].baseline, undefined);
  assert.equal(executor.submissions.length, 1);
});

test('旧快照保留为历史，恢复与查询不会重算或覆盖它', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-legacy-audit-')));
  const { queue, executor, store } = testQueue(cwd);
  t.after(async () => { await queue.close(); await rm(cwd, { recursive: true }); });
  const plan = await queue.submit(planRequest(cwd, 1)); const stage = plan.stages[0];
  executor.finish(stage.sessionId); await refresh(queue);
  const stored = queue.get(plan.id);
  const historical = { capturedAt: '2026-10-01T00:00:00Z', files: { 'no-longer-present': 'b'.repeat(64) }, modes: { 'no-longer-present': 0o600 }, excludedDirectories: ['.git', 'node_modules'] };
  stored.stages[0].baseline = historical; stored.stages[0].settledSnapshot = historical;
  store.commit(stored);
  const resumed = await queue.followup({ planId: plan.id, stageId: stage.id, requestId: randomUUID(), instructions: '继续原会话' });
  assert.deepEqual(resumed.stages[0].baseline, historical);
  assert.deepEqual(resumed.stages[0].settledSnapshot, historical);
  const inspected = await queue.inspect(plan.id);
  assert.equal(inspected.fileAudit.evidenceFreshness, 'not-rechecked');
  assert.equal(inspected.staleEvidenceIds, null);
  assert.equal(inspected.stages[0].sessionId, stage.sessionId);
});
