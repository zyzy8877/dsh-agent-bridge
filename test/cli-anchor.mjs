// 仅在独立的原生测试子进程中使用。把桌面 app.asar 的路径映射到已安装的官方 CLI，
// 同一组检查仍然加载 DSH 实际导出的类型、补丁、持久化结构和宿主模块。
import { createRequire, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
export * from '../scripts/host-location.mjs';

export const hostAnchor = process.env.BRIDGE_NATIVE_ANCHOR;
export const hostRequire = () => createRequire(hostAnchor);
export const hostYaml = () => hostRequire()('yaml');
export const persistenceSchemaPath = join(dirname(hostAnchor), 'docs/persistence-schema.json');
const desktopLocation = new URL('../scripts/host-location.mjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url === desktopLocation ? { url: import.meta.url, shortCircuit: true } : resolved;
  },
});
