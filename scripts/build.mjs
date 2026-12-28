import { build } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const sourceHash = createHash('sha256');
for (const filename of (await readdir('src')).filter(name => name.endsWith('.mjs')).sort()) sourceHash.update(filename).update(await readFile('src/' + filename));
sourceHash.update(await readFile('package.json'));
const sourceFingerprint = sourceHash.digest('hex');
await build({
  entryPoints: ['src/index.mjs'], outfile: 'dist/index.js', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as createBundledRequire } from 'node:module'; const require = createBundledRequire(import.meta.url);" },
  legalComments: 'linked', sourcemap: false,
  define: { __BRIDGE_BUILD_ID__: JSON.stringify(sourceFingerprint) },
});
// 隔离回归与当前生产模块一起打包，已安装包无需源码树也能执行升级门禁。
await build({
  entryPoints: ['test/isolated-first-binding.mjs'], outfile: 'dist/isolated-first-binding.mjs', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as createBundledRequire } from 'node:module'; const require = createBundledRequire(import.meta.url);" },
  legalComments: 'linked',
});
await build({
  entryPoints: ['test/native-policy.mjs'], outfile: 'dist/native-policy.mjs', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as createBundledRequire } from 'node:module'; const require = createBundledRequire(import.meta.url);" },
  legalComments: 'linked',
});
await writeFile('dist/build-info.json', JSON.stringify({ version: JSON.parse(await readFile('package.json', 'utf8')).version, sourceFingerprint, rollbackCompatibility: 1,
  nativePolicySha256: createHash('sha256').update(await readFile('dist/native-policy.mjs')).digest('hex'),
  regressionBundleSha256: createHash('sha256').update(await readFile('dist/isolated-first-binding.mjs')).digest('hex'),
  bundleSha256: createHash('sha256').update(await readFile('dist/index.js')).digest('hex') }, null, 2) + '\n');
