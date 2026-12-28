import test from 'node:test';
import { assertPrivatePath } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, stat, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { DiagnosticJournal } from '../src/diagnostics.mjs';
import { PlanQueue } from '../src/queue.mjs';
import { testStore, TestSessions, planRequest, refresh } from './fixtures.mjs';

const snapshot = plans => ({ harness_version: '0.2.1-rc.3', compatible: true, missing_services: [], plans: plans ?? { plan_count: 0, plans: [] } });
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-bridge-logs-'));
  const journal = await new DiagnosticJournal({ directory, pluginVersion: '0.2.0', ...options }).initialize();
  t.after(async () => { await journal.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, journal };
}
async function bundleContents(exported) {
  const bytes = await readFile(exported.path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), exported.sha256);
  return JSON.parse(gunzipSync(bytes).toString());
}

test('metadata logs and gzip export exclude secrets, prompts, error text and raw paths', async t => {
  const { directory, journal } = await fixture(t);
  const secret = 'SENSITIVE_SENTINEL_DO_NOT_EXPORT';
  const fault = new Error(secret);
  fault.code = 'EACCES';
  fault.stack = 'Error: ' + secret + '\n    at invoke (/Users/private-' + secret + '/queue.mjs:51:9)';
  const planId = randomUUID();
  journal.record('ERROR', 'stage.dispatch.failed', {
    plan_id: planId, stage_id: randomUUID(), request_id: randomUUID(), fault,
    token: secret, prompt: secret, cwd: '/Users/' + secret, response: secret, tool_arguments: secret,
  });
  await journal.flush();
  const raw = await readFile(join(directory, 'bridge.jsonl'), 'utf8');
  assert.equal(raw.includes(secret), false);
  const entry = JSON.parse(raw);
  assert.equal(entry.error_code, 'EACCES');
  assert.deepEqual(entry.error_frames, ['queue.mjs:51:9']);
  const exported = await journal.exportBundle(snapshot(), planId);
  const capture = await bundleContents(exported);
  assert.equal(JSON.stringify(capture).includes(secret), false);
  assert.equal(capture.events[0].plan_id, planId);
  await assertPrivatePath(exported.path, 0o600);
  await assertPrivatePath(directory, 0o700);
});

test('size rotation produces valid gzip and enforces archive count', async t => {
  const { directory, journal } = await fixture(t, { maxFileBytes: 700, retainedArchives: 2 });
  for (let index = 0; index < 30; index += 1) journal.record('INFO', 'mcp.call.completed', { call_id: randomUUID(), tool_name: 'plan_get', duration_ms: index });
  await journal.flush();
  assert.equal(journal.state().available, true);
  const names = await readdir(directory);
  const archives = names.filter(name => name.endsWith('.jsonl.gz'));
  assert.equal(archives.length, 2);
  assert.equal(names.some(name => name.endsWith('.part')), false);
  assert.ok((await stat(join(directory, 'bridge.jsonl'))).size <= 700);
  for (const name of archives) {
    const lines = gunzipSync(await readFile(join(directory, name))).toString().trim().split('\n');
    assert.ok(lines.every(line => JSON.parse(line).event === 'mcp.call.completed'));
  }
});

test('retention removes only owned old files and retains unrelated files', async t => {
  const { directory, journal } = await fixture(t);
  journal.record('INFO', 'plugin.starting');
  await journal.flush();
  const oldArchive = join(directory, 'bridge-2020-01-01T00-00-00-000Z-' + randomUUID() + '.jsonl.gz');
  const unrelated = join(directory, 'user-notes.txt');
  await writeFile(oldArchive, 'old');
  await writeFile(unrelated, 'preserve');
  const oldTime = new Date(Date.now() - 10 * 86400000);
  await utimes(oldArchive, oldTime, oldTime);
  await journal.exportBundle(snapshot());
  await assert.rejects(stat(oldArchive), { code: 'ENOENT' });
  assert.equal(await readFile(unrelated, 'utf8'), 'preserve');
});

test('restart completes interrupted compression and separates a torn active record', async t => {
  const { directory, journal } = await fixture(t);
  journal.record('INFO', 'plugin.starting');
  await journal.flush();
  const validLine = await readFile(join(directory, 'bridge.jsonl'));
  await journal.close();
  const archiveName = 'bridge-2026-10-26T00-00-00-000Z-' + randomUUID() + '.jsonl';
  await writeFile(join(directory, archiveName), validLine);
  await writeFile(join(directory, archiveName + '.gz.part'), 'interrupted');
  await writeFile(join(directory, 'bridge.jsonl'), '{"torn":');
  const reopened = await new DiagnosticJournal({ directory, pluginVersion: '0.2.0' }).initialize();
  t.after(() => reopened.close());
  reopened.record('INFO', 'plugin.ready');
  const capture = await bundleContents(await reopened.exportBundle(snapshot()));
  assert.equal(capture.logging.skipped_records, 1);
  assert.ok(capture.events.some(entry => entry.event === 'plugin.ready'));
  assert.ok(capture.events.some(entry => entry.event === 'plugin.starting'));
  await assert.rejects(stat(join(directory, archiveName)), { code: 'ENOENT' });
  assert.ok((await readdir(directory)).includes(archiveName + '.gz'));
});

