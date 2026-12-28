// 桥接脚本对 DeepSeek Harness 桌面版安装布局的全部认识：应用包、自带运行时、内置命令行、随包的宿主模块，以及 Harness 主目录的结构。
// 这些都不是宿主的公开接口；桌面版改了布局时只改本文件。
// 本模块只拼路径，不访问文件，普通 Node 也能加载；真正读取应用包内的文件须在宿主运行时里进行（见 host-runtime.mjs）。
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const appBundle = '/Applications/DeepSeek Harness.app';
// 应用自带的运行时：带上 hostRuntimeEnv 启动时就是一个能读应用包（asar）的 Node。
export const appExecutable = join(appBundle, 'Contents/MacOS/DeepSeek Harness');
export const hostRuntimeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
// 内置的 dsh 命令行，安装与卸载插件经它完成。
export const cliExecutable = join(appBundle, 'Contents/Resources/runtime/cli/bin/dsh');

// 解析宿主模块的锚点：宿主各包（@deepseek-ai/*）以及宿主自己依赖的 yaml 都从这里解析。
export const hostAnchor = join(appBundle, 'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json');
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
export const installedPluginDirectory = (home = dshHome) => join(profileDirectory(home), 'node_modules/dsh-codex-bridge');
// 宿主的本地凭据文件，桥接的本机令牌存在里面。
export const credentialsPath = (home = dshHome) => join(home, '.credentials.yaml');
// 宿主工作区登记的存储文件，升级时作为受保护文件核对。
export const workspaceStoragePath = (home = dshHome) => join(home, 'storages/workspace.json');
