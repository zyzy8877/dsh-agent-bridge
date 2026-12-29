import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sourceFingerprint } from './package-fingerprint.mjs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import harnessPackage from '@deepseek-ai/dsh/package.json' with { type: 'json' };
import bridgePackage from '../package.json' with { type: 'json' };
import schema from '@deepseek-ai/schemastery';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { openPlanStore } from './plan-store.mjs';
import { bridgeId, bridgePackages, bridgePatch, previousBridgeId } from './bridge-config.mjs';
import { bridgeStoragePaths } from './storage-paths.mjs';
import { PlanQueue } from './queue.mjs';
import { HarnessSessions } from './harness.mjs';
import { listenMcp } from './mcp.mjs';
import { watchAccessKeys } from './access-keys.mjs';
import { DiagnosticJournal } from './diagnostics.mjs';
import { WorkspaceRegistrations } from './workspace-registrations.mjs';
import { SessionBindings } from './session-bindings.mjs';
import { hostServiceNames, inspectHostContract, inspectHostExports } from './host-contract.mjs';
import { statusReport } from './status-report.mjs';

export const name = bridgeId;
export const inject = ['credentials'];
const storageDefaults = bridgeStoragePaths(resolveDshHome());
export const Config = schema.object({
  port: schema.natural().min(1024).max(65535).default(21986),
  // 首次安装只允许本机连接，远程访问须由用户显式选择监听地址。
  listenHost: schema.string().default('127.0.0.1'),
  accessKeyPath: schema.string().default(storageDefaults.accessKeyPath),
  stateDatabasePath: schema.string().default(storageDefaults.stateDatabasePath),
  allowedRoots: schema.array(String).default([]),
  workspaceRegistrationPath: schema.string().default(storageDefaults.workspaceRegistrationPath),
  bindingRegistryPath: schema.string().default(storageDefaults.bindingRegistryPath),
  sessionBindings: schema.array(schema.object({ codexThreadId: schema.string().required(), sessionId: schema.string().required(), cwd: schema.string().required() })).default([]),
  logDirectory: schema.string().default(join(resolveDshHome(), 'logs', 'codex-bridge')),
  logMaxFileBytes: schema.natural().min(65536).max(4 * 1024 * 1024).default(1024 * 1024),
  logRetentionDays: schema.natural().min(1).max(30).default(7),
  logRetainedArchives: schema.natural().min(1).max(10).default(5),
  diagnosticRetainedBundles: schema.natural().min(1).max(10).default(3),
});
// 计划状态存在 SQLite，插件不导入早期版本的 JSON 状态文件。旧文件仍有计划而新库为空时拒绝启动：
// 否则旧计划从视野中消失，旧 requestId 的重试会被当成新计划派发。
async function assertLegacyPlansMigrated(store, databasePath) {
  if (store.stageOverview({ limit: 0 }).planCount > 0) return;
  const legacyPath = join(dirname(databasePath), 'codex_bridge.json');
  let text;
  try { text = await readFile(legacyPath, 'utf8'); }
  catch (fault) { if (fault.code === 'ENOENT') return; throw fault; }
  let legacyPlanCount;
  try { legacyPlanCount = Object.keys(JSON.parse(text).tables?.plans ?? {}).length; }
  catch { legacyPlanCount = undefined; }
  if (legacyPlanCount === 0) return;
  throw new Error('PLAN_STORE_MIGRATION_REQUIRED: 旧计划文件 ' + legacyPath + ' 仍有计划，状态库为空；请先人工迁移，或移走旧文件后从空库开始');
}
// 凭据键是持久化标识。更换插件 ID 后仍要复用各客户端正在使用的令牌。
const tokenKey = credentialKey('codex-bridge', 'mcp-access');
const distribution = typeof __BRIDGE_BUILD_ID__ === 'string' ? 'release' : 'source';
const buildFingerprint = typeof __BRIDGE_BUILD_ID__ === 'string'
  ? __BRIDGE_BUILD_ID__ : sourceFingerprint(fileURLToPath(new URL('../', import.meta.url)));

