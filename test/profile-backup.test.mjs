import test from 'node:test';
import { restrictTestDirectory } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupProfile, completeInstallation, pruneInstallSnapshots, installSnapshotName, restoreProfile, restorePluginPackage } from '../scripts/profile-backup.mjs';
import { bridgeStorageFiles } from '../scripts/upgrade-preservation.mjs';

test('自定义路径与默认文件同时存在，备份、保护和恢复只操作实际目标', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-custom-paths-'));
  t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profiles/desktop');
  await mkdir(profile, { recursive: true });
  await mkdir(join(root, 'storages'));
  await writeFile(join(profile, 'package.json'), '{}');
  const database = join(root, 'tasks.db');
  const locations = { profile, codexConfig: join(root, 'config.toml'), storagePath: join(root, 'codex_bridge.json'),
    stateDatabasePath: database, bindingRegistryPath: join(root, 'bindings.json'), workspaceRegistrationPath: join(root, 'paths.json') };
  const active = [database, database + '-wal', database + '-shm', locations.bindingRegistryPath, locations.workspaceRegistrationPath];
  const defaults = bridgeStorageFiles(root);
  for (const path of defaults) await writeFile(path, 'untouched');
  for (const path of active) await writeFile(path, 'old ' + path);
  const backup = join(root, 'snapshot');
  await backupProfile(locations, backup);
  for (const path of active) await writeFile(path, 'new ' + path);
  await assert.rejects(restoreProfile({ ...locations, stateDatabasePath: join(root, 'other.db') }, backup, join(root, 'wrong')), /路径/);
  await assert.rejects(restoreProfile({ ...locations, codexConfig: join(root, 'other.toml') }, backup, join(root, 'wrong')), /路径/);
  await assert.rejects(access(join(root, 'wrong')), { code: 'ENOENT' });
  await restoreProfile(locations, backup, join(root, 'before'));
  const protectedPaths = bridgeStorageFiles(root, locations);
  for (const path of active) {
    assert.ok(protectedPaths.includes(path), path);
    assert.equal(await readFile(path, 'utf8'), 'old ' + path);
  }
  for (const path of defaults) assert.equal(await readFile(path, 'utf8'), 'untouched');
  assert.throws(() => bridgeStorageFiles(root, { stateDatabasePath: 'relative.db' }), /stateDatabasePath/);
});

test('完整恢复时自定义目录已缺失，不能先覆盖其他文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-restore-missing-'));
  t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile');
  const custom = join(root, 'custom');
  await mkdir(profile); await mkdir(custom);
  const paths = { profile, storagePath: join(root, 'state.json'), bindingRegistryPath: join(custom, 'names.json'), codexConfig: join(root, 'config.toml') };
  await writeFile(join(profile, 'package.json'), '{}');
  await writeFile(paths.bindingRegistryPath, 'bindings');
  await writeFile(paths.codexConfig, 'original');
  const backup = join(root, 'backup');
  await backupProfile(paths, backup);
  await rm(custom, { recursive: true });
  await writeFile(paths.codexConfig, 'current');
  await assert.rejects(restoreProfile(paths, backup, join(root, 'before')), /ENOENT/);
  assert.equal(await readFile(paths.codexConfig, 'utf8'), 'current');
  assert.ok(!(await readdir(root)).some(name => name.includes('bridge-restore-')));
});

async function installedMetadata(profile) {
  const module = join(profile, 'node_modules/dsh-codex-bridge');
  await mkdir(join(module, 'dist'), { recursive: true });
  await writeFile(join(module, 'package.json'), '{"name":"dsh-codex-bridge"}');
  await writeFile(join(module, 'dist/build-info.json'), '{"rollbackCompatibility":1}');
  await writeFile(join(module, 'dist/index.js'), 'old plugin');
}

