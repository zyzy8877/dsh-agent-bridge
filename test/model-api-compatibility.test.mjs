import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessSessions } from '../src/harness.mjs';
import { inspectHostContract, hostContract } from '../src/host-contract.mjs';

test('宿主模型能力和默认模型不属于桥接依赖', () => {
  const missing = inspectHostContract({});
  assert.ok(missing.includes('sessionController'));
  for (const service of ['llm', 'agentDefaultModel']) {
    assert.equal(Object.hasOwn(hostContract, service), false);
    assert.equal(missing.includes(service), false);
  }
});

test('恢复会话只核对原会话身份和目录，保留宿主异常', async () => {
  const failure = new Error('宿主恢复失败');
  const session = { header: { cwd: '/workspace' } };
  const ctx = { sessions: { get: () => session }, agents: { get: () => undefined },
    sessionController: { resolveAgent: async () => { throw failure; } } };
  const executor = new HarnessSessions(ctx);
  await assert.rejects(executor.prepareExisting('session', '/workspace'), error => error === failure);
  ctx.sessionController.resolveAgent = async () => ({ error: failure });
  await assert.rejects(executor.prepareExisting('session', '/workspace'), error => error === failure);
  ctx.sessionController.resolveAgent = async () => ({ agent: { get model() { assert.fail('不能读写宿主模型'); } } });
  await executor.prepareExisting('session', '/workspace');
  await assert.rejects(executor.prepareExisting('session', '/other'), /SESSION_BINDING_CWD/);
});
