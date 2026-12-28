import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceFingerprint } from '../src/package-fingerprint.mjs';

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

export async function pluginBuild(root) {
  const manifest = await readJson(join(root, 'package.json'));
  const entry = manifest.main;
  if (manifest.name !== 'dsh-codex-bridge' || manifest.exports?.['.'] !== './' + entry ||
      manifest.dsh?.bundle?.patch !== './cordis.patch.yml') throw new Error('插件清单与入口不一致');
  // 开发检出里也可能有旧 dist，始终以实际加载的入口识别分发方式。
  if (entry === 'src/index.mjs') {
    return { distribution: 'source', version: manifest.version, sourceFingerprint: sourceFingerprint(root), rollbackCompatibility: 1 };
  }
  if (entry !== 'dist/index.js') throw new Error('未知的插件入口');
  const build = await readJson(join(root, 'dist/build-info.json'));
  if (build.version !== manifest.version || !/^[a-f0-9]{64}$/.test(build.sourceFingerprint)) {
    throw new Error('安装包版本或源码指纹异常');
  }
  const checks = [
    ['dist/index.js', build.bundleSha256],
    ['dist/isolated-first-binding.mjs', build.regressionBundleSha256],
    ['dist/native-policy.mjs', build.nativePolicySha256],
  ];
  // 早期预构建包没有记录补丁摘要。
  if (build.patchSha256) checks.push(['cordis.patch.yml', build.patchSha256]);
  for (const [file, expected] of checks) {
    const actual = createHash('sha256').update(await readFile(join(root, file))).digest('hex');
    if (actual !== expected) throw new Error('安装文件指纹不匹配 ' + file);
  }
  return { ...build, distribution: 'release' };
}

export async function verifyInstalledBuild(expectedRoot, installedRoot) {
  const expected = await pluginBuild(expectedRoot);
  const installed = await pluginBuild(installedRoot);
  if (expected.version !== installed.version || expected.sourceFingerprint !== installed.sourceFingerprint) {
    throw new Error('已安装插件与待核验源码版本或指纹不一致');
  }
  if (installed.distribution === 'release') {
    // 升级器从源码目录执行核验时，还要与本次构建的摘要核对，不能只信安装包自己的清单。
    const reference = expected.distribution === 'source'
      ? await readJson(join(expectedRoot, 'dist/build-info.json')) : expected;
    for (const key of ['sourceFingerprint', 'bundleSha256', 'regressionBundleSha256', 'nativePolicySha256', 'patchSha256']) {
      if (reference[key] !== installed[key]) throw new Error('安装文件与已验证构建不一致 ' + key);
    }
  }
  return installed;
}
