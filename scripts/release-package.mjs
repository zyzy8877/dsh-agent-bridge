import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import manifest from '../package.json' with { type: 'json' };
import { npmPackage } from '../src/bridge-config.mjs';
import { sourceFingerprint } from '../src/package-fingerprint.mjs';
import { releaseVersion } from './check-release-tag.mjs';
import { npmPatch } from './plugin-build.mjs';

export const registry = 'https://registry.npmjs.org/';
export const archiveName = 'dsh-agent-bridge.tgz';
export const assets = [archiveName, 'SHA256SUMS', 'release-manifest.json'];
export const repository = 'zyzy8877/dsh-agent-bridge';

export function describePackage(bytes) {
  return {
    package: npmPackage, version: manifest.version, channel: releaseVersion(manifest.version).channel,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    runId: process.env.GITHUB_RUN_ID ?? 'local', host: manifest.peerDependencies['@deepseek-ai/dsh'],
    sourceFingerprint: sourceFingerprint('.'), filename: archiveName,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
}

// 在每个有写权限的作业中重新核对归档与当前检出，不能只依赖下载目录内的校验文件。
export async function verifyCandidate() {
  const path = 'dist/' + archiveName;
  const release = describePackage(await readFile(path));
  assert.deepEqual(JSON.parse(await readFile('dist/release-manifest.json', 'utf8')), release);
  assert.equal(await readFile('dist/SHA256SUMS', 'utf8'), release.sha256 + '  ' + archiveName + '\n');
  const extract = file => execFileSync('tar', ['-xOzf', path, 'package/' + file], { encoding: 'utf8' });
  const pkg = JSON.parse(extract('package.json'));
  assert.equal(pkg.name, npmPackage);
  assert.equal(pkg.version, release.version);
  assert.equal(pkg.repository.url, 'git+https://github.com/' + repository + '.git');
  assert.deepEqual(pkg.publishConfig, { access: 'public', registry });
  for (const field of ['private', 'scripts', 'dependencies', 'devDependencies']) assert(!(field in pkg));
  assert.equal(pkg.main, 'dist/index.js');
  assert.deepEqual(pkg.engines, manifest.engines);
  assert.deepEqual(pkg.peerDependencies, manifest.peerDependencies);
  assert.equal(extract('cordis.patch.yml'), npmPatch(await readFile('cordis.patch.yml', 'utf8')));
  assert.equal(JSON.parse(extract('dist/build-info.json')).sourceFingerprint, release.sourceFingerprint);
  return release;
}