test('scoped exports omit other plans, enforce bundle retention and reject corrupt injected fields', async t => {
  const { directory, journal } = await fixture(t, { retainedBundles: 2 });
  const wanted = randomUUID();
  const unrelated = randomUUID();
  journal.record('INFO', 'plugin.ready');
  journal.record('INFO', 'stage.transition', { plan_id: wanted, execution_state: 'running' });
  journal.record('INFO', 'stage.transition', { plan_id: unrelated, execution_state: 'running' });
  await journal.flush();
  const edited = JSON.parse((await readFile(join(directory, 'bridge.jsonl'), 'utf8')).split('\n')[0]);
  edited.token = 'NEVER_EXPORT_THIS';
  edited.error_frames = ['/Users/NEVER_EXPORT_THIS/secret.js:1:1'];
  await writeFile(join(directory, 'bridge.jsonl'), JSON.stringify(edited) + '\n', { flag: 'a' });
  for (let index = 0; index < 3; index += 1) {
    const capture = await bundleContents(await journal.exportBundle(snapshot(), wanted));
    assert.equal(capture.events.some(entry => entry.plan_id === unrelated), false);
    assert.ok(capture.events.some(entry => entry.plan_id === wanted));
    assert.equal(JSON.stringify(capture).includes('NEVER_EXPORT_THIS'), false);
  }
  assert.equal((await readdir(join(directory, 'bundles'))).filter(name => name.endsWith('.json.gz')).length, 2);
});

test('diagnostic write failure does not prevent task submission or completion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-bridge-log-failure-'));
  const blocked = join(root, 'blocked');
  await writeFile(blocked, 'a regular file');
  const notices = [];
  const journal = await new DiagnosticJournal({ directory: blocked, pluginVersion: '0.2.0', onFailure: fault => notices.push(fault) }).initialize();
  const executor = new TestSessions();
  const queue = new PlanQueue({ store: testStore(), executor, allowedRoots: [root], compatible: true, reportFailure() {}, journal });
  t.after(async () => { await queue.close(); await journal.close(); await rm(root, { recursive: true, force: true }); });
  const plan = await queue.submit(planRequest(root, 1));
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  await journal.flush();
  assert.equal(queue.get(plan.id).stages[0].executionState, 'awaiting_review');
  assert.equal(journal.state().available, false);
  assert.ok(journal.state().dropped_events > 0);
  assert.equal(notices.length, 1);
  await assert.rejects(journal.exportBundle(snapshot()), /unavailable/);
});

test('queue diagnostics preserve correlation and omit plan title, instructions and workspace', async t => {
  const { directory, journal } = await fixture(t);
  const executor = new TestSessions();
  const queue = new PlanQueue({ store: testStore(), executor, allowedRoots: [directory], compatible: true, reportFailure() {}, journal });
  t.after(() => queue.close());
  const request = planRequest(directory, 1);
  request.title = 'PRIVATE_PLAN_TITLE';
  request.stages[0].instructions = 'PRIVATE_TASK_BODY';
  const plan = await queue.submit(request);
  executor.finish(plan.stages[0].sessionId);
  await refresh(queue);
  const capture = await bundleContents(await journal.exportBundle(snapshot(queue.diagnosticSnapshot()), plan.id));
  const text = JSON.stringify(capture);
  assert.equal(text.includes('PRIVATE_PLAN_TITLE'), false);
  assert.equal(text.includes('PRIVATE_TASK_BODY'), false);
  assert.equal(text.includes(directory), false);
  assert.ok(capture.events.some(entry => entry.event === 'plan.created' && entry.request_id === request.requestId));
  assert.ok(capture.events.some(entry => entry.event === 'stage.transition' && entry.execution_state === 'awaiting_review'));
  assert.equal(capture.plans.plans[0].stages[0].session_id, plan.stages[0].sessionId);
});

test('corrupt compressed archives are reported without exposing their bytes', async t => {
  const { directory, journal } = await fixture(t);
  journal.record('INFO', 'plugin.ready');
  await journal.flush();
  await writeFile(join(directory, 'bridge-2026-10-26T00-00-00-000Z-' + randomUUID() + '.jsonl.gz'), 'PRIVATE_INVALID_GZIP');
  const capture = await bundleContents(await journal.exportBundle(snapshot()));
  assert.equal(capture.logging.read_failures.length, 1);
  assert.equal(JSON.stringify(capture).includes('PRIVATE_INVALID_GZIP'), false);
});

test('诊断包里的缺失服务按桥接登记的宿主服务过滤；取消前记录不合规的告警会落到日志里', async t => {
  const { directory, journal } = await fixture(t);
  const planId = randomUUID(); const stageId = randomUUID();
  journal.record('WARN', 'stage.cancel.invalid_record', { plan_id: planId, stage_id: stageId });
  await journal.flush();
  const entry = JSON.parse(await readFile(join(directory, 'bridge.jsonl'), 'utf8'));
  assert.equal(entry.event, 'stage.cancel.invalid_record');
  assert.equal(entry.plan_id, planId);
  const exported = await journal.exportBundle({ ...snapshot(), missing_services: ['sandboxPolicy', 'jobs', 'not-a-host-service'] });
  assert.deepEqual((await bundleContents(exported)).runtime.missing_services, ['sandboxPolicy', 'jobs']);
});
