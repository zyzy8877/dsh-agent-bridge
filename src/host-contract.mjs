import { consumedSessionEventTypes } from './host-event-fields.mjs';

// 桥接依赖的宿主服务及其方法。宿主接口仍在变化，启动时逐项检查，缺什么就明确列出，
// 不等到任务执行中途才报出难懂的 TypeError。
// 只存在于单个 Agent 对象上的接口启动时无对象可查，列在下方 agentScopedContract，
// 启动时由 inspectHostExports 对宿主导出的类逐项核对，运行时由 harness.mjs 在调用处给出明确错误码。
export const hostContract = {
  sessionController: ['create', 'rename', 'prompt', 'projections', 'cancel', 'updateQueue', 'resolveAgent'],
  sessions: ['get', 'flush'],
  sessionPersistence: ['stat', 'open'],
  agents: ['get', 'list'],
  jobs: ['list', 'kill'],
  workspaceRegistry: ['resolveByPath', 'resolveBySession', 'list', 'create'],
  sandboxPolicy: ['resolve'],
};

export const hostServiceNames = Object.keys(hostContract);

// 以属性而不是方法提供的成员，只检查存在。
export const hostProperties = {
  workspaceRegistry: ['archivedSessionIds', 'environments'],
};

// 属性上再调用的方法：服务 → 属性 → 方法。
export const hostPropertyMethods = {
  workspaceRegistry: { environments: ['mainDirectory'] },
};

// 桥接订阅的宿主通知。宿主没有可查询的事件登记表，启动时无法核对，只在这里登记并由单元测试保证与订阅处一致。
export const hostEvents = ['session/event', 'agent/status', 'agent/error'];

// 部分宿主上下文只能经 ctx.get 取服务，测试替身直接挂属性。
function hostService(ctx, name) {
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

// 取宿主服务的一个方法；服务未就绪或方法缺失时返回 undefined，由调用方决定如何降级。
export function hostMethod(ctx, serviceName, method) {
  const service = hostService(ctx, serviceName);
  return typeof service?.[method] === 'function' ? service[method].bind(service) : undefined;
}

// 尚未就绪的宿主服务，供 harness_status 报告。
export function missingHostServices(ctx) {
  return hostServiceNames.filter(service => !ctx.get(service));
}

// 挂在单个 Agent 上的宿主接口：包名 → 导出的类 → 原型方法。
export const agentScopedContract = {
  '@deepseek-ai/dsh-subagent': { SubagentRuntime: ['waitForTreeWork', 'interruptByUser'] },
};

const sessionEventPackage = '@deepseek-ai/dsh-session';

// 核对宿主包的导出：Agent 级接口所在的类，以及桥接读取的会话事件名。
// 宿主在声明的版本范围内升级后不会重新适配，这两项被改名或删除时要在启动时拦下，否则只表现为阶段迟迟不结束。
// 用动态导入：静态导入在宿主删掉导出时会让整个插件加载失败，报不出缺了什么。
// 包导入失败不向上抛，记为该包缺失，与其他缺失项一起由调用方停用队列并报告。
export async function inspectHostExports(importHostPackage = packageName => import(packageName)) {
  const missing = [];
  for (const [packageName, classes] of Object.entries(agentScopedContract)) {
    let exported;
    try { exported = await importHostPackage(packageName); }
    catch { missing.push(packageName); continue; }
    for (const [className, methods] of Object.entries(classes)) {
      for (const method of methods) {
        if (typeof exported[className]?.prototype?.[method] !== 'function') missing.push(packageName + ' ' + className + '.' + method);
      }
    }
  }
  let knownEventTypes;
  try { knownEventTypes = (await importHostPackage(sessionEventPackage)).KNOWN_SESSION_EVENT_TYPES; }
  catch { return [...missing, sessionEventPackage]; }
  if (typeof knownEventTypes?.has !== 'function') return [...missing, sessionEventPackage + ' KNOWN_SESSION_EVENT_TYPES'];
  return [...missing, ...consumedSessionEventTypes.filter(type => !knownEventTypes.has(type)).map(type => '会话事件 ' + type)];
}

// 整个服务缺失时只列服务名，避免同一个问题重复报告。
export function inspectHostContract(ctx) {
  const missing = [];
  for (const [serviceName, methods] of Object.entries(hostContract)) {
    const service = hostService(ctx, serviceName);
    if (!service) { missing.push(serviceName); continue; }
    for (const method of methods) {
      if (typeof service[method] !== 'function') missing.push(serviceName + '.' + method);
    }
    // 属性只查是否存在，不读取：宿主的属性可能在数据就绪前读取会抛错。
    for (const property of hostProperties[serviceName] ?? []) {
      if (!(property in Object(service))) missing.push(serviceName + '.' + property);
    }
    for (const [property, nested] of Object.entries(hostPropertyMethods[serviceName] ?? {})) {
      if (!(property in Object(service))) continue;
      for (const method of nested) {
        if (typeof service[property]?.[method] !== 'function') missing.push(serviceName + '.' + property + '.' + method);
      }
    }
  }
  return missing;
}
