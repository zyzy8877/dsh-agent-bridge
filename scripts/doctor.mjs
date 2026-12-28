// 只读诊断：一次列出桥接从宿主准入到 Codex 连接的全部检查项，有问题时退出码非零。不修改任何文件或配置。
//   node scripts/doctor.mjs
import { readFile, realpath } from 'node:fs/promises';
import { pluginBuild } from './plugin-build.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readBridgeConfig, readLocalToken, relaunchInHostRuntime, readPatchEntries, findPatchEntry, sandboxPolicyOverrideIssues, readPersistenceSchema, readUpgradeNotes, upgradeNotesSince } from './host-runtime.mjs';
import { builtinPatchPath, hostRequire, installedPluginDirectory, profilePatchPath } from './host-location.mjs';
import { readAccessKeyFile } from '../src/access-keys.mjs';
import { consumedEventFields, consumedSessionEventTypes, eventSchemaIssues, supportedSchemaFormat } from '../src/host-event-fields.mjs';

relaunchInHostRuntime();
const { DatabaseSync } = await import('node:sqlite');
const host = hostRequire();
const codexHome = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex');
const pluginRoot = installedPluginDirectory();
const checks = [];
const context = {};

async function check(name, inspect) {
  try {
    const [ok, detail] = await inspect();
    checks.push({ name, ok, detail });
  } catch (fault) {
    checks.push({ name, ok: false, detail: String(fault.message).split('\n')[0] });
  }
}

await check('宿主准入', async () => {
  const hostVersion = host('@deepseek-ai/dsh/package.json').version;
  context.manifest = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'));
  const rejection = host('@deepseek-ai/dsh-app-boot').evaluatePluginCompatibility(context.manifest);
  const tested = context.manifest.peerDependencies?.['@deepseek-ai/dsh'];
  // 没有 engines.dsh 的旧版插件，宿主按依赖声明里的精确版本判断。
  const declared = context.manifest.engines?.dsh ?? tested;
  if (rejection) return [false, '已安装插件声明支持宿主 ' + declared + '，当前是 ' + hostVersion + '，桥接不会加载；在仓库运行 scripts/adopt-host-version.mjs 适配后重新安装'];
  // 范围内但未实测不算问题：能否派发由桥接的启动自检决定，结果见下面的“运行状态”。
  return [true, '宿主 ' + hostVersion + ' 在声明范围 ' + declared + ' 内，' + (tested === hostVersion
    ? '已实测'
    : '实测版本是 ' + tested + '，当前版本未实测；可在仓库运行 scripts/adopt-host-version.mjs 复核')];
});

// 当前宿主不是实测过的那一版时，列出宿主在这之后新增的升级说明：判断要不要适配先看这些。只提供信息，不算问题。
await check('宿主升级说明', async () => {
  const baseline = JSON.parse(await readFile(new URL('../host-upgrade-notes.json', import.meta.url), 'utf8'));
  const hostVersion = host('@deepseek-ai/dsh/package.json').version;
  if (baseline.hostVersion === hostVersion) return [true, '当前宿主就是记录清单时的 ' + hostVersion + '，没有新增条目'];
  const added = upgradeNotesSince(baseline, await readUpgradeNotes());
  if (!added.length) return [true, '自 ' + baseline.hostVersion + ' 以来没有新增条目'];
  return [true, '自 ' + baseline.hostVersion + ' 以来新增 ' + added.length + ' 条，适配前逐条看：\n' + added.map(note => '    ' + note.id + ' — ' + note.description).join('\n')];
});

await check('已安装插件', async () => {
  context.build = await pluginBuild(pluginRoot);
  return [true, context.build.version + '，' + context.build.distribution + '，源码指纹 ' + context.build.sourceFingerprint.slice(0, 12)];
});

await check('桥接配置', async () => {
  const config = await readBridgeConfig();
  context.port = config.port; context.databasePath = config.stateDatabasePath; context.accessKeyPath = config.accessKeyPath;
  context.legacyBridgeRoots = config.testCacheRoots ?? [];
  const unusable = [];
  for (const root of config.allowedRoots) {
    await realpath(root).catch(fault => { unusable.push(root + '（' + fault.code + '）'); });
  }
  const listening = '监听 ' + config.listenHost + ':' + config.port;
  // 失效的根目录不授权任何目录，其余根目录照常生效；留在配置里只会让人误以为它还管用。
  return unusable.length ? [false, listening + '；allowedRoots 中有失效的目录：' + unusable.join('、')] : [true, listening];
});

await check('本机令牌', async () => {
  context.token = await readLocalToken();
  return context.token ? [true, '已生成'] : [false, '凭据中没有 codex-bridge/mcp-access；需启动一次 Harness 生成'];
});

await check('Codex 配置', async () => {
  const text = await readFile(join(codexHome, 'config.toml'), 'utf8').catch(fault => { if (fault.code === 'ENOENT') return ''; throw fault; });
  if (!text.includes('[mcp_servers.harness_desktop]')) return [false, 'config.toml 中没有 harness_desktop'];
  if (!context.token) return [false, '本机令牌不可用，无法核对'];
  return text.includes(context.token) ? [true, 'harness_desktop 的令牌与插件一致'] : [false, '令牌与插件不一致，本机 Codex 调用会返回 401'];
});