// ID 改名后，宿主会跳过旧 ID 的补丁。只在旧配置上补做同一份 schema 校验，不改写用户文件。
async function effectiveConfig(ctx, config) {
  const profile = ctx.get('profileContext');
  if (!profile) return config;
  // 必须在打开数据库和监听端口前拒绝同一 profile 重复装载。
  if (bridgePackages.every(pkg => profile.startedBundles.includes(pkg))) {
    throw new Error('同一 DSH 配置不能同时启用 Git 和 npm 桥接');
  }
  const { loadOptionalPatches } = await import('@deepseek-ai/dsh-app-boot');
  const files = [profile.patchPath, join(profile.home, 'cordis.patch.yml'), ...profile.overlayPaths];
  const patch = bridgePatch(files.map(file => loadOptionalPatches('dsh', file) ?? []));
  if (patch?.id !== previousBridgeId) return config;
  if (patch.disabled) throw new Error('旧版桥接已停用，请先把配置 ID 改成 dsh-agent-bridge，再按需启用');
  if (Object.keys(patch).some(key => !['id', 'name', 'config', 'disabled'].includes(key))) {
    throw new Error('旧版桥接有额外的宿主配置，请先把配置 ID 改成 dsh-agent-bridge');
  }
  ctx.logger.warn('桥接沿用旧配置。请将 cordis.patch.yml 中的 id: codex-bridge 改为 id: dsh-agent-bridge');
  return Config(patch.config ?? {});
}

