import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import manifest from '../package.json' with { type: 'json' };
import { npmPackage, bridgePatch } from '../src/bridge-config.mjs';
import { checkReleaseTag, releaseVersion } from '../scripts/check-release-tag.mjs';
import { assertReleaseContext, registryState } from '../scripts/release-flow.mjs';
import { repository } from '../scripts/release-package.mjs';
import { clientHome } from '../scripts/host-location.mjs';

test('发布入口只允许本仓库开启开关后新建版本标签，保护根目录 Git 包', () => {
  assert.equal(manifest.private, true);
  const env = { RELEASE_ENABLED: 'true', GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.4.0', GITHUB_REPOSITORY: repository };
  const event = { ref: 'refs/tags/v0.4.0', created: true, deleted: false, forced: false };
  assertReleaseContext(env, event);
  for (const override of [{ RELEASE_ENABLED: 'false' }, { RELEASE_ENABLED: undefined }, { GITHUB_ACTIONS: 'false' },
    { GITHUB_REPOSITORY: 'fork/dsh-agent-bridge' }, { GITHUB_REF_TYPE: 'branch' }, { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF_NAME: 'v0.5.0' }]) {
    assert.throws(() => assertReleaseContext({ ...env, ...override }, event));
  }
  for (const override of [{ created: false }, { forced: true }, { deleted: true }, { ref: 'refs/heads/main' }]) {
    assert.throws(() => assertReleaseContext(env, { ...event, ...override }));
  }
});

test('稳定版走 latest，beta 和 rc 走 next，拒绝不可比较或不规范的标签', () => {
  const tag = version => checkReleaseTag({ version, tag: 'v' + version, commit: 'same', main: 'same' });
  assert.equal(tag('1.2.3'), 'latest');
  for (const version of ['1.2.3-beta.1', '1.2.3-rc.0']) assert.equal(tag(version), 'next');
  for (const version of ['1.02.3', '1.2', '1.2.3-beta', '1.2.3-alpha.5', '1.2.3-rc.00',
    '1.2.3+build', '1.2.3-rc.1-3', '1.2.3;echo', '9007199254740992.0.0']) assert.throws(() => tag(version));
});

test('只允许同摘要重试，拒绝同版异包、覆盖渠道及预发布倒退', () => {
  const pkg = version => ({ version, package: npmPackage, integrity: 'same', channel: releaseVersion(version).channel });
  const metadata = { name: npmPackage, 'dist-tags': { latest: '1.0.0', next: '1.1.0-beta.9' },
    versions: { '1.0.0': { dist: { integrity: 'same' } } } };
  assert.equal(registryState(pkg('1.0.0'), null), 'missing');
  assert.equal(registryState(pkg('1.0.0'), metadata), 'verified');
  for (const version of ['1.0.1', '1.1.0-beta.10', '1.1.0-rc.0', '1.1.0']) {
    assert.equal(registryState(pkg(version), metadata), 'missing');
  }
  for (const version of ['0.9.9', '1.0.0-rc.1', '1.1.0-beta.8']) assert.throws(() => registryState(pkg(version), metadata));
  assert.throws(() => registryState({ ...pkg('1.0.0'), integrity: 'conflict' }, metadata), /冲突/);
  metadata['dist-tags'].latest = '1.0.1';
  assert.throws(() => registryState(pkg('1.0.0'), metadata), /渠道/);
  delete metadata['dist-tags'].next;
  assert.throws(() => registryState(pkg('1.0.0-rc.1'), metadata), /稳定版/);
});

test('npm 路径支持两个桌面系统，保留统一插件标识', () => {
  const entry = { id: 'dsh-agent-bridge', name: npmPackage, config: { port: 21986 } };
  assert.deepEqual(bridgePatch([[entry]]), entry);
  const script = '/profiles/desktop/node_modules/' + npmPackage + '/scripts/mcp-client.mjs';
  assert.equal(clientHome('darwin', '/home/dev/.dsh' + script), '/home/dev/.dsh');
  assert.equal(clientHome('win32', 'D:\\dsh' + script.replaceAll('/', '\\')), 'D:\\dsh');
});

test('分支与 PR 验收工作流没有发布入口和写权限', async () => {
  const ci = await readFile('.github/workflows/ci.yml', 'utf8');
  const release = await readFile('.github/workflows/release.yml', 'utf8');
  assert.doesNotMatch(ci, /tags:|secrets\.|: write|publish-release\.mjs|npm publish/);
  assert.match(ci, /node scripts\/rehearse-release\.mjs/);
  assert.doesNotMatch(release, /pull_request|branches:|workflow_dispatch|secrets: inherit/);
  assert.match(release, /tags: \['v\*'\]/);
  assert.equal(release.match(/vars\.RELEASE_ENABLED == 'true'/g)?.length, 3);
  assert.equal(release.match(/id-token: write/g)?.length, 1);
  assert.equal(release.match(/secrets\.NPM_TOKEN/g)?.length, 1);
  assert.equal(release.match(/contents: write/g)?.length, 2);
});