test('升级备份和回滚保留两个版本状态，不触碰会话日志及产物', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-backup-')); t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile'); const storagePath = join(root, 'state.json'); const codexConfig = join(root, 'config.toml');
  await installedMetadata(profile);
  await writeFile(join(profile, 'package.json'), '{}'); await writeFile(codexConfig, 'private config'); await writeFile(storagePath, 'old states');
  await writeFile(join(root, 'session.log'), 'durable history'); await writeFile(join(root, 'artifact.html'), 'deliverable');
  const locations = { profile, storagePath, codexConfig }; const backup = join(root, 'backup'); const preservation = join(root, 'preserved');
  await backupProfile(locations, backup);
  await writeFile(storagePath, 'new states'); await writeFile(join(profile, 'node_modules/dsh-codex-bridge/dist/index.js'), 'new plugin');
  await restoreProfile(locations, backup, preservation);
  assert.equal(await readFile(storagePath, 'utf8'), 'old states');
  assert.equal(await readFile(join(profile, 'node_modules/dsh-codex-bridge/dist/index.js'), 'utf8'), 'old plugin');
  assert.equal(await readFile(join(preservation, 'codex-bridge-state.json'), 'utf8'), 'new states');
  assert.equal(await readFile(join(root, 'session.log'), 'utf8'), 'durable history');
  assert.equal(await readFile(join(root, 'artifact.html'), 'utf8'), 'deliverable');
});

test('状态库与旁路文件成组备份；恢复主库时移除备份中没有的旁路文件并另存', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-backup-sqlite-')); t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile'); const storagePath = join(root, 'codex_bridge.json'); const codexConfig = join(root, 'config.toml');
  const database = join(root, 'codex_bridge.sqlite');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), '{}'); await writeFile(codexConfig, 'config');
  await writeFile(database, 'old database');
  const locations = { profile, storagePath, codexConfig }; const backup = join(root, 'backup'); const preservation = join(root, 'preserved');
  const manifest = await backupProfile(locations, backup);
  assert.ok(manifest.files['codex-bridge-state.sqlite']); assert.equal(manifest.files['codex-bridge-state.sqlite-wal'], undefined);
  await writeFile(database, 'new database'); await writeFile(database + '-wal', 'new wal'); await writeFile(database + '-shm', 'new shm');
  await restoreProfile(locations, backup, preservation);
  assert.equal(await readFile(database, 'utf8'), 'old database');
  await assert.rejects(access(database + '-wal'), { code: 'ENOENT' });
  await assert.rejects(access(database + '-shm'), { code: 'ENOENT' });
  assert.equal(await readFile(join(preservation, 'codex-bridge-state.sqlite'), 'utf8'), 'new database');
  assert.equal(await readFile(join(preservation, 'codex-bridge-state.sqlite-wal'), 'utf8'), 'new wal');
});

test('备份不含状态库时恢复保留现有库，不删除旁路文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-backup-legacy-')); t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile'); const storagePath = join(root, 'codex_bridge.json'); const codexConfig = join(root, 'config.toml');
  const database = join(root, 'codex_bridge.sqlite');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), '{}'); await writeFile(codexConfig, 'config'); await writeFile(storagePath, 'json state');
  const locations = { profile, storagePath, codexConfig }; const backup = join(root, 'backup');
  await backupProfile(locations, backup);
  await writeFile(database, 'current database'); await writeFile(database + '-wal', 'current wal');
  await restoreProfile(locations, backup, join(root, 'preserved'));
  assert.equal(await readFile(database, 'utf8'), 'current database');
  assert.equal(await readFile(database + '-wal', 'utf8'), 'current wal');
});


