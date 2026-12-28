import assert from 'node:assert/strict';

export const nativeSuites = ['native-compatibility', 'native-model-route', 'native-policy', 'native-workspace-recovery', 'host-preflight'];

// 报告来自不同作业，按当前检出的源码、实际包字节和用例集合核对，防止旧产物混入。
export function verifyEvidence(reports, expected) {
  let reference;
  for (const platform of ['darwin', 'win32']) {
    const unit = reports['unit-' + platform];
    const host = reports['dsh-' + platform];
    for (const entry of [unit, host]) {
      assert(entry, '缺少验收报告 ' + platform);
      assert.equal(entry.platform, platform);
      assert.equal(entry.commit, expected.revision);
    }
    assert.equal(unit.files, expected.files);
    assert.deepEqual(unit.missing, []);
    assert(unit.counts.tests > 0 && unit.counts.passed === unit.counts.tests);
    for (const key of ['failed', 'cancelled', 'skipped', 'todo']) assert.equal(unit.counts[key], 0);
    assert.match(unit.casesSha256, /^[a-f0-9]{64}$/);
    reference ??= unit;
    assert.equal(unit.casesSha256, reference.casesSha256, '两平台实际用例清单不一致');
    assert.equal(unit.counts.tests, reference.counts.tests);
    assert.equal(host.sourceFingerprint, expected.fingerprint);
    assert.equal(host.archiveSha256, expected.digest);
    assert.equal(host.host, expected.hostVersion);
    assert.equal(host.profile, 'web');
    assert.equal(host.model, 'loopback');
    assert.deepEqual(host.cases.map(item => item.distribution).sort(), ['release', 'source']);
    for (const item of host.cases) {
      assert.equal(item.modelRequests, 1);
      assert.equal(item.completed, true);
      assert.equal(item.restored, true);
      if (item.distribution === 'release') assert.deepEqual(item.nativeSuites, nativeSuites);
    }
  }
  return reference.counts.tests;
}