await check('桥接进程', async () => {
  if (!context.token || !context.port) return [false, '缺少令牌或端口，跳过'];
  const response = await fetch('http://127.0.0.1:' + context.port + '/health', { headers: { authorization: 'Bearer ' + context.token }, signal: AbortSignal.timeout(3000) })
    .catch(() => null);
  if (!response) return [false, '端口 ' + context.port + ' 无响应：Harness 未运行，或宿主拒绝加载桥接'];
  if (response.status !== 200) return [false, '健康探针返回 HTTP ' + response.status];
  const health = await response.json();
  context.running = true;
  if (context.build && health.buildFingerprint !== context.build.sourceFingerprint) return [false, '运行中的是 ' + health.version + '，与已安装构建不一致，需重启 Harness'];
  return [true, '运行中 ' + health.version];
});

await check('运行状态', async () => {
  if (!context.running) return [false, '桥接未运行，跳过'];
  const response = await fetch('http://127.0.0.1:' + context.port + '/mcp', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + context.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'harness_status', arguments: {} } }),
  });
  const status = JSON.parse((await response.json()).result.content[0].text);
  context.runningRootCount = status.testCapabilities?.additionalWritableRootCount;
  const problems = [];
  if (status.startupFailure) problems.push('启动失败（' + status.startupFailure.at + '）：' + status.startupFailure.message + '；重启 Harness 后再查');
  if (status.hostContract?.satisfied === false) problems.push('宿主接口缺失：' + status.hostContract.missing.join(', '));
  if (!status.compatible) problems.push('桥接处于不兼容状态，变更类工具会被拒绝');
  if (status.queueFailure) problems.push('队列已停止派发：' + status.queueFailure);
  for (const issue of status.eventShape?.issues ?? []) problems.push('宿主事件 ' + issue.type + ' 缺少字段 ' + issue.fields.join(', ') + '，相关阶段已停住，需要适配');
  if (problems.length) return [false, problems.join('；')];
  // 0.7.0 之前的版本不报告宿主契约，不能据此声称已满足。
  return [true, '兼容，队列正常，' + (status.hostContract ? '宿主契约满足' : '运行中的版本不报告宿主契约')];
});

// 启动自检只能核对事件名，字段要等事件到了才知道缺不缺。宿主随应用包发布了结构定义，这里对着它事先核对：
// 宿主自动更新后，不用等任务跑起来就能知道桥接读取的字段还在不在。
await check('会话事件结构', async () => {
  const schema = await readPersistenceSchema();
  if (!schema) return [true, '未核对：宿主没有附带结构定义文件'];
  if (schema.formatVersion !== supportedSchemaFormat) return [true, '未核对：结构定义的格式版本是 ' + schema.formatVersion + '，本脚本认识的是 ' + supportedSchemaFormat];
  const issues = eventSchemaIssues(schema);
  if (issues.length) return [false, '宿主的事件结构与桥接读取的不一致：' + issues.join('；') + '；需要适配'];
  return [true, '桥接读取的 ' + consumedSessionEventTypes.length + ' 种事件、' + consumedEventFields.length + ' 个字段都在宿主的结构定义里'];
});

await check('DSH 额外可写目录', async () => {
  // 用宿主自己的校验函数逐个检验，保证与运行时的判定一致。
  const { workspaceWritableRoots } = await import(host.resolve('@deepseek-ai/dsh-sandbox'));
  const rootFault = directory => {
    try { workspaceWritableRoots({ mode: 'workspace-write', workspaceRoot: '/', additionalWritableRoots: [directory] }); return undefined; }
    catch (fault) { return String(fault.message).split('\n')[0]; }
  };
  const { rootCount, issues } = sandboxPolicyOverrideIssues({
    override: findPatchEntry(await readPatchEntries(profilePatchPath()), 'sandbox-policy'),
    builtin: findPatchEntry(await readPatchEntries(builtinPatchPath), 'sandbox-policy'),
    legacyBridgeRoots: context.legacyBridgeRoots, runningRootCount: context.runningRootCount, rootFault,
  });
  if (issues.length) return [false, issues.join('；')];
  if (!rootCount) return [true, '未配置：写入模式下工作目录之外只有临时目录可写'];
  return [true, rootCount + ' 个目录，宿主校验通过' + (context.runningRootCount === undefined ? '' : '，运行中已生效')];
});

await check('状态库', async () => {
  if (!context.databasePath) return [false, '缺少配置，跳过'];
  const db = new DatabaseSync(context.databasePath, { readOnly: true });
  try {
    const count = sql => db.prepare(sql).get().count;
    return [true, count('SELECT count(*) AS count FROM plans') + ' 个计划，其中 ' + count('SELECT count(*) AS count FROM plans WHERE unfinished = 1') + ' 个未结束'];
  } finally { db.close(); }
});

await check('远程 key', async () => {
  if (!context.accessKeyPath) return [false, '缺少配置，跳过'];
  const keys = readAccessKeyFile(context.accessKeyPath);
  return [true, keys.length ? keys.length + ' 把：' + keys.map(key => key.name).join(', ') : '没有远程 key，只有本机可访问'];
});

for (const item of checks) console.log((item.ok ? '✓ ' : '✗ ') + item.name + '：' + item.detail);
const failed = checks.filter(item => !item.ok).length;
console.log(failed ? '\n' + failed + ' 项需要处理。' : '\n全部正常。');
process.exitCode = failed ? 1 : 0;
