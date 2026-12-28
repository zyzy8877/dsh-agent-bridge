import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withinAllowedRoots } from '../src/allowed-roots.mjs';

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-roots-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const allowed = join(base, 'allowed'); const outside = join(base, 'outside');
  await mkdir(join(allowed, 'project'), { recursive: true }); await mkdir(outside);
  return { base, allowed, outside };
}

test('一个根目录失效不影响其余根目录：被删除的、指到文件下面的都跳过', async t => {
  const { base, allowed, outside } = await fixture(t);
  await writeFile(join(base, 'file'), '');
  const roots = [join(base, 'removed'), join(base, 'file', 'below'), allowed];
  assert.equal(await withinAllowedRoots(roots, join(allowed, 'project')), true);
  assert.equal(await withinAllowedRoots(roots, outside), false);
  assert.equal(await withinAllowedRoots([join(base, 'removed')], join(allowed, 'project')), false, '全部失效时一律拒绝');
});

test('前缀相同的兄弟目录、经符号链接绕出去的目录都不在根目录内', async t => {
  const { base, allowed, outside } = await fixture(t);
  await mkdir(join(base, 'allowed-sibling'));
  assert.equal(await withinAllowedRoots([allowed], join(base, 'allowed-sibling')), false);
  await symlink(outside, join(allowed, 'escape'), 'junction');
  // 调用方传入的是已解析的真实路径：链接解析后落在白名单之外。
  assert.equal(await withinAllowedRoots([allowed], await realpath(join(allowed, 'escape'))), false);
  // 根目录本身是链接时按它指向的真实目录判断。
  await symlink(allowed, join(base, 'alias'), 'junction');
  assert.equal(await withinAllowedRoots([join(base, 'alias')], join(allowed, 'project')), true);
});
