import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { protectRegressionFiles } from './upgrade-preservation.mjs';
import { relaunchInHostRuntime } from './host-runtime.mjs';
import { appExecutable, hostRuntimeEnv } from './host-location.mjs';
import { verifyBindingRegression } from './binding-regression.mjs';

const execute = promisify(execFile);

export async function verifyInstallerFailureRegression() {
  const entry = new URL('../test/installer-fault-injection.mjs', import.meta.url);
  const { verifyProtectedFiles } = await protectRegressionFiles();
  const root = await mkdtemp(join(tmpdir(), 'dsh-upgrade-regression-'));
  try {
    const reportPath = join(root, 'failure-verification.json');
    await execute(appExecutable, [fileURLToPath(entry), reportPath], {
      env: hostRuntimeEnv, timeout: 180000, maxBuffer: 256 * 1024,
    });
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.equal(report.passed, true);
    assert.deepEqual(report.scenarios.map(scenario=>scenario.fault), ['missing-bundle','wrong-digest','restart-assertion',
      'successful-gate-control','partial-package','concurrent-lock','cli-success','cli-success-profile-change','cli-success-lock-change','before-cli-edit','after-detach-lock-edit']);
    assert.ok(report.scenarios.every(scenario=>scenario.passed && (scenario.installerExitCode === 0) === (scenario.fault === 'cli-success')
      && scenario.realPackageManagerCalls === 0 && scenario.realHarnessSessionOperations === 0));
    assert.ok(report.scenarios.slice(0,3).every(scenario=>scenario.packageManagerReached === 0 && scenario.unchangedFixtureEntries > 0));
    assert.ok(report.scenarios.slice(3).every(scenario => scenario.packageManagerReached === (['before-cli-edit', 'after-detach-lock-edit'].includes(scenario.fault) ? 0 : 1)));
    await verifyProtectedFiles();
    return { ...report, configurationUnchanged: true };
  } finally {
    await rm(root, { recursive: true });
    await verifyProtectedFiles();
  }
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  relaunchInHostRuntime();
  console.log(JSON.stringify({ passed: true, binding: await verifyBindingRegression(),
    failure: await verifyInstallerFailureRegression() }, null, 2));
}
