import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm, symlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

test('升级门禁拒绝缺失或指纹错误的回归构建，不启动测试会话', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-regression-gate-'));
  try {
    await mkdir(join(root, 'scripts')); await mkdir(join(root, 'dist'));
    await mkdir(join(root, 'src'));
    for (const filename of ['storage-paths.mjs', 'bridge-config.mjs']) {
      await copyFile(new URL('../src/' + filename, import.meta.url), join(root, 'src', filename));
    }
    for (const filename of ['binding-regression.mjs', 'upgrade-preservation.mjs', 'host-runtime.mjs', 'host-location.mjs', 'profile-patch.mjs']) {
      await copyFile(new URL('../scripts/' + filename, import.meta.url), join(root, 'scripts', filename));
    }
    await writeFile(join(root, 'dist/build-info.json'), JSON.stringify({ version: 'test', regressionBundleSha256: '0'.repeat(64) }));
    const { verifyBindingRegression } = await import(pathToFileURL(join(root, 'scripts/binding-regression.mjs')).href);
    await assert.rejects(verifyBindingRegression(), /ENOENT/);
    await writeFile(join(root, 'dist/isolated-first-binding.mjs'), 'throw new Error("不得执行未验证文件");');
    await assert.rejects(verifyBindingRegression(), /隔离测试构建指纹不匹配/);
    // 安装包可能从符号链接路径运行；入口判断不能静默跳过门禁而返回成功。
    const alias = join(root, 'linked-scripts', 'binding-regression.mjs');
    await symlink(join(root, 'scripts'), join(root, 'linked-scripts'), 'junction');
    const rejected = spawnSync(process.execPath, [alias], { encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /隔离测试构建指纹不匹配/);
  } finally { await rm(root, { recursive: true }); }
});
