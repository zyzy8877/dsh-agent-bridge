import assert from 'node:assert/strict';
import { hostRequire as resolveHostRequire } from '../scripts/host-location.mjs';

const hostRequire = resolveHostRequire();
const { Context } = hostRequire('@deepseek-ai/cordis');
const { createScope } = hostRequire('@deepseek-ai/dsh-scope');
const { AgentRegistry } = hostRequire('@deepseek-ai/dsh-agent');
const { HarnessSessions } = await import('../src/harness.mjs');
const { ToolRuntime, defineTool } = hostRequire('@deepseek-ai/dsh-tools');
const contentTool = options => defineTool({ ...options,
  output: { schema: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', required: true }, text: { type: 'string', required: true } }, additionalProperties: false } }, render: (_args, value) => value },
});
const ctx = new Context();
ctx.provide('systemPrompt'); ctx.set('systemPrompt', { tools() {} });
const fiber = ctx.plugin(ToolRuntime, {}); await fiber.await();
// 与宿主 dsh-base 一致，由原生根注册表决定各作用域能调用的工具。
await ctx.plugin(hostRequire('@deepseek-ai/dsh-tool-registry-native'), {}).await();
const agent = { id: 'native-owned', session: { id: 'native-owned', header: { cwd: '/workspace' } } };
const manual = { id: 'native-manual', session: { id: 'native-manual', header: { cwd: '/manual' } } };
const agentScope = createScope(ctx, agent); agent.ctx = agentScope.ctx;
const manualScope = createScope(ctx, manual); manual.ctx = manualScope.ctx;
ctx.provide('sessionProjections'); ctx.set('sessionProjections', { register: async () => ({ read: () => ({}) }) });
const registryFiber = ctx.plugin(AgentRegistry, {}); await registryFiber.await();
const detachOwned = ctx.agents.enter(agent); const detachManual = ctx.agents.enter(manual);
ctx.provide('sandboxPolicy'); ctx.set('sandboxPolicy', { resolve: ({ session }) => ({ mode: session.mode ?? 'workspace-write', workspaceRoot: session.header.cwd }) });
let bodies = 0;
ctx.tools.register(contentTool({
  name: 'bash', description: '不可实际执行系统命令的原生拦截测试',
  parameters: { command: { type: 'string', required: true }, sandbox_permissions: { type: 'string' } },
  execute: async () => { bodies++; return [{ type: 'text', text: 'BODY_REACHED' }]; },
}));
// 宿主在 agent/created 之前已注册部分会话工具；这些工具不能传给全局工具掩码。
agent.ctx.get('tools').register(contentTool({
  name: 'list_subagent_models', description: '仅在会话作用域注册的只读模型清单', parameters: {},
  execute: async () => [{ type: 'text', text: '[]' }],
}));
assert.equal(ctx.tools.get('list_subagent_models'), undefined);
assert.ok(ctx.tools.get('list_subagent_models', agent));
// 通过宿主的批次执行入口验证作用域与工具分派。
const executeToolProbe = async input => {
  const batch = await ctx.tools.execute({ agent: input.agent, signal: input.signal,
    calls: [{ id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }] });
  assert.equal(batch.results.length, 1);
  return batch.results[0].result;
};
const call = (who, args) => executeToolProbe({ name: 'bash', agent: who, arguments: args, callId: 'native-test', signal: new AbortController().signal });
try {
  await ctx.agents.announce(manual, 'startup');
  assert.equal(ctx.agents.get(manual.id), manual, '真实原生创建事件不得被桥接阻断');
  const localModels = await executeToolProbe({ name: 'list_subagent_models', agent, arguments: {}, callId: 'local-models-test', signal: new AbortController().signal });
  assert.notEqual(localModels.isError, true);
  const child = { id: 'creating-child', session: { id: 'creating-child', header: { origin: 'subagent' } } };
  const childScope = createScope(ctx, child); child.ctx = childScope.ctx;
  const detachChild = ctx.agents.enter(child);
  try {
    await ctx.agents.announce(child, 'startup');
    // 使用虚拟工具正文比较宿主分派，测试不会执行请求的 shell 指令。
    for (const actor of [agent, manual, child]) {
      const reply = await call(actor, { command: 'pwd', sandbox_permissions: 'danger-full-access' });
      assert.notEqual(reply.isError, true);
    }
    assert.equal(bodies, 3);
  } finally { detachChild(); await childScope.dispose(); }
  const { scopeTarget } = hostRequire('@deepseek-ai/dsh-scope');
  const unchanged = await ctx.waterfall(scopeTarget(agent, agent), 'agent/request', { agent, step: 25 }, async () => ({ provider: 'existing', model: 'existing', reasoningEffort: 'xhigh' }));
  assert.deepEqual(unchanged, { provider: 'existing', model: 'existing', reasoningEffort: 'xhigh' });
  // 真实的本地作业登记：前台命令以 attached 登记，列表里照样返回，转入后台后这个标记消失。
  // 桥接据此把前台命令排除在“后台工作”之外；宿主若改了这个成员，这里先失败。
  const jobsFiber = ctx.plugin(hostRequire('@deepseek-ai/dsh-jobs-local').LocalJobRegistry, {}); await jobsFiber.await();
  const releaseController = ctx.jobs.attachController('codex-bridge-native-test');
  try {
    const finish = [];
    const started = attached => ctx.jobs.start({ kind: 'shell', label: 'native-attached-check', attached,
      run: () => ({ cancel() {}, done: new Promise(resolve => finish.push(() => resolve({ status: 'completed' }))) }) });
    const foreground = started(true); const background = started(false);
    const listed = id => ctx.jobs.list().find(job => job.id === id);
    assert.equal(listed(foreground).attached, true, '宿主的作业列表包含前台作业，并用 attached 标出');
    assert.equal(listed(background).attached, undefined);
    assert.equal(listed(foreground).status, 'running');
    const sessions = new HarnessSessions(ctx, () => {});
    assert.deepEqual((await sessions.activity()).activeJobs.map(job => job.id), [background], '前台作业不算后台工作');
    ctx.jobs.detach(foreground);
    assert.equal(listed(foreground).attached, undefined);
    assert.deepEqual((await sessions.activity()).activeJobs.map(job => job.id).sort(), [background, foreground].sort(), '转入后台后算后台工作');
    for (const settle of finish) settle();
    // 真实的作业工具：会话还在执行（含已请求中止）时，作业结束通知用 inject 放入 next-step，不唤醒会话；
    // 会话空闲时用 followup 唤醒。桥接据此把 next-step 里来源为 tool-jobs 的通知当作残留，宿主改了来源标记或投递方式时这里先失败。
    ctx.set('systemPrompt', { tools() {}, section() {}, getSectionOrder: () => 0 });
    const jobToolsFiber = ctx.plugin(hostRequire('@deepseek-ai/dsh-tool-jobs'), {}); await jobToolsFiber.await();
    try {
      const delivered = [];
      agent.inject = message => delivered.push(['inject', message.source.kind]);
      agent.followup = message => delivered.push(['followup', message.source.kind]);
      for (const status of ['running', 'idle']) {
        agent.status = status;
        const jobId = ctx.jobs.start({ kind: 'shell', label: 'native-notice-check', owner: agent.id,
          run: () => { let stop; const done = new Promise(resolve => { stop = () => resolve({ status: 'killed' }); }); return { cancel: () => stop(), done }; } });
        ctx.jobs.kill(jobId, agent.id, 'Cancelled by Codex bridge task owner');
        // 不能用 jobs.wait：有人等待时宿主认为结果已被取走，不再发通知。
        while (ctx.jobs.list(agent.id).some(job => job.id === jobId && job.status !== 'killed')) await new Promise(resolve => setImmediate(resolve));
      }
      assert.deepEqual(delivered, [['inject', 'tool-jobs'], ['followup', 'tool-jobs']]);
    } finally { await jobToolsFiber.dispose(); }
  } finally { releaseController(); await jobsFiber.dispose(); }
  console.log('PASS: 原生子代理创建、宿主工具分派、原生模型选择、前台作业的识别及作业结束通知的投递方式通过。');
} finally {
  detachManual(); detachOwned(); await registryFiber.dispose(); await agentScope.dispose(); await manualScope.dispose(); await ctx.fiber.dispose();
}
