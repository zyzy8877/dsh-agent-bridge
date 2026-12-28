import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// 打包工具可能重排清单或去掉开发字段。只把决定运行行为的字段纳入同一份源码指纹。
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function sourceFingerprint(root) {
  const { name, version, type, main, exports, engines, dependencies, peerDependencies, peerDependenciesMeta, dsh } =
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = canonical({ name, version, type, main, exports, engines, dependencies, peerDependencies, peerDependenciesMeta, dsh });
  const files = readdirSync(join(root, 'src')).filter(file => file.endsWith('.mjs')).sort().map(file => 'src/' + file);
  if (!files.includes('src/index.mjs')) throw new Error('缺少源码入口 src/index.mjs');
  const hash = createHash('sha256').update(JSON.stringify(manifest));
  for (const file of ['cordis.patch.yml', ...files]) {
    const bytes = readFileSync(join(root, file));
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}
