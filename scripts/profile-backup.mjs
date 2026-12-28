import { readFile, writeFile, mkdir, copyFile, cp, rename, chmod, unlink, lstat, readdir, rm } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { capturePluginReferences, lockWithoutBridge, readOptionalFile } from './upgrade-preservation.mjs';
import { bridgePatchConfig } from './profile-patch.mjs';
import { bridgeStoragePaths } from '../src/storage-paths.mjs';
import { sourceFingerprint } from '../src/package-fingerprint.mjs';
import { appExecutable } from './host-location.mjs';

const executeFile = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// 计划状态在 SQLite 库中；WAL 旁路文件与主库必须作为一组备份和恢复。
const databaseLabels = ['codex-bridge-state.sqlite', 'codex-bridge-state.sqlite-wal', 'codex-bridge-state.sqlite-shm'];
// 兼容只指明旧 JSON 文件的调用。新快照记录目标，恢复时只与当前配置比较，绝不把清单当成写入指令。
const accessKeyLabel = 'codex-bridge-access.json';
const stateTargets = ({ storagePath, stateDatabasePath, bindingRegistryPath, workspaceRegistrationPath, accessKeyPath }) => {
  const database = stateDatabasePath ?? join(dirname(storagePath), 'codex_bridge.sqlite');
  return {
    'codex-bridge-state.json': storagePath,
    [accessKeyLabel]: accessKeyPath ?? join(dirname(storagePath), 'codex_bridge_access.json'),
    'codex-bridge-bindings.json': bindingRegistryPath ?? join(dirname(storagePath), 'codex_bridge_bindings.json'),
    'codex-bridge-workspaces.json': workspaceRegistrationPath ?? join(dirname(storagePath), 'codex_bridge_workspaces.json'),
    [databaseLabels[0]]: database, [databaseLabels[1]]: database + '-wal', [databaseLabels[2]]: database + '-shm',
  };
};
const fileTargets = ({ profile, codexConfig, ...storage }) => ({
  'desktop-package.json': join(profile, 'package.json'),
  'desktop-cordis.patch.yml': join(profile, 'cordis.patch.yml'),
  'desktop-pnpm-lock.yaml': join(profile, 'pnpm-lock.yaml'),
  'codex-config.toml': codexConfig,
  ...stateTargets(storage),
});

// 旧版安装器固定备份默认目录。若当时补丁另指自定义库，就不能认定备份覆盖了实际数据。
async function legacyTargets(directory, files) {
  const home = join(homedir(), '.dsh');
  const paths = { profile: join(home, 'profiles/desktop'), codexConfig: join(homedir(), '.codex/config.toml'),
    storagePath: join(home, 'storages/codex_bridge.json') };
  if (files['desktop-cordis.patch.yml']) {
    const config = bridgePatchConfig(await readFile(join(directory, 'desktop-cordis.patch.yml'), 'utf8'));
    if (!isDeepStrictEqual(stateTargets(paths), stateTargets({ ...paths, ...bridgeStoragePaths(home, config) }))) {
      throw new Error('旧快照未覆盖补丁中的自定义路径，保持现状');
    }
  }
  return fileTargets(paths);
}

async function pluginFingerprints(base) {
  const packageBytes = await readFile(join(base, 'package.json'));
  if (JSON.parse(packageBytes).main === 'src/index.mjs') {
    return { package: digest(packageBytes), bundle: sourceFingerprint(base) };
  }
  const buildBytes = await readFile(join(base, 'dist/build-info.json'));
  JSON.parse(buildBytes);
  return { package: digest(packageBytes), build: digest(buildBytes), bundle: digest(await readFile(join(base, 'dist/index.js'))) };
}

export async function assertHarnessStopped() {
  const processes = await executeFile('/bin/ps', ['-axo', 'pid=,command=']);
  const running = processes.stdout.split('\n').some(line => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    return match && Number(match[1]) !== process.pid && match[2].startsWith(appExecutable);
  });
  if (running) throw new Error('请先确认没有活跃会话/作业，再退出 Harness；安装与恢复必须在宿主停止时执行。');
}