export async function apply(ctx, hostConfig) {
  const config = await effectiveConfig(ctx, hostConfig);
  const harnessVersion = harnessPackage.version;
  // 实测过的宿主版本，只用于报告。宿主是否加载插件由 engines.dsh 的范围决定，能否派发由下面的启动自检决定，这里不比较版本号。
  const testedHarnessVersion = bridgePackage.peerDependencies['@deepseek-ai/dsh'];
  bridgeStoragePaths(resolveDshHome(), config);
  if (!isAbsolute(config.logDirectory)) throw new Error('logDirectory must be an absolute directory');
  const journal = await new DiagnosticJournal({
    directory: config.logDirectory, pluginVersion: bridgePackage.version, maxFileBytes: config.logMaxFileBytes,
    retentionDays: config.logRetentionDays, retainedArchives: config.logRetainedArchives, retainedBundles: config.diagnosticRetainedBundles,
    onFailure: fault => ctx.logger.warn('Codex bridge diagnostic logging unavailable: ' + (fault.error_code ?? fault.error_name)),
  }).initialize();
  journal.record('INFO', 'plugin.starting', { harness_version: harnessVersion, tested_harness_version: testedHarnessVersion, port: config.port });
  // 密钥文件不合法时远程密钥全部失效；每次文件变化只记录一次。
  const accessKeys = watchAccessKeys(config.accessKeyPath, fault => journal.record('WARN', 'access.keys.invalid', { fault }));
  let store;
  let queue;
  let endpoint;
  let reconcileTimer;
  // contract：宿主服务就绪前尚未检查，satisfied 为 null 表示未检查。
  // startupFailure：宿主服务就绪后的启动步骤失败时记录原因；Cordis 会撤销已安装的约束，桥接保持不兼容。
  const hostState = { contract: { checked: false, satisfied: null, missing: [] }, startupFailure: null };
  const versions = { plugin: bridgePackage.version, harness: harnessVersion, tested: testedHarnessVersion, buildFingerprint, distribution };
  let shutdownPromise;
  const subscriptions = [];
  const shutdown = () => shutdownPromise ??= (async () => {
    journal.record('INFO', 'plugin.stopping');
    clearInterval(reconcileTimer);
    for (const unsubscribe of subscriptions) unsubscribe();
    const failures = [];
    for (const close of [() => endpoint?.close(), () => queue?.close(), () => store?.close()]) {
      try { await close(); }
      catch (fault) { failures.push(fault); journal.record('ERROR', 'plugin.stop.failed', { fault }); }
    }
    journal.record('INFO', 'plugin.stopped');
    await journal.close();
    if (failures.length) throw new AggregateError(failures, 'Codex bridge shutdown did not finish cleanly');
  })();
  try {
    store = openPlanStore(config.stateDatabasePath);
    await assertLegacyPlansMigrated(store, config.stateDatabasePath);
    await ctx.credentials.modifyRecord(tokenKey, existing => existing ?? ({ kind: 'grant', payload: { token: randomBytes(32).toString('hex') } }));
    const credential = await ctx.credentials.readRecord(tokenKey);
    if (credential?.kind !== 'grant' || typeof credential.payload.token !== 'string' || credential.payload.token.length < 32) {
      throw new Error('Codex bridge credential has an invalid format');
    }
    const workspaceRegistrations = new WorkspaceRegistrations(config.workspaceRegistrationPath);
    const executor = new HarnessSessions(ctx, () => queue?.wake(), workspaceRegistrations);
    const bindings = new SessionBindings(config.bindingRegistryPath);
    await bindings.load(config.sessionBindings ?? []);
    queue = new PlanQueue({
      store, executor, allowedRoots: config.allowedRoots, sessionBindings: bindings, compatible: false, journal,
      reportFailure: () => ctx.logger.error('Codex bridge queue stopped; consult its local diagnostic logs'),
    });
    endpoint = await listenMcp({
      queue, token: credential.payload.token, port: config.port, host: config.listenHost, journal, buildFingerprint,
      remoteKeys: () => accessKeys.current().keys,
      diagnostics: () => statusReport({ versions, ctx, config, hostState, queue, store, executor, bindings, journal, accessKeys, endpoint }),
    });
    journal.record('INFO', 'plugin.listening', { port: endpoint.port });
    accessKeys.current();
    subscriptions.push(...executor.watchHost(ctx, (sessionId, fault) => {
      if (!queue.ownsSession(sessionId)) return;
      executor.noteRuntimeError(sessionId, fault);
      journal.record('ERROR', 'stage.agent.failed', { session_id: sessionId, fault });
      queue.wake();
    }));
    // Jobs can settle without a new root-session event. This is a bounded local
    // reconciliation tick; it never prompts the model or bypasses review gates.
    reconcileTimer = setInterval(() => queue.wake(), 2000);
    reconcileTimer.unref();
    ctx.effect(() => shutdown, name + '.shutdown');
    const attachHostServices = async runtimeCtx => {
      hostState.startupFailure = null;
      executor.attachHost(runtimeCtx);
      const missing = [...inspectHostContract(runtimeCtx), ...await inspectHostExports()];
      hostState.contract = { checked: true, satisfied: missing.length === 0, missing };
      if (missing.length) {
        // 宿主接口缺失时不启动队列：桥接保持不兼容，MCP 只读工具仍可用，变更类工具被拒绝。
        journal.record('ERROR', 'host.contract.unsatisfied', { missing_count: missing.length });
        ctx.logger.warn('Codex bridge disabled; missing host interfaces: ' + missing.join(', '));
        return;
      }
      try {
        await workspaceRegistrations.load([
          ...executor.registeredWorkspacePaths(),
          ...store.planWorkingDirectories(),
          ...bindings.registrations.map(binding => binding.cwd),
        ]);
      } catch (fault) {
        // 分组元数据故障只关闭创建能力，不取消运行中的会话，也不全局停用任务恢复。
        journal.record('WARN', 'workspace.grouping.failed', { fault });
        ctx.logger.warn('Workspace path history unavailable; creation denied while existing-session recovery continues');
      }
      runtimeCtx.effect(() => () => {
        queue.detachHost();
        journal.record('INFO', 'plugin.services.detached');
      }, name + '.session-services');
      // 启动对账失败由队列记录并在后续唤醒中重试，不再让桥接停在不兼容状态直到重启。
      await queue.start();
      if (!queue.failure) journal.record('INFO', 'plugin.ready', { port: config.port, plan_count: store.stageOverview({ limit: 0 }).planCount });
    };
    // 启动步骤的任何失败都写入日志与状态，否则 Cordis 撤销约束后只剩“不兼容”，看不到原因。
    ctx.inject(hostServiceNames, runtimeCtx => attachHostServices(runtimeCtx).catch(fault => {
      // 失败可能发生在置为就绪之后；显式退回未就绪，变更类工具才会统一拒绝。
      queue.detachHost();
      hostState.startupFailure = { at: new Date().toISOString(), errorName: fault?.name ?? 'Error', errorCode: typeof fault?.code === 'string' ? fault.code : null,
        message: String(fault?.message ?? fault).slice(0, 500) };
      journal.record('ERROR', 'plugin.services.failed', { fault });
      ctx.logger.error('Codex bridge startup failed after host services attached: ' + hostState.startupFailure.message);
      throw fault;
    }));
    ctx.logger.info('Codex bridge listening on ' + config.listenHost + ':' + endpoint.port + '; harness=' + harnessVersion + ', tested=' + testedHarnessVersion);
  } catch (error) {
    journal.record('ERROR', 'plugin.start.failed', { fault: error, port: config.port });
    await shutdown();
    throw error;
  }
}
