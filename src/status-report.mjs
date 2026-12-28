import { missingHostServices } from './host-contract.mjs';
import { defaultSandboxPolicy } from './harness.mjs';

// harness_status 的内容：版本、宿主就绪情况、执行策略、活动与访问状态。只读各模块此刻的状态，不改任何东西。
// 字段名与结构是 MCP 接口的一部分，诊断脚本、升级脚本和 Codex 侧的技能都在读，不能随意改。
// hostState 由插件入口维护：启动自检的结果，以及宿主服务就绪后启动步骤失败的原因。
export async function statusReport({ versions, ctx, config, hostState, queue, store, executor, bindings, journal, accessKeys, endpoint }) {
  const adapter = executor.selfReport();
  return {
    pluginVersion: versions.plugin, harnessVersion: versions.harness, testedHarnessVersion: versions.tested, compatible: queue.compatible, running: !queue.closed,
    buildFingerprint: versions.buildFingerprint, distribution: versions.distribution,
    missingServices: missingHostServices(ctx),
    hostContract: hostState.contract,
    startupFailure: hostState.startupFailure,
    // 运行中读到的宿主事件缺少必需字段时记在这里，空列表表示尚未发现问题。事先核对见诊断脚本的“会话事件结构”。
    eventShape: { issues: [...queue.eventShapeIssues.values()] },
    allowedRoots: config.allowedRoots, queueFailure: queue.failure, planCount: store.stageOverview({ limit: 0 }).planCount,
    groupingIssueCount: 0,
    workspaceHistoryAvailable: adapter.workspaceHistoryAvailable,
    executionPolicy: { sandbox: 'dsh', approval: 'dsh', defaultMaxSteps: null, workspacePreflight: 'directory', stageAccess: 'declared-not-enforced; mismatch reported as accessMismatch', workspaceRecovery: 'existing-only', fileReview: 'codex-task-scoped', automaticWorkspaceScan: false, modelCapabilities: null, modelManagedBy: 'dsh' },
    // 缓存目录白名单在 DSH 配置文件的 sandbox-policy 里维护，桥接不持有也不修改；这里只读报告运行中生效的条数。
    // 宿主遇到名称不匹配的覆盖条目只告警并跳过，插件照常加载，所以需要这个数字来确认配置真的生效。
    // 同时列出目录本身：派发前要据此判断构建、测试会不会写到白名单以外而触发提权审批，远端设备无法在本机跑诊断脚本。
    testCapabilities: (() => {
      const { mode, additionalWritableRoots } = defaultSandboxPolicy(ctx);
      return { managedBy: 'dsh', defaultMode: mode, additionalWritableRootCount: additionalWritableRoots.length, additionalWritableRoots };
    })(),
    sessionReadTimings: adapter.sessionReadTimings,
    taskContracts: { version: 1, finalReviewRequired: true },
    sessionPolicy: { key: 'codexThreadId', automaticCreation: false, firstBinding: 'explicit-user-request', bindings: bindings.ready },
    activity: await executor.activity(bindings.ready),
    logging: journal.state(),
    access: (() => {
      const keys = accessKeys.current();
      return { listenHost: config.listenHost, port: config.port, keyFile: accessKeys.path, keyFileValid: keys.valid, keyFileIssue: keys.issue,
        keyNames: keys.keys.map(key => key.name), localTokenScope: 'loopback-only', ...endpoint.accessState() };
    })(),
  };
}
