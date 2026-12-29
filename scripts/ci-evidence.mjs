import assert from 'node:assert/strict';

export const nativeSuites = ['native-compatibility', 'native-model-route', 'native-policy', 'native-workspace-recovery', 'host-preflight'];

// 单测和集成作业使用不同的干净检出，报告必须对应同一提交和同一份候选包。
export function verifyEvidence(reports, expected) {
  const unit = reports['unit-linux'];
  const host = reports['dsh-linux'];
  for (const [name, report] of [['unit-linux', unit], ['dsh-linux', host]]) {
    assert(report, '缺少验收报告 ' + name);
    assert.equal(report.platform, 'linux', '报告平台不符 ' + name);
    assert.equal(report.commit, expected.revision, '报告提交不符 ' + name);
  }

  assert.equal(unit.files, expected.files);
  assert.deepEqual(unit.missing, []);
  assert(Number.isSafeInteger(unit.counts.tests) && unit.counts.tests >= expected.files && unit.counts.tests > 0);
  assert.equal(unit.counts.passed, unit.counts.tests);
  for (const key of ['failed', 'cancelled', 'skipped', 'todo']) assert.equal(unit.counts[key], 0);
  assert.match(unit.casesSha256, /^[a-f0-9]{64}$/);
  if (expected.unitRun) {
    assert.equal(unit.counts.tests, expected.unitRun.tests, '报告与单测作业的用例数不符');
    assert.equal(unit.casesSha256, expected.unitRun.casesSha256, '报告与单测作业的用例清单不符');
  }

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
    if (item.distribution === 'source') {
      assert.deepEqual(item.registry, { from: '0.0.0', to: expected.version, listed: true, damagedRejected: true,
        incompatibleBlocked: true, downgradeBlocked: true, archiveSha256: expected.digest }, '缺少注册表升级验收或候选包不一致');
    }
  }
  return unit.counts.tests;
}
