// 桥接脚本对 DeepSeek Harness 桌面版安装布局的全部认识：应用包、自带运行时、内置命令行、随包的宿主模块，以及 Harness 主目录的结构。
// 这些都不是宿主的公开接口；桌面版改了布局时只改本文件。
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve, posix, win32 } from 'node:path';
import { bridgePackages, gitPackage } from '../src/bridge-config.mjs';

// 从当前桌面运行时推导资源目录，允许用户把应用装到含中文和空格的非默认位置。
export function desktopLayout(platform, executable) {
  const paths = platform === 'win32' ? win32 : posix;
  if (!paths.isAbsolute(executable)) throw new Error('桌面应用可执行文件必须是绝对路径');
  const binaryDir = paths.dirname(executable);
  const appBundle = platform === 'win32' ? binaryDir : paths.dirname(paths.dirname(binaryDir));
  const resources = platform === 'win32'
    ? paths.join(appBundle, 'resources') : paths.join(appBundle, 'Contents', 'Resources');
  return { appBundle, resources };
}

// Codex 启动请求头脚本时会过滤 DSH_HOME。只有官方 desktop 安装目录能确定凭据归属。
export function clientHome(platform, script, configured) {
  const paths = platform === 'win32' ? win32 : posix;
  if (configured) {
    if (!paths.isAbsolute(configured)) throw new Error('DSH_HOME 必须是绝对路径');
    return configured;
  }
  for (const pkg of bridgePackages) {
    const suffix = paths.join('profiles', 'desktop', 'node_modules', pkg, 'scripts', 'mcp-client.mjs');
    if (paths.isAbsolute(script) && script.endsWith(paths.sep + suffix)) {
      return paths.resolve(script.slice(0, -suffix.length));
    }
  }
}

const defaultExecutable = process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'), 'Programs/DeepSeek Harness/DeepSeek Harness.exe')
  : '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
export const appExecutable = process.versions.electron ? process.execPath : defaultExecutable;
export const { appBundle, resources } = desktopLayout(process.platform, appExecutable);
export const hostRuntimeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
// 原有安装器仍只面向 macOS。直接安装和客户端接入都不调用内置 CLI。
export const cliExecutable = join(resources, 'runtime/cli/bin/dsh');

// 解析宿主模块的锚点：宿主各包（@deepseek-ai/*）以及宿主自己依赖的 yaml 都从这里解析。
export const hostAnchor = join(resources, 'app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json');
export const hostRequire = () => createRequire(hostAnchor);
// 宿主自己依赖的 YAML 解析器：解析补丁文件时与宿主用同一个。它是宿主的传递依赖，不是接口。
export const hostYaml = () => hostRequire()('yaml');
const hostPackages = dirname(dirname(hostAnchor));
// 内置组合包 dsh-base 的补丁文件：沙箱策略条目的内置配置在这里。
export const builtinPatchPath = join(hostPackages, 'dsh-base', 'cordis.patch.yml');
// 宿主随应用包发布的持久化结构定义：会话事件与会话头的字段。它不在包的 exports 里，只能按路径读取。
export const persistenceSchemaPath = join(hostPackages, 'dsh', 'docs', 'persistence-schema.json');

// 宿主随应用包发布的升级说明：每个版本目录下一个条目一个子目录，条目里的 guide.zh.md 开头有一句描述。
export const upgradeGuideDirectory = join(hostPackages, 'dsh', 'docs', 'upgrade-guide');

// Harness 主目录及其中的固定位置。
export const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
export const profileDirectory = (home = dshHome) => join(home, 'profiles/desktop');
export const profilePatchPath = (home = dshHome) => join(profileDirectory(home), 'cordis.patch.yml');
export function installedPluginDirectory(home = dshHome) {
  const modules = join(profileDirectory(home), 'node_modules');
  const installed = bridgePackages.filter(pkg => existsSync(join(modules, pkg, 'package.json')));
  if (installed.length > 1) throw new Error('检测到 Git 与 npm 两份桥接，请只保留一种安装来源');
  return join(modules, installed[0] ?? gitPackage);
}
// 宿主的本地凭据文件，桥接的本机令牌存在里面。
export const credentialsPath = (home = dshHome) => join(home, '.credentials.yaml');
// 宿主工作区登记的存储文件，升级时作为受保护文件核对。
export const workspaceStoragePath = (home = dshHome) => join(home, 'storages/workspace.json');
