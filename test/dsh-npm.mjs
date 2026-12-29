// 由 dsh-integration 在隔离的 HOME 中启动。真实 DSH 插件管理器和 pnpm 只访问本机注册表。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { npmPackage, gitPackage } from '../src/bridge-config.mjs';
import { pluginBuild } from '../scripts/plugin-build.mjs';

const [binary, archive] = process.argv.slice(2);
const home = process.env.DSH_HOME;
assert.equal(home, join(process.cwd(), '../dsh-home'));
assert.equal(process.env.HOME, dirname(home));
const profile = join(home, 'profiles/web');
const installed = join(profile, 'node_modules', npmPackage);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const pkgPath = join(profile, 'package.json');
const initial = await readJson(pkgPath);
assert(!initial.dependencies?.[gitPackage] && !initial.dependencies?.[npmPackage]);

// 仅改临时样本的版本号。真正升级到的版本必须来自未经改动的候选包。
const current = await readFile(archive);
const fixture = join(home, 'registry');
await mkdir(fixture);
execFileSync('tar', ['-xzf', archive, '-C', fixture]);
const pkg = await readJson(join(fixture, 'package/package.json'));
assert.equal(pkg.name, npmPackage);
const older = '0.0.0';
const incompatible = '9999.0.0';
const damaged = '9997.0.0';
const preview = '9998.0.0-rc.1';
for (const path of ['package/package.json', 'package/dist/build-info.json']) {
  const file = join(fixture, path);
  await writeFile(file, JSON.stringify({ ...await readJson(file), version: older }));
}
const previous = execFileSync('tar', ['-czf', '-', 'package'], { cwd: fixture, maxBuffer: 5 * 1024 * 1024 });
const tarballs = new Map([[older, previous], [pkg.version, current], [damaged, Buffer.from('invalid tarball')]]);
const downloads = [];
const versions = {};
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url.split('?')[0]).slice(1);
  if (req.method === 'GET' && path === npmPackage) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ name: npmPackage, 'dist-tags': { latest: pkg.version, next: preview }, versions,
      time: Object.fromEntries(Object.keys(versions).map(version => [version, '2025-01-01T00:00:00.000Z'])) }));
    return;
  }
  const version = path.slice('tar/'.length);
  if (req.method === 'GET' && path.startsWith('tar/') && tarballs.has(version)) {
    downloads.push(version);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.end(tarballs.get(version));
    return;
  }
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const registry = 'http://127.0.0.1:' + server.address().port + '/';
for (const version of [older, pkg.version, incompatible, preview, damaged]) {
  const bytes = tarballs.get(version) ?? current;
  versions[version] = { ...pkg, version, dist: { tarball: registry + 'tar/' + version,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') } };
}
// 元数据与实际传输内容不一致时，注册表升级必须失败，且仍能加载先前安装。
versions[damaged].dist.integrity = 'sha512-' + createHash('sha512').update('expected bytes').digest('base64');
versions[incompatible].engines = { ...pkg.engines, dsh: '>=9999.0.0' };
await writeFile(join(process.env.HOME, '.npmrc'), 'registry=' + registry + '\nfetch-retries=0\nauto-install-peers=false\n');
// 损坏包是刻意注入的确定性故障，临时 profile 无需网络重试退避。
await appendFile(join(profile, 'pnpm-workspace.yaml'), '\nfetchRetries: 0\nfetchRetryMintimeout: 100\nfetchRetryMaxtimeout: 500\n');
const host = createRequire(binary);
const { Context } = host('@deepseek-ai/cordis');
const { PluginManager } = host('@deepseek-ai/dsh-plugin-manager');
const ctx = new Context();
try {
  ctx.provide('profileContext');
  ctx.set('profileContext', { name: 'web', dir: profile, home, cwd: process.cwd(), startedBundles: [],
    installAnchor: join(dirname(binary), '../package.json'), patchPath: join(profile, 'cordis.patch.yml'), overlayPaths: [] });
  // 更新时宿主已停机，插件管理器不需要热重载。更新完成后由真实 Web 宿主加载插件。
  ctx.provide('loader');
  ctx.set('loader', { entries: () => [] });
  const fiber = ctx.plugin(PluginManager, { registry, fallbackRegistries: [] });
  await fiber.await();
  const plugins = ctx.get('pluginManager');
  const first = await plugins.installBundle(npmPackage + '@' + older, { registry, saveExact: true, enabled: true });
  assert(first.changed, '安装失败 ' + (first.error?.code ?? first.application));
  assert.equal((await pluginBuild(installed)).version, older);
  const listing = await plugins.listVersions(npmPackage, { registry });
  assert.equal(listing.status, 'listed', listing.reason);
  assert.equal(listing.installed, older);
  assert(listing.versions.some(item => item.version === pkg.version && item.bundle && !item.incompatible));
  assert(listing.versions.some(item => item.version === incompatible && item.incompatible));
  assert(listing.versions.some(item => item.version === preview && item.prerelease));
  const update = version => plugins.updateBundle(npmPackage, version, { registry });
  assert.equal((await update(incompatible)).result.error.code, 'incompatible-version');
  assert.equal((await update(older)).result.error.code, 'invalid-spec');
  assert.equal((await pluginBuild(installed)).version, older);
  const before = await readFile(pkgPath, 'utf8');
  const failed = await update(damaged);
  assert.equal(failed.result.application, 'failed');
  assert(downloads.includes(damaged));
  assert.equal(await readFile(pkgPath, 'utf8'), before);
  assert.equal((await pluginBuild(installed)).version, older);
  const upgraded = await update(pkg.version);
  assert(upgraded.result.changed, '升级失败 ' + (upgraded.result.error?.code ?? upgraded.step));
  assert.equal((await pluginBuild(installed)).version, pkg.version);
  assert.equal((await update(older)).result.error.code, 'invalid-spec');
  const saved = await readJson(pkgPath);
  assert.equal(saved.dependencies[npmPackage], pkg.version);
  assert(saved.dsh.profile.bundles.includes(npmPackage));
  assert(!saved.dsh.profile.bundles.includes(gitPackage));
  assert(downloads.includes(older) && downloads.includes(pkg.version));
  await writeFile(join(home, 'registry-check.json'), JSON.stringify({ from: older, to: pkg.version,
    listed: true, damagedRejected: true, incompatibleBlocked: true, downgradeBlocked: true, archiveSha256: createHash('sha256').update(current).digest('hex') }));
} finally {
  server.close();
  await ctx.fiber.dispose();
}
