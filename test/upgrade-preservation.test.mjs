import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { protectUpgradeFiles, preserveProfileRegistration, bridgeStorageFiles } from '../scripts/upgrade-preservation.mjs';

test('升级只更换桥接安装引用，保留插件顺序、禁用状态和其他登记', () => {
  const previous = { private: true, dependencies: { other: '1.0.0', 'dsh-codex-bridge': 'file:old.tgz' },
    dsh: { profile: { bundles: ['before', 'dsh-codex-bridge', 'after'], custom: { keep: true } } } };
  const installed = structuredClone(previous);
  installed.dependencies['dsh-codex-bridge'] = 'file:new.tgz';
  installed.dsh.profile.bundles = ['before', 'after', 'dsh-codex-bridge'];
  const expected = structuredClone(previous); expected.dependencies['dsh-codex-bridge'] = 'file:new.tgz';
  assert.deepEqual(preserveProfileRegistration(previous, installed), expected);
  previous.dsh.profile.bundles = ['before', 'after'];
  assert.deepEqual(preserveProfileRegistration(previous, installed).dsh, previous.dsh);
  installed.dependencies.other = '2.0.0';
  assert.throws(() => preserveProfileRegistration(previous, installed), /UPGRADE_REGISTRATION_CHANGED/);
});

test('包管理器正常返回也不能覆盖其他插件的新增登记、顺序或配置', () => {
  const previous = { dependencies: { 'dsh-codex-bridge': 'file:old.tgz' },
    dsh: { profile: { bundles: ['one', 'two', 'dsh-codex-bridge'], custom: 1 } } };
  for (const profile of [{ bundles: ['one', 'two', 'new'] }, { bundles: ['two', 'one'] }, { custom: 2 }]) {
    const installed = structuredClone(previous);
    installed.dependencies['dsh-codex-bridge'] = 'file:new.tgz';
    Object.assign(installed.dsh.profile, profile);
    assert.throws(() => preserveProfileRegistration(previous, installed), /UPGRADE_REGISTRATION_CHANGED/);
  }
});

test('升级保护检测配置改写、删除和补建，不覆盖并发修改', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-upgrade-protection-'));
  const existing = join(root, 'config'); const absent = join(root, 'binding');
  try {
    await writeFile(existing, '# 用户注释\ncustom = true\n');
    const verify = await protectUpgradeFiles([existing, absent]);
    await verify();
    await writeFile(existing, '# 用户的新修改\ncustom = false\n');
    await assert.rejects(verify(), /UPGRADE_CONFIG_CHANGED/);
    assert.equal(await readFile(existing, 'utf8'), '# 用户的新修改\ncustom = false\n');
    await writeFile(existing, '# 用户注释\ncustom = true\n');
    await writeFile(absent, '{}');
    await assert.rejects(verify(), /UPGRADE_CONFIG_CHANGED/);
    await rm(absent); await rm(existing);
    await assert.rejects(verify(), /UPGRADE_CONFIG_CHANGED/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('受保护的桥接状态文件清单：同一主目录下的 8 个文件，含状态库旁路文件', () => {
  const home = join(tmpdir(), '测试路径', '.dsh');
  const storage = join(home, 'storages');
  const files = bridgeStorageFiles(home);
  assert.equal(files.length, 8);
  assert.ok(files.every(path => dirname(path) === storage));
  for (const name of ['codex_bridge.sqlite', 'codex_bridge.sqlite-wal', 'codex_bridge.sqlite-shm', 'codex_bridge_bindings.json', 'codex_bridge_access.json', 'workspace.json']) {
    assert.ok(files.includes(join(storage, name)), name);
  }
});
