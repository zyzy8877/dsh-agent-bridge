// 在宿主运行时里做的事：以应用自带的 Node 重新执行脚本，读取桥接配置、本机令牌、宿主的补丁文件与结构定义。
// 应用包和 Harness 主目录里各样东西的位置见 host-location.mjs。
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { bridgeStoragePaths } from '../src/storage-paths.mjs';
import { appExecutable, credentialsPath, dshHome, hostRequire, hostRuntimeEnv, hostYaml, persistenceSchemaPath, profilePatchPath, upgradeGuideDirectory } from './host-location.mjs';

// 宿主模块打包在 asar 内，普通 Node 读不到。不在宿主运行时中时，以应用自带 Node 重新执行当前脚本并沿用退出码。
export function relaunchInHostRuntime() {
  if (process.versions.electron) return;
  const outcome = spawnSync(appExecutable, process.argv.slice(1), { stdio: 'inherit', env: hostRuntimeEnv });
  if (outcome.error) {
    console.error('无法启动 Harness 自带的运行时：' + appExecutable + '（' + outcome.error.code + '）');
    process.exit(1);
  }
  process.exit(outcome.status ?? 1);
}

// DSH 的组合包、desktop profile、用户主目录按顺序生效。后面的配置整块替换，
// 不能拼接两份授权目录。只读诊断不依赖旧安装器特有的注释标记。
export function resolveBridgeConfig(home, profileEntries, homeEntries) {
  const profile = findPatchEntry(profileEntries, 'codex-bridge');
  const override = findPatchEntry(homeEntries, 'codex-bridge') ?? profile;
  if (override?.name && override.name !== 'dsh-codex-bridge') throw new Error('插件配置身份不一致');
  const config = override?.config ?? {};
  const port = config.port ?? 21986;
  const allowedRoots = config.allowedRoots ?? [];
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Array.isArray(allowedRoots) ||
      !allowedRoots.every(root => typeof root === 'string' && isAbsolute(root))) {
    throw new Error('请检查桥接端口和项目绝对路径');
  }
  return { ...config, port, listenHost: config.listenHost ?? '127.0.0.1', allowedRoots, ...bridgeStoragePaths(home, config) };
}

export async function readBridgeConfig(home = dshHome) {
  const profile = await readPatchEntries(profilePatchPath(home));
  const local = await readPatchEntries(join(home, 'cordis.patch.yml'));
  return resolveBridgeConfig(home, profile, local);
}

// 读取桥接存放在宿主凭据里的本机令牌；尚未生成时返回 undefined。须在宿主运行时中调用，调用方不得输出它。
export async function readLocalToken(home = dshHome) {
  const path = credentialsPath(home);
  const record = hostRequire()('@deepseek-ai/dsh-credentials-local').parseCredentialsDocument(await readFile(path, 'utf8'), path).records.get('codex-bridge/mcp-access');
  return record?.kind === 'grant' && typeof record.payload?.token === 'string' ? record.payload.token : undefined;
}

// 读取宿主随应用包发布的持久化结构定义。宿主没有附带这个文件时返回 undefined。文件在应用包内，须在宿主运行时中调用。
export async function readPersistenceSchema() {
  try { return JSON.parse(await readFile(persistenceSchemaPath, 'utf8')); }
  catch (fault) { if (fault.code === 'ENOENT') return undefined; throw fault; }
}

// 列出宿主升级说明的全部条目：编号是“版本目录/条目名”，附上条目开头的一句描述。宿主没有附带升级说明时返回空列表。
// 新版本的条目会散在多个更早的版本目录里，所以只能靠与上次适配时记下的清单做差来找出新增的。须在宿主运行时中调用。
export async function readUpgradeNotes() {
  const directories = await readdir(upgradeGuideDirectory, { withFileTypes: true }).catch(fault => { if (fault.code === 'ENOENT') return []; throw fault; });
  const notes = [];
  for (const version of directories.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    for (const topic of (await readdir(join(upgradeGuideDirectory, version))).sort()) {
      const text = await readFile(join(upgradeGuideDirectory, version, topic, 'guide.zh.md'), 'utf8').catch(() => '');
      notes.push({ id: version + '/' + topic, description: /^description:\s*"?(.*?)"?\s*$/m.exec(text)?.[1] ?? '' });
    }
  }
  return notes;
}

// 上次适配时记下的条目清单（仓库根目录的 host-upgrade-notes.json）里没有的条目，就是这之后宿主新增的。
export function upgradeNotesSince(baseline, notes) {
  const known = new Set(baseline.entries);
  return notes.filter(note => !known.has(note.id));
}

// 读取一个补丁文件的全部条目，只用于诊断：`!!js` 表达式不求值，按原文字符串返回。须在宿主运行时中调用。
export async function readPatchEntries(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (fault) { if (fault.code === 'ENOENT') return []; throw fault; }
  if (!text.trim()) return [];
  const document = hostYaml().parseDocument(text);
  if (document.errors.length) throw new Error('补丁 YAML 无法解析 ' + path);
  const entries = document.toJS() ?? [];
  if (!Array.isArray(entries)) throw new Error('补丁文件不是条目列表：' + path);
  return entries;
}

// 条目可能嵌在 insert 列表或分组的 config 列表里。带 insert 的条目是“往某个分组里插入”，它的 id 指向分组而不是定义。
export function findPatchEntry(entries, id) {
  const matches = [];
  function collect(rows) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (row.id === id && !row.insert) matches.push(row);
      if (Array.isArray(row.insert)) collect(row.insert);
      if (Array.isArray(row.config)) collect(row.config);
    }
  }
  collect(entries);
  if (matches.length > 1) throw new Error('同一补丁中有重复的 ' + id + ' 条目，请先合并配置');
  return matches[0];
}

// 检查用户对沙箱策略的覆盖条目。宿主对覆盖条目的 config 是整体替换；额外可写目录只要有一个不合规，
// 整条策略就被拒绝。这两种错误的表现分别是所有工具失效、所有写入模式的命令失败，所以要能提前点名是哪一项。
// rootFault(directory) 由调用方用宿主自己的校验函数实现，返回不合规原因或 undefined，保证与运行时判定一致。
// runningRootCount 是运行中的桥接报告的生效条数；桥接未运行或版本不报告时为 undefined，不做比较。
export function sandboxPolicyOverrideIssues({ override, builtin, legacyBridgeRoots = [], runningRootCount, rootFault }) {
  const issues = [];
  if (legacyBridgeRoots.length) {
    issues.push('桥接配置块里还有 ' + legacyBridgeRoots.length + ' 条 testCacheRoots，已不生效；迁到 sandbox-policy 的 additionalWritableRoots 后删除');
  }
  const roots = override?.config?.additionalWritableRoots ?? [];
  if (override) {
    const missing = Object.keys(builtin?.config ?? {}).filter(key => !Object.hasOwn(override.config ?? {}, key));
    if (missing.length) issues.push('覆盖条目缺少内置配置项 ' + missing.join('、') + '：config 是整体替换，不补上会改变沙箱策略的默认行为或使它无法启动');
    for (const directory of roots) {
      const fault = rootFault(directory);
      if (fault) issues.push('目录不合规：' + directory + '（' + fault + '）；补建该目录或从列表里去掉，否则所有写入模式的命令都会被拒绝');
    }
  }
  if (runningRootCount !== undefined && runningRootCount !== roots.length) {
    issues.push('配置里有 ' + roots.length + ' 个目录，运行中的 Harness 生效 ' + runningRootCount + ' 个；重启 Harness，仍不一致则检查覆盖条目的 id 与 name');
  }
  return { rootCount: roots.length, issues };
}
