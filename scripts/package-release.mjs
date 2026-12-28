import { createHash } from 'node:crypto';
import { execSync, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { strict as assert } from 'node:assert';
import manifest from '../package.json' with { type: 'json' };
import { verifyInstalledBuild } from './plugin-build.mjs';

// 只复制列出的运行文件，避免把旧构建、本机配置或之前的安装包递归装入新包。
const files = [
  ...manifest.files.filter(file => file !== 'src'),
  'src/access-keys.mjs', 'src/bridge-config.mjs', 'src/storage-paths.mjs', 'src/host-event-fields.mjs', 'src/package-fingerprint.mjs',
  'dist/index.js', 'dist/index.js.LEGAL.txt', 'dist/build-info.json',
  'dist/isolated-first-binding.mjs', 'dist/isolated-first-binding.mjs.LEGAL.txt', 'dist/native-policy.mjs',
];
const release = { ...manifest, main: 'dist/index.js', exports: { ...manifest.exports, '.': './dist/index.js' }, files };
// esbuild 已打入 SDK 和 Zod。宿主提供的 @deepseek-ai/* 仍保留 peer 声明。
for (const key of ['dependencies', 'devDependencies', 'pnpm', 'scripts']) delete release[key];

const staging = await mkdtemp(join(tmpdir(), 'bridge-release-'));
try {
  for (const file of files) {
    const target = join(staging, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file, target);
  }
  await writeFile(join(staging, 'package.json'), JSON.stringify(release, null, 2) + '\n');
  const verified = await verifyInstalledBuild('.', staging);
  // Windows 的 pnpm 可能是 .cmd。命令固定，不拼接路径、标签或用户参数。
  execSync('pnpm pack --silent', { cwd: staging, stdio: 'inherit' });
  const packed = join(staging, release.name + '-' + release.version + '.tgz');
  const entries = execFileSync('tar', ['-tzf', packed], { encoding: 'utf8' }).trim().split(/\r?\n/);
  assert.deepEqual(entries.sort(), ['package.json', ...files].map(file => 'package/' + file).sort(), '发布包文件清单不符');
  const bytes = await readFile(packed);
  const filename = 'dsh-codex-bridge.tgz';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join('dist', filename), bytes);
  await writeFile('dist/SHA256SUMS', sha256 + '  ' + filename + '\n');
  console.log(JSON.stringify({ filename, version: release.version, sourceFingerprint: verified.sourceFingerprint, sha256 }));
} finally {
  await rm(staging, { recursive: true, force: true });
}
