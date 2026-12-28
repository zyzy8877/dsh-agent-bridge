import { readFile, writeFile, rename, access, mkdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { assertHarnessStopped, backupProfile, restorePluginPackage, installSnapshotName, installRestoredCode } from './profile-backup.mjs';
import { renderBridgePatch } from './profile-patch.mjs';
import { protectUpgradeFiles, preserveProfileRegistration, bridgeStorageFiles, readOptionalFile, readProfileLocations, lockWithoutBridge } from './upgrade-preservation.mjs';
import { cliExecutable, dshHome, hostRequire } from './host-location.mjs';
import { verifyBindingRegression } from './binding-regression.mjs';

const run = promisify(execFile);
const [archiveArgument, ...roots] = process.argv.slice(2);
if (!archiveArgument || roots.length === 0) throw new Error('Usage: install.mjs <package.tgz> <allowed-workspace-root> [...]');
const archive = resolve(archiveArgument);
const expectedBuild = JSON.parse(await readFile(new URL('../dist/build-info.json', import.meta.url), 'utf8'));
const bridgePackage = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const allowedRoots = roots.map(root => resolve(root));
await assertHarnessStopped();
await access(archive);
for (const root of allowedRoots) await access(root);
// 与宿主加载插件时用同一个准入函数：宿主版本不在 engines.dsh 声明的范围内时，装上也不会被加载。
const admissionRejection = hostRequire()('@deepseek-ai/dsh-app-boot').evaluatePluginCompatibility(bridgePackage);
if (admissionRejection) {
  throw new Error('当前 Harness ' + admissionRejection.runtimeVersion + ' 不在插件声明的范围内：' + JSON.stringify(admissionRejection.requirements));
}
const locations = await readProfileLocations();
const { profile, codexConfig, originalPatch } = locations;
const patchPath = profile + '/cordis.patch.yml';
const manifestPath = join(profile, 'package.json');
const lockPath = join(profile, 'pnpm-lock.yaml');
const patch = originalPatch?.toString('utf8') ?? '';
const originalLock = await readOptionalFile(lockPath);
const originalManifest = await readFile(manifestPath, 'utf8');
const beforeInstall = JSON.parse(originalManifest);
const upgrading = Boolean(beforeInstall.dependencies?.['dsh-codex-bridge']);
if (upgrading && !patch.includes('# BEGIN CODEX HARNESS BRIDGE')) {
  throw new Error('UPGRADE_CONFIG_MISSING: 升级不补建配置；先由用户明确决定配置修复');
}
const updatedPatch = renderBridgePatch(patch, allowedRoots);
const verifyProtectedFiles = await protectUpgradeFiles([
  ...(upgrading ? [patchPath] : []), codexConfig,
  ...bridgeStorageFiles(dshHome, locations),
]);
// 必需回归在任何安装写入之前执行；测试失败不能通过重写配置或换绑会话规避。
const bindingRegression = await verifyBindingRegression();
const backupRoot = join(homedir(), 'Documents/backup/dsh-codex-bridge');
export const backup = join(backupRoot, installSnapshotName());
await backupProfile(locations, backup);
await writeFile(join(backup, 'binding-regression.json'), JSON.stringify(bindingRegression, null, 2) + '\n', { mode: 0o600 });
// 宿主包管理器会缓存 file: 路径；相同版本的修正包必须使用不可变的内容地址。
const archiveBytes = await readFile(archive);
const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex');
const packageStore = join(profile, '.codex-bridge-packages');
await mkdir(packageStore, { recursive: true, mode: 0o700 });
const immutableArchive = join(packageStore, archiveDigest + '.tgz');
try { await writeFile(immutableArchive, archiveBytes, { flag: 'wx', mode: 0o600 }); }
catch (fault) {
  if (fault.code !== 'EEXIST') throw fault;
  if (createHash('sha256').update(await readFile(immutableArchive)).digest('hex') !== archiveDigest) throw new Error('已暂存安装包的内容指纹不匹配，保持原文件并停止安装');
}
// 等待回归、CLI 和临时文件落盘时均可能发生外部编辑。按当时应有的原文比较，不能只看版本。
async function verifyRegistration(manifest, lock, expectedPatch) {
  if (!isDeepStrictEqual(await readOptionalFile(lockPath), lock)
    || !isDeepStrictEqual(await readOptionalFile(patchPath), expectedPatch)
    || await readFile(manifestPath, 'utf8') !== manifest) {
    throw Object.assign(new Error('UPGRADE_CONFIG_CHANGED: 登记、锁文件或补丁发生并发修改，保留安装现场：' + backup), { code: 'UPGRADE_CONFIG_CHANGED' });
  }
}
async function atomicWrite(filename, contents, verify) {
  const temporary = filename + '.codex-bridge-' + process.pid;
  await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
  try {
    await verify();
    await rename(temporary, filename);
  } catch (fault) {
    await unlink(temporary);
    throw fault;
  }
}
const beginPatch = '# BEGIN CODEX HARNESS BRIDGE';
const originalCodex = await readFile(codexConfig, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
if (!upgrading && originalCodex.includes('[mcp_servers.harness_desktop]') && !originalCodex.includes(beginPatch)) {
  throw new Error('Existing unowned harness_desktop MCP configuration; choose another name before installing');
}
await verifyProtectedFiles();
await assertHarnessStopped();
let patchWritten = false;
// 安装器摘除插件登记后写下的清单原文；内置命令行开始运行后清空，那之后磁盘上的登记不再只是这一处改动。
let detachedManifest = null;
try {
  let pendingManifest = originalManifest;
  if (beforeInstall.dsh?.profile?.bundles?.includes('dsh-codex-bridge')) {
    const detached = structuredClone(beforeInstall);
    detached.dsh.profile.bundles = detached.dsh.profile.bundles.filter(name => name !== 'dsh-codex-bridge');
    pendingManifest = JSON.stringify(detached, null, 2) + '\n';
    await atomicWrite(manifestPath, pendingManifest, () => verifyRegistration(originalManifest, originalLock, originalPatch));
    detachedManifest = pendingManifest;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  await verifyRegistration(pendingManifest, originalLock, originalPatch);
  detachedManifest = null;
  await run(cliExecutable, ['plugin', '--profile', 'desktop', 'add', '--ignore-scripts', '--save-exact', immutableArchive], { maxBuffer: 1024 * 1024 });
  const cliManifest = await readFile(manifestPath, 'utf8');
  const cliLock = await readOptionalFile(lockPath);
  if ((originalLock || upgrading) && lockWithoutBridge(cliLock) !== lockWithoutBridge(originalLock)) {
    throw new Error('锁文件含其他变化，保留当前安装现场');
  }
  const manifest = preserveProfileRegistration(beforeInstall, JSON.parse(cliManifest));
  const installedBundle = await readFile(join(profile, 'node_modules/dsh-codex-bridge/dist/index.js'));
  if (createHash('sha256').update(installedBundle).digest('hex') !== expectedBuild.bundleSha256) throw new Error('已安装插件与目标构建指纹不匹配，不能启动为已验证版本；请检查本次备份并修复安装');
  const installedRegression = await readFile(join(profile, 'node_modules/dsh-codex-bridge/dist/isolated-first-binding.mjs'));
  if (createHash('sha256').update(installedRegression).digest('hex') !== expectedBuild.regressionBundleSha256) throw new Error('已安装的固定回归文件指纹不匹配，停止升级核验');
  const installedNativePolicy = await readFile(join(profile, 'node_modules/dsh-codex-bridge/dist/native-policy.mjs'));
  if (createHash('sha256').update(installedNativePolicy).digest('hex') !== expectedBuild.nativePolicySha256) throw new Error('安装的原生权限回归文件指纹不匹配');
  if (!upgrading && updatedPatch !== patch) {
    await atomicWrite(patchPath, updatedPatch, () => verifyRegistration(cliManifest, cliLock, originalPatch));
    patchWritten = true;
  }
  if (!upgrading) {
    manifest.dsh ??= {};
    manifest.dsh.profile ??= {};
    manifest.dsh.profile.bundles ??= [];
    if (!manifest.dsh.profile.bundles.includes('dsh-codex-bridge')) manifest.dsh.profile.bundles.push('dsh-codex-bridge');
  }
  const finalPatch = patchWritten ? Buffer.from(updatedPatch) : originalPatch;
  const finalManifest = JSON.stringify(manifest, null, 2) + '\n';
  await atomicWrite(manifestPath, finalManifest, () => verifyRegistration(cliManifest, cliLock, finalPatch));
  await verifyProtectedFiles();
  await verifyRegistration(finalManifest, cliLock, finalPatch);
} catch (installFault) {
  if (installFault.code === 'UPGRADE_CONFIG_CHANGED') {
    // 并发修改时不自动恢复，以免覆盖别人的改动。唯一的例外是安装器自己刚摘掉的插件登记：
    // 清单仍是安装器写的那一份时写回原文，否则插件会一直停在未登记的状态。
    if (detachedManifest !== null) {
      const stillDetached = async () => { if (await readFile(manifestPath, 'utf8') !== detachedManifest) throw new Error('登记清单已被改动'); };
      const reattached = await atomicWrite(manifestPath, originalManifest, stillDetached).then(() => true, () => false);
      installFault.message += reattached ? '。安装器摘除的插件登记已写回，其余文件未改动'
        : '。安装器摘除了插件登记且未能写回：请核对 ' + manifestPath + ' 的 dsh.profile.bundles';
    }
    throw installFault;
  }
  try {
    await assertHarnessStopped();
    if (patchWritten) {
      const verifyPatch = async () => {
        if (await readFile(patchPath, 'utf8') !== updatedPatch) throw new Error('本次写入的补丁又发生变化');
      };
      if (originalPatch) await atomicWrite(patchPath, originalPatch, verifyPatch);
      else { await verifyPatch(); await unlink(patchPath); }
    }
    await verifyProtectedFiles();
    const restored = await restorePluginPackage(profile, backup, beforeInstall);
    await verifyRegistration(originalManifest, originalLock, originalPatch);
    await verifyProtectedFiles();
    if (restored.displaced) console.error('失败构建另存于 ' + restored.displaced);
  } catch (restoreFault) {
    throw new Error(installFault.message + '。安装恢复未确认：' + restoreFault.message + '。备份位于 ' + backup, { cause: installFault });
  }
  throw Object.assign(new Error(installFault.message + '。已核实恢复安装前状态，备份位于 ' + backup, { cause: installFault }), { code: installRestoredCode });
}
