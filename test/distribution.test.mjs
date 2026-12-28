import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { resolveBridgeConfig } from '../scripts/host-runtime.mjs';
import { backupProfile, restoreProfile } from '../scripts/profile-backup.mjs';
import { pluginBuild, verifyInstalledBuild } from '../scripts/plugin-build.mjs';
import manifest from '../package.json' with { type: 'json' };
import { checkReleaseTag } from '../scripts/check-release-tag.mjs';

test('发布检查拦截无效标签、错版本和落后于 main 的提交', () => {
  const candidate = { tag: 'v' + manifest.version, version: manifest.version, commit: 'abc', main: 'abc' };
  checkReleaseTag(candidate);
  checkReleaseTag({ ...candidate, tag: 'v1.0.0', version: '1.0.0' });
  for (const tag of ['main', 'v', 'v' + manifest.version + '-other', 'preview', manifest.version]) {
    assert.throws(() => checkReleaseTag({ ...candidate, tag }), /标签/);
  }
  assert.throws(() => checkReleaseTag({ ...candidate, main: 'def' }), /main/);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('桌面概述独立于开发文档，包名保留，注册新 ID', async () => {
  assert.equal(manifest.name, 'dsh-codex-bridge');
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');
  const patch = await readFile('cordis.patch.yml', 'utf8');
  assert.deepEqual([...patch.matchAll(/- id: (\S+)/g)].map(match => match[1]), ['dsh-agent-bridge']);
  for (const lang of ['zh', 'en']) {
    const file = 'locale/' + lang + '.json';
    assert(manifest.files.includes(file));
    const { meta } = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(meta.title, 'DSH Agent Bridge');
    assert(manifest.files.includes(meta.detail));
    const overview = await readFile(meta.detail, 'utf8');
    assert.match(overview, /^# DSH Agent Bridge/);
    assert.doesNotMatch(overview, /codex-bridge|GitHub Actions/);
  }
});

test('改 ID 后复用旧配置，路径、会话和权限不变，拒绝两个 ID 共用', () => {
  const home = tmpdir();
  const config = { port: 20011, allowedRoots: [home], stateDatabasePath: join(home, 'existing.sqlite'),
    sessionBindings: [{ codexThreadId: 'thread', sessionId: 'session', cwd: home }] };
  const old = { id: 'codex-bridge', name: manifest.name, config };
  const current = { ...old, id: 'dsh-agent-bridge' };
  const upgraded = resolveBridgeConfig(home, [current], []);
  assert.deepEqual(upgraded, resolveBridgeConfig(home, [old], []));
  assert.deepEqual(upgraded, resolveBridgeConfig(home, [old], [{ id: old.id, disabled: false }]));
  assert.deepEqual(upgraded, resolveBridgeConfig(home, [], [current]));
  assert.equal(upgraded.port, 20011);
  assert.equal(upgraded.stateDatabasePath, config.stateDatabasePath);
  assert.deepEqual(upgraded.sessionBindings, config.sessionBindings);
  assert.throws(() => resolveBridgeConfig(home, [old, current], []), /重复/);
  assert.throws(() => resolveBridgeConfig(home, [old], [current]), /新旧/);
  assert.throws(() => resolveBridgeConfig(home, [current], [old]), /新旧/);
  assert.throws(() => resolveBridgeConfig(home, [{ ...current, name: 'another-package' }], []), /身份/);
});

async function sourcePackage(root) {
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  await copyFile(new URL('../cordis.patch.yml', import.meta.url), join(root, 'cordis.patch.yml'));
  await writeFile(join(root, 'src/index.mjs'), 'export const name = "dsh-agent-bridge";');
}

test('源码入口齐全，避免安装期编译和误带构建目录', async () => {
  assert.equal(manifest.main, 'src/index.mjs');
  assert.equal(manifest.exports['.'], './' + manifest.main);
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert(manifest.files.includes('src'));
  assert(!manifest.files.includes('dist'));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@modelcontextprotocol/sdk', 'zod']);
  assert.deepEqual(Object.keys(manifest.devDependencies), ['esbuild']);
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) assert(!Object.hasOwn(manifest.scripts, hook));
  const build = await pluginBuild('.');
  assert.equal(build.distribution, 'source');
  assert.match(build.sourceFingerprint, /^[a-f0-9]{64}$/);
});

test('源码指纹忽略历史构建和清单排版，覆盖运行依赖、源码和补丁', async t => {
  const root = await fixture(t);
  await sourcePackage(root);
  const fingerprint = async () => (await pluginBuild(root)).sourceFingerprint;
  const first = await fingerprint();
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist/build-info.json'), 'old');
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest, null, 4));
  assert.equal(await fingerprint(), first);
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, zod: 'other' } }));
  assert.notEqual(await fingerprint(), first);
  await sourcePackage(root);
  await writeFile(join(root, 'src/runtime.mjs'), 'export const changed = true;');
  const changed = await fingerprint();
  assert.notEqual(changed, first);
  await writeFile(join(root, 'cordis.patch.yml'), '[]');
  assert.notEqual(await fingerprint(), changed);
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, main: 'dist/index.js' }));
  await assert.rejects(pluginBuild(root), /清单与入口不一致/);
});

