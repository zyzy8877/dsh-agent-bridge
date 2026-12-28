import test from 'node:test';
import assert from 'node:assert/strict';
import { findPatchEntry, sandboxPolicyOverrideIssues, upgradeNotesSince } from '../scripts/host-runtime.mjs';

const builtin = { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: "process.env.DSH_PERMISSION_MODE ?? 'workspace-write'", workspaceRoot: 'process.cwd()' } };
const override = roots => ({ id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { ...builtin.config, additionalWritableRoots: roots } });
const everyRootValid = () => undefined;

test('按 id 找条目：能找到嵌在 insert 列表和分组里的定义，不把“向分组插入”的条目当成定义', () => {
  const nested = { id: 'sandbox-policy', config: { mode: 'x' } };
  assert.equal(findPatchEntry([{ id: 'web' }, nested], 'sandbox-policy'), nested);
  assert.equal(findPatchEntry([{ insert: [{ id: 'other' }, nested] }], 'sandbox-policy'), nested);
  assert.equal(findPatchEntry([{ id: 'core', group: true, config: [nested] }], 'sandbox-policy'), nested);
  assert.equal(findPatchEntry([{ id: 'sandbox-policy', insert: [{ id: 'child' }] }], 'sandbox-policy'), undefined);
  assert.equal(findPatchEntry([{ id: 'web', config: { searchProvider: 'x' } }, null, 'text'], 'sandbox-policy'), undefined);
});

test('配置完整、目录合规、运行中条数一致时没有问题；没有覆盖条目也不算问题', () => {
  assert.deepEqual(sandboxPolicyOverrideIssues({ override: override(['/caches/gradle', '/caches/pub']), builtin, runningRootCount: 2, rootFault: everyRootValid }), { rootCount: 2, issues: [] });
  assert.deepEqual(sandboxPolicyOverrideIssues({ override: undefined, builtin, runningRootCount: 0, rootFault: everyRootValid }), { rootCount: 0, issues: [] });
  assert.deepEqual(sandboxPolicyOverrideIssues({ override: override(['/caches/gradle']), builtin, rootFault: everyRootValid }).issues, [], '桥接未运行时不比较条数');
});

test('覆盖条目漏掉内置配置项时点名缺哪一项，包括宿主以后新增的项', () => {
  const partial = { id: 'sandbox-policy', config: { mode: 'workspace-write', additionalWritableRoots: ['/caches/gradle'] } };
  const [issue] = sandboxPolicyOverrideIssues({ override: partial, builtin, rootFault: everyRootValid }).issues;
  assert.match(issue, /缺少内置配置项 workspaceRoot/);
  const extended = { ...builtin, config: { ...builtin.config, networkPolicy: 'x' } };
  assert.match(sandboxPolicyOverrideIssues({ override: override([]), builtin: extended, rootFault: everyRootValid }).issues[0], /缺少内置配置项 networkPolicy/);
});

test('不合规的目录逐个点名并带上宿主给出的原因', () => {
  const rootFault = directory => directory.endsWith('/gone') ? 'cannot read the directory' : directory === '/tmp' ? 'symlinked grants are not supported' : undefined;
  const { rootCount, issues } = sandboxPolicyOverrideIssues({ override: override(['/caches/ok', '/caches/gone', '/tmp']), builtin, rootFault });
  assert.equal(rootCount, 3);
  assert.equal(issues.length, 2);
  assert.match(issues[0], /\/caches\/gone（cannot read the directory）/);
  assert.match(issues[1], /\/tmp（symlinked grants are not supported）/);
});

test('桥接块里残留的旧缓存配置、配置与运行中条数不一致，都会报出', () => {
  assert.match(sandboxPolicyOverrideIssues({ override: undefined, builtin, legacyBridgeRoots: ['/a', '/b'], rootFault: everyRootValid }).issues[0], /还有 2 条 testCacheRoots/);
  assert.match(sandboxPolicyOverrideIssues({ override: override(['/a', '/b']), builtin, runningRootCount: 0, rootFault: everyRootValid }).issues[0], /配置里有 2 个目录，运行中的 Harness 生效 0 个/);
  assert.match(sandboxPolicyOverrideIssues({ override: undefined, builtin, runningRootCount: 3, rootFault: everyRootValid }).issues[0], /配置里有 0 个目录，运行中的 Harness 生效 3 个/);
});

test('宿主升级说明：只列出上次记录的清单里没有的条目，散在旧版本目录里的新条目也算', () => {
  const baseline = { hostVersion: '0.3.0-rc.5', entries: ['v0.3.0-rc.2/chat-tools'] };
  const notes = [{ id: 'v0.3.0-rc.2/chat-tools', description: '旧' }, { id: 'v0.3.0-rc.2/session-fork', description: '新' }, { id: 'v0.4.0-alpha.1/workspace-environment', description: '新' }];
  assert.deepEqual(upgradeNotesSince(baseline, notes).map(note => note.id), ['v0.3.0-rc.2/session-fork', 'v0.4.0-alpha.1/workspace-environment']);
  assert.deepEqual(upgradeNotesSince({ hostVersion: 'x', entries: notes.map(note => note.id) }, notes), []);
});
