import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { agentScopedContract, hostContract, hostEvents, hostProperties, hostPropertyMethods, hostServiceNames, inspectHostContract, inspectHostExports } from '../src/host-contract.mjs';
import { consumedSessionEventTypes } from '../src/host-event-fields.mjs';

// 按契约清单生成齐全的桩服务；测试再逐项删掉成员验证缺失项报告。
function completeHost() {
  const services = {};
  for (const [name, methods] of Object.entries(hostContract)) {
    const service = {};
    for (const method of methods) service[method] = () => {};
    // 属性上还要调用方法的，给一个带这些方法的对象；其余给空列表。
    for (const property of hostProperties[name] ?? []) {
      const nested = hostPropertyMethods[name]?.[property];
      service[property] = nested ? Object.fromEntries(nested.map(method => [method, () => {}])) : [];
    }
    services[name] = service;
  }
  return services;
}

test('契约齐全时没有缺失项，ctx.get 与直接挂属性两种取法都支持', () => {
  const services = completeHost();
  assert.deepEqual(inspectHostContract(services), []);
  assert.deepEqual(inspectHostContract({ get: name => services[name] }), []);
  assert.deepEqual(hostServiceNames, Object.keys(hostContract));
});

test('缺失项精确到公开方法，私有实现不能替代缺失的会话恢复入口', () => {
  const services = completeHost();
  delete services.jobs.kill;
  services.sessionController.agents = { resolveAgent: services.sessionController.resolveAgent };
  delete services.sessionController.resolveAgent;
  services.sandboxPolicy.resolve = 'not-a-function';
  assert.deepEqual(inspectHostContract(services), ['sessionController.resolveAgent', 'jobs.kill', 'sandboxPolicy.resolve']);
  delete services.sessionController;
  assert.deepEqual(inspectHostContract(services), ['sessionController', 'jobs.kill', 'sandboxPolicy.resolve']);
});

test('以属性提供的成员只查是否存在：缺失时点名，读取会抛错的属性不被读取', () => {
  const services = completeHost();
  delete services.workspaceRegistry.archivedSessionIds;
  assert.deepEqual(inspectHostContract(services), ['workspaceRegistry.archivedSessionIds']);
  // 宿主的这个属性在数据就绪前读取会抛错；自检发生在那之前也不能因此失败。
  Object.defineProperty(services.workspaceRegistry, 'archivedSessionIds', { get() { throw new Error('registry state is not loaded'); } });
  assert.deepEqual(inspectHostContract(services), []);
  // 工作区的目录要经 environments.mainDirectory 读：属性还在但方法没了同样点名。
  const renamed = completeHost();
  renamed.workspaceRegistry.environments = { primaryDirectory() {} };
  assert.deepEqual(inspectHostContract(renamed), ['workspaceRegistry.environments.mainDirectory']);
});

// 按桥接依赖的导出生成齐全的宿主包；测试再逐项改掉验证缺失项报告。
function completeHostPackages() {
  return {
    '@deepseek-ai/dsh-subagent': { SubagentRuntime: class { waitForTreeWork() {} interruptByUser() {} } },
    '@deepseek-ai/dsh-session': { KNOWN_SESSION_EVENT_TYPES: new Set([...consumedSessionEventTypes, 'host/only']) },
  };
}
const importFrom = packages => async packageName => {
  if (!Object.hasOwn(packages, packageName)) throw new Error('Cannot find package ' + packageName);
  return packages[packageName];
};

test('宿主导出齐全时没有缺失项；宿主多出的事件不影响结果', async () => {
  assert.deepEqual(await inspectHostExports(importFrom(completeHostPackages())), []);
});

test('宿主改名或删除时指出具体缺了哪个类方法、哪个会话事件', async () => {
  const packages = completeHostPackages();
  packages['@deepseek-ai/dsh-subagent'].SubagentRuntime = class { waitForDescendants() {} interruptByUser() {} };
  packages['@deepseek-ai/dsh-session'].KNOWN_SESSION_EVENT_TYPES.delete('turn/end');
  assert.deepEqual(await inspectHostExports(importFrom(packages)), ['@deepseek-ai/dsh-subagent SubagentRuntime.waitForTreeWork', '会话事件 turn/end']);
  // 取消子任务用的接口和取消范围核对读的事件同样在启动时核对，不等到取消时才发现。
  const cancelPath = completeHostPackages();
  cancelPath['@deepseek-ai/dsh-subagent'].SubagentRuntime = class { waitForTreeWork() {} };
  cancelPath['@deepseek-ai/dsh-session'].KNOWN_SESSION_EVENT_TYPES.delete('subagent/catalog');
  cancelPath['@deepseek-ai/dsh-session'].KNOWN_SESSION_EVENT_TYPES.delete('job/registered');
  assert.deepEqual(await inspectHostExports(importFrom(cancelPath)),
    ['@deepseek-ai/dsh-subagent SubagentRuntime.interruptByUser', '会话事件 subagent/catalog', '会话事件 job/registered']);
});

