import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HarnessSessions, reportableTimeZone } from '../src/harness.mjs';
import assert from 'node:assert/strict';
import { renderBridgePatch, withoutBridgeEntry } from '../scripts/profile-patch.mjs';
import { consumedEventFields, consumedSessionEventTypes, eventSchemaIssues, supportedSchemaFormat } from '../src/host-event-fields.mjs';
import { agentScopedContract, hostContract, hostProperties, inspectHostExports } from '../src/host-contract.mjs';
import { readPersistenceSchema } from '../scripts/host-runtime.mjs';
import { hostRequire as resolveHostRequire, hostYaml } from '../scripts/host-location.mjs';

const hostRequire = resolveHostRequire();
const { evaluatePluginCompatibility } = hostRequire('@deepseek-ai/dsh-app-boot');
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
// 依赖声明记录实测过的宿主版本：适配时每一项都必须等于宿主里该包的实际版本。宿主升级后用 scripts/adopt-host-version.mjs 改写。
for (const [name, declared] of Object.entries(manifest.peerDependencies)) {
  assert.equal(declared, hostRequire(name + '/package.json').version, name + ' 的声明与宿主实际版本不一致');
}
const tested = manifest.peerDependencies['@deepseek-ai/dsh'];
// 宿主是否加载插件由 engines.dsh 的范围决定：从实测版本起，到下一个小版本之前。
const [major, minor, patch] = tested.split(/[.-]/).map(Number);
const nextMinor = major + '.' + (minor + 1) + '.0';
assert.equal(manifest.engines.dsh, '>=' + tested + ' <' + nextMinor + '-0', 'engines.dsh 的下限必须是实测版本，上限是下一个小版本');
// 使用宿主实际的插件准入检查，不靠桥接自身的声明证明兼容。样本由实测版本算出，宿主换版本后不用手工维护。
const admitted = [tested, major + '.' + minor + '.' + patch, major + '.' + minor + '.' + (patch + 1), major + '.' + minor + '.99'];
for (const version of admitted) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version + ' 在声明范围内，应允许加载');
}
// 范围外：历史上更低的版本，以及下一个小版本的预发布版和正式版。上限不带 -0 时预发布版会被放行，这里专门覆盖。
const refused = ['0.2.1-rc.3', '0.2.2-rc.5', '0.2.2', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', nextMinor + '-alpha.1', nextMinor + '-rc.1', nextMinor, '9.9.9'];
for (const version of refused) {
  const rejection = evaluatePluginCompatibility(manifest, {}, version);
  assert.ok(rejection, version + ' 不在声明范围内，不能放行');
  assert.equal(rejection.exempted, false);
}
assert.equal(evaluatePluginCompatibility(manifest), undefined, '当前实际宿主必须允许加载');
console.log('PASS: 依赖声明与宿主实际版本一致；原生准入按 ' + manifest.engines.dsh + ' 放行 ' + admitted.length + ' 个范围内版本，拒绝 ' + refused.length + ' 个范围外版本，无兼容豁免。');

// 启动预检和单元测试用的都是替身，这里把契约清单的每个成员对着宿主导出的真实类核对。
// 抽象接口没有可查的原型方法，用内置组合包实际挂载的实现：后台作业是 dsh-jobs-local，会话持久化是 dsh-session-persistence-jsonl。
const contractClasses = {
  sessionController: ['dsh-api-session-controller', 'SessionController'],
  sessions: ['dsh-session-store', 'SessionStore'],
  sessionPersistence: ['dsh-session-persistence-jsonl', 'JsonlSessionPersistence'],
  agents: ['dsh-agent', 'AgentRegistry'],
  jobs: ['dsh-jobs-local', 'LocalJobRegistry'],
  workspaceRegistry: ['dsh-workspace', 'WorkspaceRegistry'],
  sandboxPolicy: ['dsh-sandbox-policy', 'SandboxPolicyService'],
};
assert.deepEqual(Object.keys(contractClasses).sort(), Object.keys(hostContract).sort(), '契约里的每个服务都要有对应的宿主类');
// 沿原型链查找成员的描述符：不读取属性本身，宿主的访问器在实例数据就绪前读取会抛错。
const memberOf = (prototype, name) => {
  for (let current = prototype; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return descriptor;
  }
  return undefined;
};
let verifiedMembers = 0;
for (const [service, [packageName, className]] of Object.entries(contractClasses)) {
  const hostClass = hostRequire('@deepseek-ai/' + packageName)[className];
  assert.equal(typeof hostClass, 'function', '宿主包 ' + packageName + ' 不再导出 ' + className);
  for (const method of hostContract[service]) {
    assert.equal(typeof memberOf(hostClass.prototype, method)?.value, 'function', '宿主的 ' + className + ' 没有方法 ' + method + '（契约 ' + service + '.' + method + '）');
    verifiedMembers += 1;
  }
  // 访问器在原型上，这里能查；构造时才赋值的实例属性（如 environments）只能对真实实例查，见 native-workspace-recovery.mjs。
  for (const property of hostProperties[service] ?? []) {
    if (memberOf(hostClass.prototype, property)) verifiedMembers += 1;
  }
}
console.log('PASS: 契约清单的 ' + Object.keys(contractClasses).length + ' 个服务、' + verifiedMembers + ' 个方法与访问器都在宿主导出的类上。');

// 启动自检用的同一个函数，对着真实宿主的导出执行：Agent 级接口所在的类，以及桥接折算用到的会话事件名。
// 宿主改名或删除时在这里直接失败并指出是哪一项。
assert.deepEqual(await inspectHostExports(async packageName => hostRequire(packageName)), [], '宿主已不再提供桥接依赖的导出');
console.log('PASS: Agent 级接口 ' + Object.values(agentScopedContract).flatMap(classes => Object.entries(classes).flatMap(([name, methods]) => methods.map(method => name + '.' + method))).join(', ')
  + ' 存在；桥接依赖的 ' + consumedSessionEventTypes.length + ' 种会话事件均在宿主事件清单中。');

// 事件名之外，字段和据以分支的取值对着宿主随应用包发布的结构定义核对。适配时这个文件必须在：
// 没有它就无法事先知道字段有没有变，只能等事件到了才发现。
const persistenceSchema = await readPersistenceSchema();
assert.ok(persistenceSchema, '宿主没有附带 docs/persistence-schema.json，无法核对事件字段');
assert.equal(persistenceSchema.formatVersion, supportedSchemaFormat, '宿主结构定义的格式版本变了，先更新 eventSchemaIssues 再适配');
assert.deepEqual(eventSchemaIssues(persistenceSchema), [], '宿主的事件结构与桥接读取的不一致');
console.log('PASS: 桥接读取的 ' + consumedEventFields.length + ' 个事件字段、据以分支的取值和会话头字段都在宿主的结构定义里。');

// 派发时报告的本机时区必须是宿主接受的写法，否则每次派发都会被拒。
const reportedZone = reportableTimeZone();
const { canonicalClientTimeZone } = hostRequire('@deepseek-ai/dsh-util-time');
if (reportedZone) assert.ok(canonicalClientTimeZone(reportedZone), '宿主不接受本机时区 ' + reportedZone);
for (const zone of ['Asia/Shanghai', 'UTC', 'America/Argentina/Buenos_Aires']) assert.ok(canonicalClientTimeZone(reportableTimeZone(zone)), '宿主不接受 ' + zone);
for (const zone of ['CST6CDT', 'GMT', 'Etc/Unknown']) assert.equal(reportableTimeZone(zone), undefined, zone + ' 是宿主拒绝的写法，不应报告');
console.log('PASS: 派发时报告的时区（本机 ' + (reportedZone ?? '不报告') + '）是宿主接受的写法。');

const originalPatch = `# 配置块外的用户插件
- id: unrelated
  name: unrelated
# BEGIN CODEX HARNESS BRIDGE
- id: codex-bridge
  name: dsh-codex-bridge
  config:
    port: 21986
    allowedRoots: ["/workspace"]
    sessionBindings:
      - codexThreadId: original-thread
        sessionId: original-session
        cwd: /workspace
    logRetentionDays: 9
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxActiveSubagents: 32
# END CODEX HARNESS BRIDGE
# 原尾部
`;
assert.equal(renderBridgePatch(originalPatch, ['/workspace']), originalPatch, '目录不变时配置必须字节一致');
const { parse } = hostYaml();
assert.throws(() => renderBridgePatch(originalPatch, ['/workspace', '/new-root']), /UPGRADE_CONFIG_CHANGE_DENIED/);
assert.throws(() => renderBridgePatch(originalPatch, []), /UPGRADE_CONFIG_CHANGE_DENIED/);
const freshPatch = renderBridgePatch('', ['/workspace']);
assert.equal(parse(freshPatch)[0].id, 'dsh-agent-bridge');
assert.deepEqual(parse(freshPatch)[0].config.allowedRoots, ['/workspace']);
assert.equal(renderBridgePatch(freshPatch, ['/workspace']), freshPatch);
assert.equal(withoutBridgeEntry(freshPatch).trim(), '');
assert.throws(() => renderBridgePatch('# BEGIN CODEX HARNESS BRIDGE\n', []), /Incomplete/);
assert.throws(() => renderBridgePatch('# BEGIN CODEX HARNESS BRIDGE\n[broken\n# END CODEX HARNESS BRIDGE', []), /YAML/);
console.log('PASS: 升级原文保留配置；拒绝增加或清空 allowedRoots，多行绑定和其他插件不丢失。');

// 卸载只删桥接自己的条目：用户放在同一块里的其他插件要留下。
const bridgeEntry = '- id: codex-bridge\n  name: dsh-codex-bridge\n  config:\n    port: 21986\n';
const ownBlock = '# BEGIN CODEX HARNESS BRIDGE\n' + bridgeEntry + '# END CODEX HARNESS BRIDGE\n';
assert.equal(withoutBridgeEntry('- id: before\n  name: one\n\n' + ownBlock + '- id: after\n  name: two\n'), '- id: before\n  name: one\n\n- id: after\n  name: two\n', '块内只有桥接时连起止标记一起删');
const sharedBlock = '# BEGIN CODEX HARNESS BRIDGE\n' + bridgeEntry + '- id: neighbour # 用户加的\n  name: other-plugin\n  config:\n    level: 3\n# END CODEX HARNESS BRIDGE\n';
const stripped = withoutBridgeEntry('- id: before\n  name: one\n' + sharedBlock);
assert.deepEqual(parse(stripped), [{ id: 'before', name: 'one' }, { id: 'neighbour', name: 'other-plugin', config: { level: 3 } }]);
assert.match(stripped, /# BEGIN CODEX HARNESS BRIDGE\n- id: neighbour # 用户加的\n[\s\S]*# END CODEX HARNESS BRIDGE\n$/, '块内还有别的插件时保留标记与它的原文');
assert.equal(withoutBridgeEntry('- id: before\n  name: one\n'), '- id: before\n  name: one\n', '没有桥接配置块时原样返回');
assert.throws(() => withoutBridgeEntry('# BEGIN CODEX HARNESS BRIDGE\n- id: neighbour\n  name: other\n# END CODEX HARNESS BRIDGE\n'), /身份不唯一/);
console.log('PASS: 卸载只删桥接条目，同一块里的其他插件原样保留。');

// 两个原生后端各自使用临时目录，只写入可忽略的合成事件，不启动桌面会话或 Agent。
const { Context } = hostRequire('@deepseek-ai/cordis');
const { SESSION_FORMAT_VERSION } = hostRequire('@deepseek-ai/dsh-session');
for (const backend of ['jsonl', 'sqlite']) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-page-' + backend + '-'));
  const ctx = new Context();
  const fiber = ctx.plugin(hostRequire('@deepseek-ai/dsh-session-persistence-' + backend), { root });
  try {
    await fiber.await();
    const persistence = ctx.get('sessionPersistence');
    const id = randomUUID(), time = Date.now();
    const writer = await persistence.create({ id, version: SESSION_FORMAT_VERSION, createdAt: time, cwd: root, isSeeded: false, delegationDepth: 0 });
    try {
      await writer.append(Array.from({ length: 1000 }, (_, seq) => ({ type: 'test/page', ignorable: true, seq, time, data: {} })));
    } finally { await writer.close(); }
    const adapter = new HarnessSessions({ sessions: new Map(), sessionPersistence: persistence });
    const page = await adapter.read(id, 99, 51);
    assert.deepEqual(page.map(event => event.seq), Array.from({ length: 51 }, (_, index) => index + 100));
    assert.equal((await adapter.read(id, 99)).length, 900);
    console.log('PASS: ' + backend + ' 按起点和条数读取，未指定条数时读到末尾');
  } finally {
    await fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
}
