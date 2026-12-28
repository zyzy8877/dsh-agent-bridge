import test from 'node:test';
import assert from 'node:assert/strict';
import { independentlyVerified, validateEvidenceReferences } from '../src/evidence.mjs';
import { z } from 'zod';
import { evidenceItemSchema } from '../src/contracts.mjs';

test('复现测试可以预期失败，实际失败与预期不符时不能作为通过证据', () => {
  const repro = evidenceItemSchema.parse({ id: 'repro', kind: 'test', verifiedBy: 'codex', summary: '独立复现既有缺陷', command: 'node --test', exitCode: 1, expectedExitCode: 1, assertions: [{ expected: '重复事件断言失败', observed: '对应断言失败且退出码1' }] });
  assert.equal(independentlyVerified(repro), true);
  assert.equal(independentlyVerified({ ...repro, expectedExitCode: 0 }), false);
});

test('测试证据缺字段时逐项报错并指到字段，三项齐全才通过', () => {
  const complete = { id: 'regression', kind: 'test', verifiedBy: 'codex', summary: '全量回归', command: 'pnpm test', exitCode: 0,
    assertions: [{ expected: '全部通过', observed: '158 项通过' }] };
  assert.equal(evidenceItemSchema.safeParse(complete).success, true);
  for (const field of ['command', 'exitCode', 'assertions']) {
    const { [field]: omitted, ...incomplete } = complete;
    const issues = evidenceItemSchema.safeParse(incomplete).error.issues;
    assert.deepEqual(issues.map(issue => issue.path), [[field]], field + ' 缺失时只报这一项');
    assert.match(issues[0].message, new RegExp(field));
  }
  // 工具参数说明里也要看得出这三项在 kind=test 时必填，否则调用方只看到“可选”。
  const properties = z.toJSONSchema(evidenceItemSchema).properties;
  for (const field of ['command', 'exitCode', 'assertions']) assert.match(properties[field].description, /kind=test/);
});

test('桥接仅检查证据ID关系，不验证文件内容', () => {
  assert.throws(() => validateEvidenceReferences([{ id: 'same' }, { id: 'same' }]), /EVIDENCE_DUPLICATE/);
  assert.doesNotThrow(() => validateEvidenceReferences([{ id: 'opaque', artifacts: [{ path: 'not-read', sha256: 'a'.repeat(64) }] }]));
});