test('宿主包导入失败或事件清单不再导出时记为缺失，不向上抛', async () => {
  const withoutSubagent = completeHostPackages();
  delete withoutSubagent['@deepseek-ai/dsh-subagent'];
  assert.deepEqual(await inspectHostExports(importFrom(withoutSubagent)), ['@deepseek-ai/dsh-subagent']);
  const withoutSession = completeHostPackages();
  delete withoutSession['@deepseek-ai/dsh-session'];
  assert.deepEqual(await inspectHostExports(importFrom(withoutSession)), ['@deepseek-ai/dsh-session']);
  const withoutCatalog = completeHostPackages();
  delete withoutCatalog['@deepseek-ai/dsh-session'].KNOWN_SESSION_EVENT_TYPES;
  assert.deepEqual(await inspectHostExports(importFrom(withoutCatalog)), ['@deepseek-ai/dsh-session KNOWN_SESSION_EVENT_TYPES']);
});

test('事件契约清单与 host-events.mjs 实际判断的事件一致，防止只改一边', async () => {
  const source = await readFile(new URL('../src/host-events.mjs', import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/event\.type === '([a-z/]+)'/g)].map(match => match[1]));
  assert.deepEqual([...used].sort(), [...consumedSessionEventTypes].sort());
});

// 契约清单是手工维护的，漏登记的成员启动自检查不到。适配器对宿主服务的每一处访问都写成 ctx.<服务>.<成员>，
// 这里从源码里把它们找出来，与清单逐项对照：访问了没登记、登记了没访问都算不一致。
test('契约清单与适配器对宿主服务的实际访问一致，防止只改一边', async () => {
  const source = await readFile(new URL('../src/harness.mjs', import.meta.url), 'utf8');
  const accessed = new Map();
  const note = (service, member) => accessed.set(service, (accessed.get(service) ?? new Set()).add(member));
  for (const [, service, member] of source.matchAll(/\bctx\.(\w+)\??\.(\w+)/g)) note(service, member);
  for (const [, service, member] of source.matchAll(/\bctx\.get\('(\w+)'\)\??\.(\w+)/g)) note(service, member);
  for (const [, service, member] of source.matchAll(/hostMethod\(this\.ctx, '(\w+)', '(\w+)'\)/g)) note(service, member);
  const declared = Object.fromEntries(hostServiceNames.map(service => [service, [...hostContract[service], ...(hostProperties[service] ?? [])].sort()]));
  assert.deepEqual(Object.fromEntries([...accessed].sort().map(([service, members]) => [service, [...members].sort()])),
    Object.fromEntries(Object.entries(declared).sort()));
  // 属性上再调用的方法同样要登记。
  const nestedCalls = [...source.matchAll(/\bctx\.(\w+)\.(\w+)\.(\w+)\(/g)].filter(([, service, property]) => hostProperties[service]?.includes(property))
    .map(([, service, property, method]) => service + '.' + property + '.' + method);
  const nestedDeclared = Object.entries(hostPropertyMethods).flatMap(([service, properties]) =>
    Object.entries(properties).flatMap(([property, methods]) => methods.map(method => service + '.' + property + '.' + method)));
  assert.deepEqual([...new Set(nestedCalls)].sort(), nestedDeclared.sort());
  // 不给宿主服务起别名、不整体传出去：否则经别名的访问不会被上面的对照看到。
  for (const service of hostServiceNames) {
    assert.doesNotMatch(source, new RegExp('\\bctx\\.' + service + '\\b(?!\\??\\.)'), 'harness.mjs 不应把 ctx.' + service + ' 另存为变量或整体传递');
  }
});

test('Agent 级接口与订阅的宿主通知同样与适配器一致', async () => {
  const source = await readFile(new URL('../src/harness.mjs', import.meta.url), 'utf8');
  const subagentMembers = new Set([...source.matchAll(/\bsubagents\??\.(\w+)/g)].map(match => match[1]));
  assert.deepEqual([...subagentMembers].sort(), [...agentScopedContract['@deepseek-ai/dsh-subagent'].SubagentRuntime].sort());
  const subscribed = [...source.matchAll(/\bctx\.on\('([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(subscribed.sort(), [...hostEvents].sort());
});
