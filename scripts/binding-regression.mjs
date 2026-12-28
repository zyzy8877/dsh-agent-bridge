import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { protectRegressionFiles } from './upgrade-preservation.mjs';
import { relaunchInHostRuntime } from './host-runtime.mjs';
import { appExecutable, hostRuntimeEnv } from './host-location.mjs';

const execute = promisify(execFile);

async function verifiedRegressionFiles() {
  const build = JSON.parse(await readFile(new URL('../dist/build-info.json', import.meta.url), 'utf8'));
  const entry = new URL('../dist/isolated-first-binding.mjs', import.meta.url);
  const regressionBytes = await readFile(entry);
  assert.equal(createHash('sha256').update(regressionBytes).digest('hex'), build.regressionBundleSha256,
    '隔离测试构建指纹不匹配，不能作为升级验收证据');
  const nativePolicyEntry = new URL('../dist/native-policy.mjs', import.meta.url);
  assert.equal(createHash('sha256').update(await readFile(nativePolicyEntry)).digest('hex'), build.nativePolicySha256,
    '原生代理权限测试构建指纹不匹配，停止升级');
  return { build, entry, nativePolicyEntry };
}

export async function verifyBindingRegression() {
  const { build, entry, nativePolicyEntry } = await verifiedRegressionFiles();
  const { verifyProtectedFiles, protectedFileCount } = await protectRegressionFiles();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-isolated-naming-')));
  const phases = [];
  try {
    // 使用宿主真实 AgentRegistry；只创建内存中的虚拟 Agent，避免旧接口替身掩盖生命周期回归。
    await execute(appExecutable, [fileURLToPath(nativePolicyEntry)], {
      env: hostRuntimeEnv, timeout: 30000, maxBuffer: 128 * 1024,
    });
    for (const phase of ['create', 'restart', 'restart-again']) {
      // 使用正式 Electron Node 运行器；不替换 HOME/CODEX_THREAD_ID，不加载桌面 profile。
      await execute(appExecutable, [fileURLToPath(entry), root, phase], {
        env: hostRuntimeEnv, timeout: 30000, maxBuffer: 128 * 1024,
      });
      phases.push(JSON.parse(await readFile(join(root, phase + '-verification.json'), 'utf8')));
    }
    assert.equal(new Set(phases.map(phase => phase.pid)).size, 3, '必须真实启动三个独立进程');
    assert.equal(new Set(phases.map(phase => phase.persistenceDigest)).size, 1, '重启重放不得改写绑定');
    assert.ok(phases.every(phase => phase.passed && phase.realHarnessSessionCreations === 0 && phase.modelCalls === 0));
    assert.ok(phases.slice(1).every(phase => phase.creations === 0 && phase.renames === 0));
    await verifyProtectedFiles();
    return { passed: true, version: build.version, buildFingerprint: build.sourceFingerprint,
      regressionBundleSha256: build.regressionBundleSha256, phases, protectedFileCount,
      configurationUnchanged: true, nativeAgentLifecycleVerified: true, nativePolicySha256: build.nativePolicySha256,
      realSessionCreations: 0, modelCalls: 0, desktopRestarted: false };
  } finally {
    // 只清理本次生成的临时目录；配置差异保留现场并使回归失败，不自动覆盖。
    await rm(root, { recursive: true });
    await verifyProtectedFiles();
  }
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 缺件或损坏的安装包应在尝试启动桌面运行时前被拒绝。子进程使用前仍须核对文件。
  if (!process.versions.electron) {
    await verifiedRegressionFiles();
    relaunchInHostRuntime();
  }
  console.log(JSON.stringify(await verifyBindingRegression(), null, 2));
}
