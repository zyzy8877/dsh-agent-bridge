import { homedir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { realpath, readFile } from 'node:fs/promises';
import { assertHarnessStopped, backupProfile, restoreProfile, restorePluginPackage } from './profile-backup.mjs';
import { readProfileLocations } from './upgrade-preservation.mjs';
import { relaunchInHostRuntime } from './host-runtime.mjs';
import { dshHome, hostRequire } from './host-location.mjs';
import { pluginBuild } from './plugin-build.mjs';

const argument = process.argv[2];
if (!argument) throw new Error('Usage: rollback.mjs <backup-directory>');
relaunchInHostRuntime();
await assertHarnessStopped();
const backup = await realpath(resolve(argument));
const root = join(homedir(), 'Documents/backup/dsh-codex-bridge');
// 快照路径取了真实路径，备份根目录也要取：主目录或备份目录带符号链接时，两边写法不同会把合法的快照拒掉。
const existingRealpath = directory => realpath(directory).catch(fault => { if (fault.code === 'ENOENT') return null; throw fault; });
const ownedRoots = (await Promise.all([root, join(dshHome, 'backups/codex-bridge')].map(existingRealpath))).filter(Boolean);
const accepted = ownedRoots.some(directory => {
  const suffix = relative(directory, backup);
  return suffix && suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix);
});
if (!accepted) throw new Error('必须选择本插件备份目录中的具体快照');
const preservation = join(root, 'before-rollback-' + new Date().toISOString().replaceAll(':', '-'));
const locations = await readProfileLocations();
const { profile } = locations;
if (process.argv[3] === '--restore-snapshot') {
  // 显式恢复完整快照前保留现状；由操作者先核对旧队列再启动。
  await restoreProfile(locations, backup, preservation);
  console.log('已恢复快照，恢复前状态保存在 ' + preservation + '。启动前请核对未结束任务与实际执行记录。');
} else {
  if (process.argv[3]) throw new Error('Usage: rollback.mjs <backup-directory> [--restore-snapshot]');
  const installed = join(profile, 'node_modules/dsh-codex-bridge');
  const candidate = join(backup, 'installed-plugin');
  const json = async path => JSON.parse(await readFile(path, 'utf8'));
  const currentBuild = await pluginBuild(installed);
  const targetBuild = await pluginBuild(candidate);
  const targetPackage = await json(join(candidate, 'package.json'));
  // 目标包必须能被当前宿主加载：用宿主自己的准入函数判断，不比较两个包的版本声明。
  const { evaluatePluginCompatibility } = hostRequire()('@deepseek-ai/dsh-app-boot');
  if (!currentBuild.rollbackCompatibility || targetBuild.rollbackCompatibility !== currentBuild.rollbackCompatibility ||
      evaluatePluginCompatibility(targetPackage)) {
    throw new Error('目标插件未证明与当前宿主及计划数据兼容，系统状态未改动');
  }
  const manifest = await json(join(profile, 'package.json'));
  const oldManifest = await json(join(backup, 'desktop-package.json'));
  const previousReference = oldManifest.dependencies?.['dsh-codex-bridge'];
  if (!previousReference?.startsWith('file:')) throw new Error('备份缺少可核对的插件安装引用');
  const archive = await realpath(resolve(profile, previousReference.slice(5)));
  if (!archive.startsWith(await realpath(join(profile, '.codex-bridge-packages')) + '/')) throw new Error('备份插件引用不在登记的安装包目录');
  const { createHash } = await import('node:crypto');
  if (!archive.endsWith('/' + createHash('sha256').update(await readFile(archive)).digest('hex') + '.tgz')) throw new Error('目标安装包指纹不匹配');
  manifest.dependencies['dsh-codex-bridge'] = previousReference;
  await backupProfile(locations, preservation);
  await assertHarnessStopped();
  await restorePluginPackage(profile, backup, manifest);
  console.log('已退回插件版本，当前配置、任务库和绑定保留。退版前备份位于 ' + preservation);
}