export async function backupProfile(locations, destination) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await mkdir(destination, { mode: 0o700 });
  const manifest = { createdAt: new Date().toISOString(), files: {}, plugin: false, targets: fileTargets(locations) };
  for (const [label, source] of Object.entries(manifest.targets)) {
    const contents = await readOptionalFile(source);
    if (label === 'desktop-cordis.patch.yml' && Object.hasOwn(locations, 'originalPatch') && !isDeepStrictEqual(contents, locations.originalPatch)) {
      throw new Error('UPGRADE_CONFIG_CHANGED: 备份前补丁已变更，无法核实状态路径');
    }
    if (!contents) continue;
    await writeFile(join(destination, label), contents, { mode: 0o600 });
    manifest.files[label] = digest(contents);
  }
  const installed = join(locations.profile, 'node_modules/dsh-codex-bridge');
  const entry = await lstat(installed).catch(fault => { if (fault.code !== 'ENOENT') throw fault; });
  if (entry) {
    await cp(installed, join(destination, 'installed-plugin'), { recursive: true, dereference: true });
    manifest.plugin = true;
    manifest.pluginFiles = await pluginFingerprints(join(destination, 'installed-plugin'));
    manifest.pluginBundle = manifest.pluginFiles.bundle;
  }
  await writeFile(join(destination, 'backup-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return verifiedSnapshot(destination);
}

// 安装失败但已核实恢复到安装前状态：安装器以这个错误码抛出，公开入口转成退出码，升级脚本据此判断恢复是否确认。
export const installRestoredCode = 'INSTALL_RESTORED';
export const installRestoredExitCode = 78;

// 安装器每次都写一份完整快照（含插件目录和状态库），只增不减会持续占用空间。
// 快照目录按 ISO 时间戳命名；清理只认这种名字，退版前留下的 before-rollback-* 等其他目录一律不动。
export const installSnapshotName = (at = new Date()) => at.toISOString().replaceAll(':', '-');
const installSnapshotPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/;

async function verifiedSnapshot(directory) {
  const manifest = JSON.parse(await readFile(join(directory, 'backup-manifest.json'), 'utf8'));
  const files = manifest.files;
  if (!files?.['desktop-package.json'] || typeof manifest.plugin !== 'boolean') throw new Error('快照清单不完整');
  if (!files[databaseLabels[0]] && databaseLabels.slice(1).some(label => files[label])) throw new Error('备份状态库缺失');
  for (const [label, expected] of Object.entries(files)) {
    if (basename(label) !== label || digest(await readFile(join(directory, label))) !== expected) throw new Error('备份指纹不匹配：' + label);
  }
  const registration = JSON.parse(await readFile(join(directory, 'desktop-package.json'), 'utf8'));
  if (manifest.plugin) {
    const actual = await pluginFingerprints(join(directory, 'installed-plugin'));
    if (actual.bundle !== manifest.pluginBundle || (manifest.targets && !isDeepStrictEqual(actual, manifest.pluginFiles))) {
      throw new Error('插件备份指纹不匹配');
    }
  } else if (registration.dependencies?.['dsh-codex-bridge']) throw new Error('已登记插件的备份缺失');
  manifest.targets ??= await legacyTargets(directory, files);
  return manifest;
}

export async function pruneInstallSnapshots(root, keep) {
  const candidates = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && installSnapshotPattern.test(entry.name)).map(entry => entry.name).sort();
  const snapshots = [];
  for (const name of candidates) {
    try {
      await verifiedSnapshot(join(root, name));
      snapshots.push(name);
    } catch (fault) {
      console.warn('保留未通过完整性检查的快照，不计入轮换：' + name + '（' + (fault.code ?? fault.name) + '）');
    }
  }
  const removed = snapshots.slice(0, Math.max(0, snapshots.length - keep));
  for (const name of removed) await rm(join(root, name), { recursive: true });
  return removed;
}

// 快照完整性决定能否恢复。首次绑定回归的报告另行决定本次安装能否报成功并触发轮换。
export async function completeInstallation(backup) {
  const binding = JSON.parse(await readFile(join(backup, 'binding-regression.json'), 'utf8'));
  if (binding.passed !== true) throw new Error('安装回归未通过，保留全部快照');
  await verifiedSnapshot(backup);
  try {
    const removed = await pruneInstallSnapshots(dirname(backup), 3);
    if (removed.length) console.log('已清理 ' + removed.length + ' 份较早的安装快照，保留最近 3 份。');
  } catch (fault) {
    console.error('清理较早的安装快照失败（安装已完成，不受影响）：' + fault.message);
  }
}

export async function restoreProfile(locations, backup, preservation) {
  const manifest = await verifiedSnapshot(backup);
  const targets = fileTargets(locations);
  // 早先的安装器不备份远程 key 文件，快照清单里没有这一项；其余路径仍须逐项一致，恢复时不动现有的 key 文件。
  const { [accessKeyLabel]: accessKeyTarget, ...targetsBeforeAccessKeys } = targets;
  if (!isDeepStrictEqual(targets, manifest.targets) && !isDeepStrictEqual(targetsBeforeAccessKeys, manifest.targets)) {
    throw new Error('快照的配置或状态路径与当前配置不同，未覆盖任何文件');
  }
  // 先保存升级后的状态；不删除会话日志、产物或升级后记录，保留再次恢复的可能。
  await backupProfile(locations, preservation);
  // 自定义目录可能已移走或不可写。所有副本均在目标目录准备完成后才开始替换。
  const prepared = [];
  const installed = join(locations.profile, 'node_modules/dsh-codex-bridge');
  const stagedPlugin = installed + '.restore-' + randomUUID();
  try {
    for (const [label, target] of Object.entries(targets)) {
      if (!manifest.files[label]) continue;
      const temporary = target + '.bridge-restore-' + randomUUID();
      prepared.push({ temporary, target });
      await copyFile(join(backup, label), temporary);
      await chmod(temporary, 0o600);
    }
    if (manifest.plugin) await cp(join(backup, 'installed-plugin'), stagedPlugin, { recursive: true });
    for (const { temporary, target } of prepared) await rename(temporary, target);
  } catch (fault) {
    for (const { temporary } of prepared) await rm(temporary, { force: true });
    if (manifest.plugin) await rm(stagedPlugin, { recursive: true, force: true });
    throw fault;
  }
  // 恢复主库时，备份中没有的旁路文件属于当前库；留下会让 SQLite 把新 WAL 套到旧库上。它们已在上面另存。
  if (manifest.files[databaseLabels[0]]) {
    for (const label of databaseLabels.slice(1)) {
      const target = targets[label];
      if (manifest.files[label]) continue;
      try { await unlink(target); } catch (fault) { if (fault.code !== 'ENOENT') throw fault; }
    }
  }
  if (manifest.plugin) {
    try { await rename(installed, join(preservation, 'previous-module-entry')); }
    catch (fault) { if (fault.code !== 'ENOENT') throw fault; }
    await rename(stagedPlugin, installed);
  }
}

