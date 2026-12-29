// 与正式发布共用步骤和实际候选包。两个远端均为内存对象，无令牌、无网络写入。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assets, verifyCandidate } from './release-package.mjs';
import { runReleaseStep } from './release-flow.mjs';

const pkg = await verifyCandidate();
// npm CLI 本身也要识别同一归档。隔离 HOME、强制离线及 dry-run，不继承登录或 OIDC 环境。
const directory = await mkdtemp(join(tmpdir(), 'bridge-dry-run-'));
try {
  const output = execFileSync('npm', ['publish', resolve('dist', pkg.filename), '--dry-run', '--offline', '--ignore-scripts',
    '--access=public', '--tag=' + pkg.channel, '--json', '--registry=http://127.0.0.1:1/'], {
    cwd: directory, encoding: 'utf8', timeout: 30000, env: { PATH: process.env.PATH, HOME: directory, CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(output);
  const checked = parsed[pkg.package] ?? parsed;
  assert.equal(checked.name, pkg.package);
  assert.equal(checked.version, pkg.version);
  assert.equal(checked.integrity, pkg.integrity);
} finally {
  await rm(directory, { recursive: true, force: true });
}

let release, metadata, uploads = 0, publications = 0, finalizations = 0;
const github = {
  description: 'CI rehearsal',
  find: () => release,
  create() {
    assert(!release);
    release = { id: 1, tag_name: 'v' + pkg.version, target_commitish: pkg.commit, draft: true,
      prerelease: pkg.channel === 'next', body: this.description, assets: [] };
    return release;
  },
  upload(id, name, bytes) {
    assert.equal(id, release.id);
    assert(release.draft);
    const asset = { name, state: 'uploaded', digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
    release.assets.push(asset);
    uploads++;
    return asset;
  },
  publish(id) {
    assert.equal(id, release.id);
    release.draft = false;
    finalizations++;
    return release;
  },
};
const npm = {
  read: () => metadata,
  download: () => readFile('dist/' + pkg.filename),
  publish(candidate) {
    assert(release.draft);
    assert.equal(release.assets.length, assets.length);
    assert.equal(candidate.sha256, pkg.sha256);
    metadata = { name: pkg.package, 'dist-tags': { [pkg.channel]: pkg.version },
      versions: { [pkg.version]: { dist: { integrity: pkg.integrity } } } };
    publications++;
  },
};
const step = stage => runReleaseStep(stage, pkg, { npm, github });
await step('draft');
await assert.rejects(step('finish'), /尚未验证/);
assert(release.draft);
const first = release.assets[0];
const digest = first.digest;
first.digest = 'sha256:wrong';
await assert.rejects(step('draft'), /附件冲突/);
first.digest = digest;
release.assets.pop();
await step('draft');
assert.equal(uploads, assets.length + 1);
await step('npm');
await assert.rejects(runReleaseStep('finish', pkg, { github, npm: { ...npm, download: () => Buffer.from('corrupt') } }), /下载包/);
assert(release.draft);
await step('npm');
await step('finish');
for (const stage of ['draft', 'npm', 'finish']) await step(stage);
assert.equal(release.draft, false);
assert.equal(publications, 1);
assert.equal(finalizations, 1);
assert.equal(uploads, assets.length + 1);
console.log('离线发布演练通过，附件、npm 回读、冲突拦截及重试均符合预期。');
