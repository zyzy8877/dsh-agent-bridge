import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { hostContract, hostProperties, hostPropertyMethods } from '../src/host-contract.mjs';
import { hostAnchor as anchor } from '../scripts/host-location.mjs';
const hostRequire = createRequire(anchor);
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier, specifier.startsWith('@deepseek-ai/') ? { ...context, parentURL: pathToFileURL(anchor).href } : context);
} });
const { Context } = hostRequire('@deepseek-ai/cordis');
const ctx = new Context();
const root = await mkdtemp(join(tmpdir(), 'dsh-codex-host-'));
const requestSubscriptions = [];
ctx.on('internal/listener', name => { if (name === 'agent/request') requestSubscriptions.push(name); });
async function mount(name, config) {
  const module = hostRequire('@deepseek-ai/' + name);
  const fiber = ctx.plugin(module.default ?? module, config);
  await fiber.await();
  return fiber;
}
await mount('dsh-storage');
await mount('dsh-storage-json', { root: root + '/storage' });
await mount('dsh-storage-domain', { backend: 'json', routes: {} });
await mount('dsh-credentials-local', { path: root + '/credentials.yaml' });
for (const key of Object.keys(hostContract)) { ctx.provide(key); ctx.set(key, {}); }
ctx.set('agents', { list: () => [] });
ctx.set('jobs', { list: () => [] });
ctx.set('workspaceRegistry', { list: () => [] });
// 宿主配置了两个额外可写目录：桥接只读报告条数。
ctx.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/', additionalWritableRoots: ['/caches/gradle', '/caches/pub'] }) });
// 契约清单要求的方法补齐为空实现、属性补齐为空列表；已提供的真实桩保持不变。
for (const [service, methods] of Object.entries(hostContract)) {
  const target = ctx.get(service);
  for (const method of methods) target[method] ??= () => {};
  for (const property of hostProperties[service] ?? []) target[property] ??= Object.fromEntries((hostPropertyMethods[service]?.[property] ?? []).map(method => [method, () => {}]));
}
// CI 直接加载 DSH 已安装的候选包，手动桌面回归保留本地构建入口。
const plugin = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : '../dist/index.js');
assert.deepEqual(plugin.inject.filter(key => !ctx.get(key)), [], 'All plugin dependencies must use the service names registered by Harness');
// 旧 ID 已停用或带有宿主级限制时，不能跳过限制、按新插件的默认配置启动。
const profileContext = { home: root, startedBundles: [], patchPath: join(root, 'legacy.patch.yml'), overlayPaths: [] };
const legacyHost = { get: key => key === 'profileContext' ? profileContext : undefined };
for (const [setting, expected] of [[{ disabled: true }, /已停用/], [{ isolate: { storage: true } }, /额外的宿主配置/]]) {
  await writeFile(profileContext.patchPath, JSON.stringify([{ id: 'codex-bridge', ...setting }]));
  await assert.rejects(plugin.apply(legacyHost, {}), expected);
}
profileContext.startedBundles = ['dsh-codex-bridge', '@zyzy8877/dsh-agent-bridge'];
await assert.rejects(plugin.apply(legacyHost, {}), /同时启用/);
const fiber = ctx.plugin(plugin, { port: 19877, allowedRoots: [root], logDirectory: root + '/diagnostics', stateDatabasePath: root + '/storage/codex_bridge.sqlite', listenHost: '127.0.0.1', accessKeyPath: root + '/storage/access.json', bindingRegistryPath: root + '/storage/bindings.json', workspaceRegistrationPath: root + '/storage/workspace-history.json' });
await fiber.await();
const credential = await ctx.credentials.readRecord('codex-bridge/mcp-access');
assert.equal(credential.kind, 'grant');
const authorization = 'Bearer ' + credential.payload.token;
const response = await fetch('http://127.0.0.1:19877/mcp', {
  method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'preflight', version: '1' } } }),
});
const handshake = await response.json();
assert.equal(handshake.result.serverInfo.name, 'dsh-codex-bridge');
// 服务注入与工作区历史加载异步完成；等待有界就绪，不把监听端口当作可派发。
let readiness;
for (let attempt = 0; attempt < 60; attempt++) {
  const statusResponse = await fetch('http://127.0.0.1:19877/mcp', {
    method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'harness_status', arguments: {} } }),
  });
  const statusEnvelope = await statusResponse.json();
  assert.notEqual(statusEnvelope.result.isError, true);
  readiness = JSON.parse(statusEnvelope.result.content[0].text);
  if (readiness.compatible || readiness.queueFailure) break;
  await new Promise(resolve => setTimeout(resolve, 50));
}
assert.equal(readiness.harnessVersion, hostRequire('@deepseek-ai/dsh/package.json').version);
// 实测版本取自构建时的依赖声明；测试不要求它等于当前宿主，范围内的新宿主同样要能就绪。
assert.equal(readiness.testedHarnessVersion, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).peerDependencies['@deepseek-ai/dsh']);
assert.equal(readiness.compatible, true, '握手成功不能替代宿主兼容和队列就绪');
assert.deepEqual(readiness.hostContract, { checked: true, satisfied: true, missing: [] }, '宿主契约自检必须通过');
assert.equal(readiness.running, true);
assert.deepEqual(readiness.missingServices, []);
assert.equal(readiness.queueFailure, null);
assert.equal(readiness.startupFailure, null);
assert.equal(readiness.executionPolicy.modelCapabilities, null);
assert.equal(readiness.executionPolicy.modelManagedBy, 'dsh');
assert.deepEqual(requestSubscriptions, [], '桥接未安装模型请求拦截');
assert.equal(readiness.executionPolicy.automaticWorkspaceScan, false);
assert.deepEqual(readiness.testCapabilities, { managedBy: 'dsh', defaultMode: 'workspace-write', additionalWritableRootCount: 2,
  additionalWritableRoots: ['/caches/gradle', '/caches/pub'] }, '状态如实报告宿主生效的默认沙箱模式和额外可写目录');