export async function restorePluginPackage(profile, backup, registration) {
  const saved = await verifiedSnapshot(backup);
  const manifestPath = join(profile, 'package.json');
  const lockPath = join(profile, 'pnpm-lock.yaml');
  const currentManifest = await readFile(manifestPath);
  const currentLock = await readOptionalFile(lockPath);
  const oldLock = await readOptionalFile(join(backup, 'desktop-pnpm-lock.yaml'));
  if (oldLock && digest(oldLock) !== saved.files['desktop-pnpm-lock.yaml']) throw new Error('备份锁文件指纹不匹配');
  if (lockWithoutBridge(currentLock) !== lockWithoutBridge(oldLock)) throw new Error('锁文件含其他变化，保留当前安装现场');
  const current = JSON.parse(currentManifest);
  if (!isDeepStrictEqual(capturePluginReferences(current), capturePluginReferences(registration))) {
    throw new Error('插件登记含其他变化，保留当前安装现场');
  }
  const installed = join(profile, 'node_modules/dsh-codex-bridge');
  const stamp = randomUUID();
  const staged = installed + '.bridge-restore-' + stamp;
  const displaced = installed + '.bridge-displaced-' + stamp;
  const manifestTemp = manifestPath + '.' + stamp;
  const lockTemp = lockPath + '.' + stamp;
  let targetManifest;
  let present = false;
  try {
    if (saved.plugin) {
      const previous = join(backup, 'installed-plugin');
      if ((await pluginFingerprints(previous)).bundle !== saved.pluginBundle) throw new Error('备份插件指纹不匹配');
      await cp(previous, staged, { recursive: true, dereference: true });
    }
    const priorManifest = await readFile(join(backup, 'desktop-package.json'));
    if (digest(priorManifest) !== saved.files['desktop-package.json']) throw new Error('备份登记指纹不匹配');
    // 安装失败按原始字节恢复，独立退版则保留当前登记中的其他设置。
    targetManifest = isDeepStrictEqual(JSON.parse(priorManifest), registration)
      ? priorManifest : Buffer.from(JSON.stringify(registration, null, 2) + '\n');
    await writeFile(manifestTemp, targetManifest, { mode: 0o600 });
    if (oldLock) await writeFile(lockTemp, oldLock, { mode: 0o600 });
    if (!isDeepStrictEqual(currentManifest, await readFile(manifestPath)) || !isDeepStrictEqual(currentLock, await readOptionalFile(lockPath))) {
      throw new Error('恢复准备期间登记发生变化，保留现场');
    }
    present = await lstat(installed).then(() => true, fault => { if (fault.code !== 'ENOENT') throw fault; return false; });
    if (present) await rename(installed, displaced);
    if (saved.plugin) await rename(staged, installed);
    if (oldLock) await rename(lockTemp, lockPath);
    else if (currentLock) await unlink(lockPath);
    await rename(manifestTemp, manifestPath);
  } catch (fault) {
    // 只清理本次建的临时副本；已经换上去的文件和被挪开的旧插件目录留给调用方核对。
    // 清理失败不遮盖原始错误：残留的临时文件名带本次的随机标识，不会被当成有效文件。
    for (const leftover of [staged, manifestTemp, lockTemp]) await rm(leftover, { recursive: true, force: true }).catch(() => {});
    throw fault;
  }
  if (saved.plugin && (await pluginFingerprints(installed)).bundle !== saved.pluginBundle) throw new Error('恢复后插件指纹不一致');
  if (!isDeepStrictEqual(targetManifest, await readFile(manifestPath)) || !isDeepStrictEqual(oldLock, await readOptionalFile(lockPath))) {
    throw new Error('恢复后登记校验失败');
  }
  return { displaced: present ? displaced : null };
}