test('预构建包逐件核验，篡改服务、补丁或回归文件均被拒绝', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'dist'));
  const release = { ...manifest, main: 'dist/index.js', exports: { ...manifest.exports, '.': './dist/index.js' } };
  await writeFile(join(root, 'package.json'), JSON.stringify(release));
  const files = { bundleSha256: 'dist/index.js', regressionBundleSha256: 'dist/isolated-first-binding.mjs',
    nativePolicySha256: 'dist/native-policy.mjs', patchSha256: 'cordis.patch.yml' };
  const build = { version: manifest.version, sourceFingerprint: '1'.repeat(64) };
  for (const [key, path] of Object.entries(files)) {
    await writeFile(join(root, path), path);
    build[key] = createHash('sha256').update(path).digest('hex');
  }
  await writeFile(join(root, 'dist/build-info.json'), JSON.stringify(build));
  assert.equal((await pluginBuild(root)).distribution, 'release');
  await assert.rejects(verifyInstalledBuild('.', root), /指纹不一致/);
  for (const path of Object.values(files)) {
    await writeFile(join(root, path), 'changed');
    await assert.rejects(pluginBuild(root), /安装文件指纹不匹配/);
    await writeFile(join(root, path), path);
  }
});

test('DSH 直接安装无需旧安装标记，主目录覆盖整份配置，保留显式远程选择', () => {
  const home = tmpdir();
  const profile = [{ id: 'codex-bridge', config: { allowedRoots: [home], listenHost: '0.0.0.0', port: 24000 } }];
  assert.equal(resolveBridgeConfig(home, profile, []).listenHost, '0.0.0.0');
  const local = resolveBridgeConfig(home, profile, [{ id: 'codex-bridge', config: { port: 24001 } }]);
  assert.equal(local.port, 24001);
  assert.equal(local.listenHost, '127.0.0.1');
  assert.deepEqual(local.allowedRoots, []);
  assert.equal(resolveBridgeConfig(home, [], []).port, 21986);
  assert.throws(() => resolveBridgeConfig(home, [], [{ id: 'codex-bridge', config: { allowedRoots: ['relative'] } }]), /绝对路径/);
  assert.throws(() => resolveBridgeConfig(home, [], [{ id: 'codex-bridge', config: { port: '80' } }]), /端口/);
});

test('备份识别无 dist 的源码插件，快照缺件时不覆盖当前文件', async t => {
  const root = await fixture(t);
  const profile = join(root, 'profile');
  const installed = join(profile, 'node_modules', manifest.name);
  await sourcePackage(installed);
  await writeFile(join(profile, 'package.json'), '{}');
  const locations = { profile, storagePath: join(root, 'storage.json'), codexConfig: join(root, 'config.toml') };
  const backup = join(root, 'backup');
  const saved = await backupProfile(locations, backup);
  assert.equal(saved.pluginBundle, (await pluginBuild(installed)).sourceFingerprint);
  const current = join(installed, 'src/index.mjs');
  await writeFile(current, 'current');
  await writeFile(join(backup, 'installed-plugin/src/index.mjs'), 'damaged');
  await assert.rejects(restoreProfile(locations, backup, join(root, 'before')), /插件备份指纹不匹配/);
  assert.equal(await readFile(current, 'utf8'), 'current');
});