assert.deepEqual(Object.keys(readiness.sessionReadTimings).sort(), ['activityChecks', 'lastSlow', 'maxActivityMs', 'maxFlushMs', 'maxReadMs',
  'reads', 'since', 'slowActivityChecks', 'slowReads'], '状态报告会话读取分段计时');
assert.equal(readiness.sessionPolicy.automaticCreation, false);
assert.deepEqual(readiness.activity, { verified: true, runningSessions: [], activeJobs: [], boundSessions: [] });
const exportResponse = await fetch('http://127.0.0.1:19877/mcp', {
  method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diagnostics_export', arguments: {} } }),
});
const exportEnvelope = await exportResponse.json();
assert.notEqual(exportEnvelope.result.isError, true);
const artifact = JSON.parse(exportEnvelope.result.content[0].text);
const capture = JSON.parse(gunzipSync(await readFile(artifact.path)));
assert.ok(capture.events.some(entry => entry.event === 'plugin.starting'));
assert.equal(JSON.stringify(capture).includes(credential.payload.token), false);
await fiber.dispose();
await ctx.fiber.dispose();
const lifecycle = await readFile(root + '/diagnostics/bridge.jsonl', 'utf8');
assert.ok(lifecycle.includes('plugin.stopped'));
assert.ok(!lifecycle.includes('plugin.services.failed'));
await rm(root, {recursive:true, force:true});

// 第二段：真实宿主启动时缺少必要接口，状态和日志应保留明确原因。
{
  const failing = new Context();
  const failingRoot = await mkdtemp(join(tmpdir(), 'dsh-codex-host-failure-'));
  for (const [name, config] of [['dsh-storage'], ['dsh-storage-json', { root: failingRoot + '/storage' }], ['dsh-storage-domain', { backend: 'json', routes: {} }], ['dsh-credentials-local', { path: failingRoot + '/credentials.yaml' }]]) {
    const module = hostRequire('@deepseek-ai/' + name);
    await failing.plugin(module.default ?? module, config).await();
  }
  for (const [service, methods] of Object.entries(hostContract)) {
    const target = {};
    for (const method of methods) target[method] = () => {};
    for (const property of hostProperties[service] ?? []) target[property] = Object.fromEntries((hostPropertyMethods[service]?.[property] ?? []).map(method => [method, () => {}]));
    failing.provide(service); failing.set(service, target);
  }
  failing.set('agents', { list: () => [], get: () => undefined });
  failing.set('jobs', { list: () => [] });
  const failingFiber = failing.plugin(plugin, { port: 19878, allowedRoots: [failingRoot], logDirectory: failingRoot + '/diagnostics', stateDatabasePath: failingRoot + '/storage/codex_bridge.sqlite',
    listenHost: '127.0.0.1', accessKeyPath: failingRoot + '/storage/access.json', bindingRegistryPath: failingRoot + '/storage/bindings.json', workspaceRegistrationPath: failingRoot + '/storage/workspaces.json' });
  await failingFiber.await();
  const failingCredential = await failing.credentials.readRecord('codex-bridge/mcp-access');
  let failed;
  for (let attempt = 0; attempt < 60 && !failed?.hostContract?.checked; attempt++) {
    const reply = await fetch('http://127.0.0.1:19878/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + failingCredential.payload.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'harness_status', arguments: {} } }) });
    failed = JSON.parse((await reply.json()).result.content[0].text);
    if (!failed.hostContract?.checked) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(failed.compatible, false, '启动步骤失败时桥接保持不兼容');
  assert.equal(failed.hostContract.satisfied, false);
  assert.deepEqual(failed.hostContract.missing, ['jobs.kill']);
  await failingFiber.dispose();
  await failing.fiber.dispose();
  assert.ok((await readFile(failingRoot + '/diagnostics/bridge.jsonl', 'utf8')).includes('host.contract.unsatisfied'));
  await rm(failingRoot, { recursive: true, force: true });
}
console.log('PASS: native Harness plugin, storage, credentials, authenticated MCP, diagnostic gzip export and shutdown log; no model hook installed; missing host interface reported');
