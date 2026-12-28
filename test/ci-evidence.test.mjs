import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvidence, nativeSuites } from '../scripts/ci-evidence.mjs';
import { localModel } from './local-model.mjs';

const expected = { revision: 'fixture', fingerprint: 'test-src', digest: 'test-pkg', hostVersion: 'test-host', files: 2 };

// 仅在内存中构造样本，绝不向正式报告目录写入替身平台的通过记录。
function sampleReports() {
  const reports = {};
  for (const platform of ['darwin', 'win32']) {
    const run = { commit: expected.revision, platform };
    reports['unit-' + platform] = { ...run, files: 2, missing: [], casesSha256: 'a'.repeat(64),
      counts: { tests: 3, passed: 3, failed: 0, skipped: 0, cancelled: 0, todo: 0 } };
    reports['dsh-' + platform] = { ...run, sourceFingerprint: expected.fingerprint, archiveSha256: expected.digest,
      host: expected.hostVersion, profile: 'web', model: 'loopback',
      cases: [{ distribution: 'source', modelRequests: 1, completed: true, restored: true },
        { distribution: 'release', modelRequests: 1, completed: true, restored: true, nativeSuites: [...nativeSuites] }] };
  }
  return reports;
}

test('汇总检查要求同一提交、同一批测试和同一候选包，任一平台缺失都不能放行', () => {
  assert.equal(verifyEvidence(sampleReports(), expected), 3);
  for (const change of [
    reports => { delete reports['dsh-win32']; },
    reports => { reports['unit-win32'].casesSha256 = 'b'.repeat(64); },
    reports => { reports['unit-darwin'].counts.skipped = 1; },
    reports => { reports['unit-win32'].missing.push('regression.test.mjs'); },
    reports => { reports['unit-win32'].commit = 'stale'; },
    reports => { reports['dsh-darwin'].archiveSha256 = 'other'; },
    reports => { reports['dsh-win32'].cases.pop(); },
    reports => { reports['dsh-win32'].cases[1].nativeSuites.pop(); },
    reports => { reports['dsh-darwin'].cases[0].modelRequests = 0; },
    reports => { reports['dsh-darwin'].cases[1].modelRequests = 2; },
    reports => { reports['dsh-win32'].cases[0].restored = false; },
    reports => { reports['dsh-win32'].cases[0].completed = false; },
  ]) {
    const reports = sampleReports();
    change(reports);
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