test('独立退版只替换插件引用与文件，保留新任务，其他锁定条目变化时拒绝', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-version-backup-'));
  t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile');
  const plugin = join(profile, 'node_modules/dsh-codex-bridge/dist/index.js');
  const manifestPath = join(profile, 'package.json');
  const lockPath = join(profile, 'pnpm-lock.yaml');
  const storagePath = join(root, 'state.json');
  const codexConfig = join(root, 'config.toml');
  const backup = join(root, 'backup');
  const registration = { dependencies: { 'dsh-codex-bridge': 'file:old.tgz', other: '1' } };
  const lockfile = archive => 'packages:\n  dsh-codex-bridge@file:' + archive + ':\n    resolution: {}\n  other@1: {}\n';
  await installedMetadata(profile);
  await writeFile(manifestPath, JSON.stringify(registration));
  await writeFile(lockPath, lockfile('old.tgz'));
  await writeFile(storagePath, 'old task');
  await backupProfile({ profile, storagePath, codexConfig }, backup);
  await writeFile(manifestPath, JSON.stringify({ dependencies: { ...registration.dependencies, 'dsh-codex-bridge': 'file:new.tgz' } }));
  await writeFile(lockPath, lockfile('new.tgz').replace('other@1', 'other@2'));
  await writeFile(plugin, 'new plugin');
  await writeFile(storagePath, 'task and new request receipt');
  await assert.rejects(restorePluginPackage(profile, backup, registration), /锁文件含其他变化/);
  assert.equal(await readFile(plugin, 'utf8'), 'new plugin');
  await writeFile(lockPath, lockfile('new.tgz'));
  await restorePluginPackage(profile, backup, registration);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), registration);
  assert.equal(await readFile(lockPath, 'utf8'), lockfile('old.tgz'));
  assert.equal(await readFile(plugin, 'utf8'), 'old plugin');
  assert.equal(await readFile(storagePath, 'utf8'), 'task and new request receipt');
});

async function completeSnapshots(root, names) {
  const profile = join(root, 'profile');
  await installedMetadata(profile);
  await writeFile(join(profile, 'package.json'), '{}');
  for (const name of names) {
    await backupProfile({ profile, storagePath: join(root, 'state.json'), codexConfig: join(root, 'config.toml') }, join(root, name));
  }
}

test('缺失或损坏退版所需元数据的快照不占保留名额', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-snapshot-plugin-'));
  t.after(() => rm(root, { recursive: true }));
  const names = Array.from({ length: 5 }, (_, day) => installSnapshotName(new Date(Date.UTC(2026, 11, day + 1))));
  await completeSnapshots(root, names);
  await rm(join(root, names[3], 'installed-plugin/package.json'));
  await writeFile(join(root, names[4], 'installed-plugin/dist/build-info.json'), '{}');
  assert.deepEqual(await pruneInstallSnapshots(root, 3), []);
});

test('首次绑定回归通过才完成安装并轮换，未通过时保留全部快照', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-install-reports-'));
  t.after(() => rm(root, { recursive: true }));
  const names = Array.from({ length: 4 }, (_, day) => installSnapshotName(new Date(Date.UTC(2026, 11, day + 1))));
  await completeSnapshots(root, names);
  const latest = join(root, names.at(-1));
  const report = join(latest, 'binding-regression.json');
  await writeFile(report, '{"passed":false}');
  await assert.rejects(completeInstallation(latest), /安装回归未通过/);
  await access(join(root, names[0]));
  await writeFile(report, '{"passed":true}');
  await completeInstallation(latest);
  await assert.rejects(access(join(root, names[0])), { code: 'ENOENT' });
});

test('安装快照只保留最近若干份，其他目录与文件不动', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-snapshots-')); t.after(() => rm(root, { recursive: true }));
  const snapshots = ['2026-12-01T01-00-00.000Z', '2026-12-02T01-00-00.000Z', '2026-12-03T01-00-00.000Z', '2026-12-04T01-00-00.000Z', '2026-12-05T01-00-00.000Z'];
  await completeSnapshots(root, snapshots);
  await mkdir(join(root, 'before-rollback-2026-11-30T01-00-00.000Z'));
  await writeFile(join(root, '2026-11-29T01-00-00.000Z'), '同名文件不是快照目录');
  const removed = await pruneInstallSnapshots(root, 3);
  assert.deepEqual(removed, snapshots.slice(0, 2));
  assert.deepEqual((await readdir(root)).sort(), ['profile', '2026-11-29T01-00-00.000Z', ...snapshots.slice(2), 'before-rollback-2026-11-30T01-00-00.000Z'].sort());
  assert.deepEqual(await pruneInstallSnapshots(root, 3), [], '已在上限内时不删除');
});

