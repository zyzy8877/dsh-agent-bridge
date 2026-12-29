import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { gitPackage, npmPackage } from '../src/bridge-config.mjs';
import { bridgeStoragePaths } from '../src/storage-paths.mjs';
import { dshHome, profileDirectory, workspaceStoragePath } from './host-location.mjs';
import { bridgePatchConfig } from './profile-patch.mjs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

// 旧 JSON 与状态库同目录，宿主自己的 workspace.json 始终在主目录。
export function bridgeStorageFiles(home, config) {
  const { stateDatabasePath: database, bindingRegistryPath, workspaceRegistrationPath, accessKeyPath } = bridgeStoragePaths(home, config);
  return [workspaceStoragePath(home), join(dirname(database), 'codex_bridge.json'), bindingRegistryPath,
    workspaceRegistrationPath, database, database + '-wal', database + '-shm', accessKeyPath];
}

export async function readOptionalFile(path) {
  try { return await readFile(path); }
  catch (fault) { if (fault.code === 'ENOENT') return null; throw fault; }
}

// 初装可能还没有托管块。升级、回归和回退都从同一份补丁原文确定本次要保护的路径。
export async function readProfileLocations() {
  const profile = profileDirectory();
  const originalPatch = await readOptionalFile(join(profile, 'cordis.patch.yml'));
  const managedConfig = bridgePatchConfig(originalPatch?.toString('utf8') ?? '');
  // DSH 原生安装由宿主管理。旧安装器不应另写一份同名配置，也不能按默认路径恢复它的自定义数据。
  const registration = await readOptionalFile(join(profile, 'package.json'));
  const manifest = registration && JSON.parse(registration);
  const registered = pkg => manifest?.dependencies?.[pkg] || manifest?.dsh?.profile?.bundles?.includes(pkg);
  if (registered(npmPackage) || (!managedConfig && registered(gitPackage))) {
    throw new Error('检测到 DSH 直接管理的安装，请通过 DSH 更新或移除插件');
  }
  const storage = bridgeStoragePaths(dshHome, managedConfig);
  const codexHome = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex');
  return { profile, codexConfig: join(codexHome, 'config.toml'), originalPatch,
    storagePath: join(dirname(storage.stateDatabasePath), 'codex_bridge.json'), ...storage };
}

export async function protectRegressionFiles() {
  const locations = await readProfileLocations();
  const paths = [join(locations.profile, 'cordis.patch.yml'), join(locations.profile, 'package.json'),
    join(locations.profile, 'pnpm-lock.yaml'), locations.codexConfig, ...bridgeStorageFiles(dshHome, locations)];
  return { verifyProtectedFiles: await protectUpgradeFiles(paths), protectedFileCount: paths.length };
}

export async function protectUpgradeFiles(paths) {
  const snapshots = await Promise.all(paths.map(async path => [path, await readOptionalFile(path)]));
  return async () => {
    for (const [path, previous] of snapshots) {
      const current = await readOptionalFile(path);
      if (!isDeepStrictEqual(current, previous)) {
        // 不自动回滚：外部并发修改也可能属于用户，先报告实际差异。
        throw new Error('UPGRADE_CONFIG_CHANGED: 升级保护文件发生变化，保留现场并停止：' + path);
      }
    }
  };
}

export function preserveProfileRegistration(previous, installed) {
  const pluginName = 'dsh-codex-bridge';
  // 必须在恢复原先的启用状态和顺序之前比较，整段替换 dsh 会掩盖其他插件的变化。
  if (!installed.dependencies?.[pluginName] || !isDeepStrictEqual(capturePluginReferences(previous), capturePluginReferences(installed))) {
    throw new Error('UPGRADE_REGISTRATION_CHANGED: 包管理器修改了本插件安装引用以外的登记，停止并核查');
  }
  const restored = structuredClone(installed);
  // CLI 允许更新本插件的安装引用；启用状态、顺序和其他插件登记沿用原值。
  if (Object.hasOwn(previous, 'dsh')) restored.dsh = structuredClone(previous.dsh);
  else delete restored.dsh;
  return restored;
}

// pnpm 的桥接条目具有独立的键。仅在其他锁定内容未变时恢复整个锁文件。
export function lockWithoutBridge(lock) {
  const lines = lock?.toString('utf8').split('\n') ?? [];
  const retained = [];
  let omittedIndent = -1;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (omittedIndent >= 0 && indent > omittedIndent) continue;
    omittedIndent = -1;
    if (/^['"]?dsh-codex-bridge(?:@|['"]?:)/.test(line.trimStart())) omittedIndent = indent;
    else retained.push(line);
  }
  return retained.join('\n');
}

export function capturePluginReferences(manifest) {
  const copy = structuredClone(manifest);
  delete copy.dependencies?.['dsh-codex-bridge'];
  if (copy.dsh?.profile?.bundles) copy.dsh.profile.bundles = copy.dsh.profile.bundles.filter(name => name !== 'dsh-codex-bridge');
  // 首次安装时 CLI 可能一并创建原先不存在的空容器。
  if (copy.dsh?.profile?.bundles?.length === 0) delete copy.dsh.profile.bundles;
  if (copy.dsh?.profile && !Object.keys(copy.dsh.profile).length) delete copy.dsh.profile;
  if (copy.dsh && !Object.keys(copy.dsh).length) delete copy.dsh;
  if (copy.dependencies && !Object.keys(copy.dependencies).length) delete copy.dependencies;
  return copy;
}
