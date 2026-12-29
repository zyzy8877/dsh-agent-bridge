import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvidence, nativeSuites } from '../scripts/ci-evidence.mjs';
import { localModel } from './local-model.mjs';

const expected = {
  revision: 'fixture', fingerprint: 'test-src', digest: 'test-pkg', version: '0.4.0', hostVersion: 'test-host', files: 2,
  unitRun: { tests: 3, casesSha256: 'a'.repeat(64) },
};

// 只用内存样本测试汇总规则，不向正式报告目录写入模拟的 Linux 报告。
function sampleReports() {
  const run = { commit: expected.revision, platform: 'linux' };
  return {
    'unit-linux': { ...run, files: 2, missing: [], casesSha256: expected.unitRun.casesSha256,
      counts: { tests: 3, passed: 3, failed: 0, skipped: 0, cancelled: 0, todo: 0 } },
    'dsh-linux': { ...run, sourceFingerprint: expected.fingerprint, archiveSha256: expected.digest,
      host: expected.hostVersion, profile: 'web', model: 'loopback',
      cases: [{ distribution: 'source', modelRequests: 1, completed: true, restored: true,
        registry: { from: '0.0.0', to: expected.version, listed: true, damagedRejected: true,
          incompatibleBlocked: true, downgradeBlocked: true, archiveSha256: expected.digest } },
        { distribution: 'release', modelRequests: 1, completed: true, restored: true, nativeSuites: [...nativeSuites] }] },
  };
}

test('同一提交的 Ubuntu 单测和真实 DSH 报告即可独立完成汇总', () => {
  assert.equal(verifyEvidence(sampleReports(), expected), 3);
});

test('拒绝缺失、错平台和旧提交的报告', () => {
  for (const name of ['unit-linux', 'dsh-linux']) {
    const reports = sampleReports();
    delete reports[name];
    assert.throws(() => verifyEvidence(reports, expected), /缺少验收报告/);
    for (const mismatch of [{ platform: 'darwin' }, { platform: 'win32' }, { commit: 'stale' }]) {
      const stale = sampleReports();
      Object.assign(stale[name], mismatch);
      assert.throws(() => verifyEvidence(stale, expected), assert.AssertionError);
    }
  }
});

test('拒绝漏测、跳过、未通过和与单测作业不一致的清单', () => {
  for (const change of [
    unit => { unit.files--; },
    unit => { unit.missing.push('regression.test.mjs'); },
    unit => { unit.casesSha256 = 'wrong'; },
    unit => { unit.casesSha256 = 'b'.repeat(64); },
    unit => { unit.counts.passed--; },
    unit => { unit.counts.tests = unit.counts.passed = 0; },
    unit => { unit.counts.tests = unit.counts.passed = 2; },
    ...['failed', 'skipped', 'cancelled', 'todo'].map(key => unit => { unit.counts[key] = 1; }),
  ]) {
    const reports = sampleReports();
    change(reports['unit-linux']);
    assert.throws(() => verifyEvidence(reports, expected), assert.AssertionError);
  }
});

test('真实 DSH 必须验证同一候选包、两种安装来源、一次派发、终审及重启', () => {
  for (const change of [
    host => { host.sourceFingerprint = 'other'; },
    host => { host.archiveSha256 = 'other'; },
    host => { host.host = 'other'; },
    host => { host.profile = 'other'; },
    host => { host.model = 'other'; },
    host => { host.cases.pop(); },
    host => { host.cases[1].distribution = 'source'; },
    host => { host.cases[1].nativeSuites.pop(); },
    host => { delete host.cases[0].registry; },
    host => { host.cases[0].registry.archiveSha256 = 'another'; },
    host => { host.cases[0].registry.damagedRejected = false; },
    host => { host.cases[0].modelRequests = 0; },
    host => { host.cases[1].modelRequests = 2; },
    host => { host.cases[0].restored = false; },
    host => { host.cases[1].completed = false; },
  ]) {
    const reports = sampleReports();
    change(reports['dsh-linux']);
    assert.throws(() => verifyEvidence(reports, expected), assert.AssertionError);
  }
});

test('本地模型拒绝无效凭据，标题请求不能充当本次模型派发证据', async t => {
  const model = await localModel();
  t.after(model.close);
  const send = (key, text) => fetch(model.url + '/v1/messages', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, model: 'test', messages: [{ role: 'user', content: text }] }),
  });
  assert.equal((await send('invalid', model.marker)).status, 403);
  assert(!(await (await send(model.key, 'title')).text()).includes(model.answer));
  assert.equal(model.counts.matched, 0);
  const answer = await (await send(model.key, model.marker)).text();
  assert(answer.includes(model.answer) && answer.includes('message_stop'));
  assert.deepEqual(model.counts, { accepted: 2, matched: 1, rejected: 1 });
});