test('安装器生成的快照目录名正是清理所认的名字；退版前保存的目录不在其列', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-snapshot-names-')); t.after(() => rm(root, { recursive: true }));
  const names = [installSnapshotName(new Date('2026-12-01T01:00:00.000Z')), installSnapshotName(new Date('2026-12-02T01:00:00.000Z'))];
  await completeSnapshots(root, names);
  await mkdir(join(root, 'before-rollback-' + installSnapshotName(new Date('2026-11-30T01:00:00.000Z'))));
  assert.deepEqual(await pruneInstallSnapshots(root, 1), [names[0]]);
});

test('连续两次中断和一次损坏不占用三个有效保留名额，残留现场单独保留', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-snapshot-incomplete-'));
  t.after(() => rm(root, { recursive: true }));
  const names = Array.from({ length: 7 }, (_, day) => installSnapshotName(new Date(Date.UTC(2026, 11, day + 1))));
  await completeSnapshots(root, [...names.slice(0, 4), names[6]]);
  await writeFile(join(root, names[3], 'desktop-package.json'), 'damaged');
  await mkdir(join(root, names[4]));
  await mkdir(join(root, names[5]));
  await writeFile(join(root, names[5], 'backup-manifest.json'), '{}');
  assert.deepEqual(await pruneInstallSnapshots(root, 3), [names[0]]);
  for (const name of names.slice(1)) await access(join(root, name));
});

test('远程 key 文件随快照备份与恢复；没有这一项的旧快照照常恢复且不动现有的 key 文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-access-backup-')); t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile'); const storagePath = join(root, 'state.json'); const accessKeyPath = join(root, 'codex_bridge_access.json');
  await installedMetadata(profile);
  await writeFile(join(profile, 'package.json'), '{}'); await writeFile(storagePath, 'old states'); await writeFile(accessKeyPath, 'old keys');
  const locations = { profile, storagePath, codexConfig: join(root, 'config.toml'), accessKeyPath };
  const backup = join(root, 'backup');
  await backupProfile(locations, backup);
  assert.equal(await readFile(join(backup, 'codex-bridge-access.json'), 'utf8'), 'old keys');
  await writeFile(accessKeyPath, 'new keys'); await writeFile(storagePath, 'new states');
  await restoreProfile(locations, backup, join(root, 'preserved'));
  assert.equal(await readFile(accessKeyPath, 'utf8'), 'old keys');
  assert.equal(await readFile(join(root, 'preserved', 'codex-bridge-access.json'), 'utf8'), 'new keys');
  // 旧版安装器写的快照：清单里没有这一项。
  const manifestPath = join(backup, 'backup-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete manifest.targets['codex-bridge-access.json']; delete manifest.files['codex-bridge-access.json'];
  await writeFile(manifestPath, JSON.stringify(manifest)); await rm(join(backup, 'codex-bridge-access.json'));
  await writeFile(accessKeyPath, 'current keys'); await writeFile(storagePath, 'newer states');
  await restoreProfile(locations, backup, join(root, 'preserved-again'));
  assert.equal(await readFile(storagePath, 'utf8'), 'old states');
  assert.equal(await readFile(accessKeyPath, 'utf8'), 'current keys');
});

test('退版准备到一半失败时不留下临时的插件副本与登记文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-restore-leftover-'));
  const profile = join(root, 'profile');
  t.after(() => rm(root, { recursive: true }));
  const registration = { dependencies: { 'dsh-codex-bridge': 'file:old.tgz' } };
  await installedMetadata(profile);
  await writeFile(join(profile, 'package.json'), JSON.stringify(registration));
  const backup = join(root, 'backup');
  await backupProfile({ profile, storagePath: join(root, 'state.json'), codexConfig: join(root, 'config.toml') }, backup);
  // 登记所在目录不可写：插件副本已经放进 node_modules，随后写登记的临时文件失败。
  const restore = await restrictTestDirectory(profile, 'read-only');
  try {
    await assert.rejects(restorePluginPackage(profile, backup, registration), fault =>
      ['EACCES', 'EPERM'].includes(fault.code) && fault.path?.startsWith(join(profile, 'package.json.')));
  } finally { await restore(); }
  assert.deepEqual((await readdir(join(profile, 'node_modules'))).sort(), ['dsh-codex-bridge']);
  assert.deepEqual((await readdir(profile)).sort(), ['node_modules', 'package.json']);
});
