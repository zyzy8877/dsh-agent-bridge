// 只读验证真实请求和目录；使用同一套目录与绑定检查，不提交计划或调用模型。
import { readFile, access, constants } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { submitSchema } from '../src/records.mjs';
import { DatabaseSync } from 'node:sqlite';
import { PlanQueue } from '../src/queue.mjs';
import { openPlanStore } from '../src/plan-store.mjs';

const requestPath = process.argv[2];
if (!requestPath) throw new Error('Usage: node test/dispatch-readiness.mjs <existing-plan-request.json>');
const original = await readFile(requestPath);
const request = submitSchema.parse(JSON.parse(original));
const bindingsPath = join(homedir(), '.dsh/storages/codex_bridge_bindings.json');
const databasePath = join(homedir(), '.dsh/storages/codex_bridge.sqlite');
// 只读连接查询真实状态库；库不存在时视为没有匹配计划，不创建文件。
function matchingPlans() {
  let db;
  try { db = new DatabaseSync(databasePath, { readOnly: true }); }
  catch { return []; }
  try { return db.prepare('SELECT id, revision FROM plans WHERE request_id = ?').all(request.requestId).map(row => ({ ...row })); }
  finally { db.close(); }
}
const registrations = JSON.parse(await readFile(bindingsPath, 'utf8')).registrations;
const binding = registrations.find(entry => entry.codexThreadId === request.codexThreadId);
assert.ok(binding); assert.equal(binding.cwd, request.cwd); assert.equal(binding.state, 'ready');
const matchingBefore = matchingPlans();
const store = openPlanStore(':memory:');
const queue = new PlanQueue({
  store,
  executor: {
    create: () => assert.fail('不能创建会话'), submit: () => assert.fail('不能派发模型任务'),
  },
  allowedRoots: [binding.cwd], sessionBindings: { ready: [binding] }, compatible: true,
});
const started = performance.now();
try {
  const cwd = await queue.authorizedDirectory(request.cwd);
  assert.equal(queue.configuredSession({ codexThreadId: request.codexThreadId, cwd }).sessionId, binding.sessionId);
  await access(cwd, constants.R_OK | constants.X_OK);
} finally {
  await queue.close();
  store.close();
}
const elapsedMs = performance.now() - started;
assert.deepEqual(await readFile(requestPath), original);
assert.deepEqual(JSON.parse(await readFile(bindingsPath, 'utf8')).registrations.find(entry => entry.codexThreadId === request.codexThreadId), binding);
const matchingAfter = matchingPlans();
assert.deepEqual(matchingAfter, matchingBefore);
console.log(JSON.stringify({
  cwd: request.cwd, requestId: request.requestId, requestSha256: createHash('sha256').update(original).digest('hex'),
  codexThreadId: request.codexThreadId, harnessSessionId: binding.sessionId, bindingState: binding.state,
  requestSchemaValid: true, preparationElapsedMs: elapsedMs, workspaceFileScans: 0,
  plansSubmitted: 0, matchingPlanCount: matchingAfter.length, modelDispatches: 0,
  requestAndBindingUnchanged: true,
  verificationBoundary: '真实目录只读访问及生产代码中的目录和绑定检查。未运行宿主写入探针或实际派发。',
}, null, 2));
