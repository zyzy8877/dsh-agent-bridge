import { isAbsolute, join } from 'node:path';

// 四个路径分别可配置。单独改库名或把库移到另一目录，不会移动绑定与工作区登记。
export function bridgeStoragePaths(home, config = {}) {
  const storage = join(home, 'storages');
  const paths = {
    stateDatabasePath: config.stateDatabasePath ?? join(storage, 'codex_bridge.sqlite'),
    bindingRegistryPath: config.bindingRegistryPath ?? join(storage, 'codex_bridge_bindings.json'),
    workspaceRegistrationPath: config.workspaceRegistrationPath ?? join(storage, 'codex_bridge_workspaces.json'),
    accessKeyPath: config.accessKeyPath ?? join(storage, 'codex_bridge_access.json'),
  };
  for (const [key, path] of Object.entries(paths)) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error(key + ' must be absolute');
  }
  return paths;
}
