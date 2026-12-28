import test from 'node:test';
import { assertPrivatePath } from './filesystem-access.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { addAccessKey, removeAccessKey, listAccessKeys, watchAccessKeys } from '../src/access-keys.mjs';

const run = promisify(execFile);
async function keyFile(t) {
  const root = await mkdtemp(join(tmpdir(), 'access-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'nested', 'access.json');
}

test('增删列密钥：文件 0600，重名与非法名称被拒，列表不含密钥值', async t => {
  const path = await keyFile(t);
  const created = addAccessKey(path, 'laptop');
  assert.equal(created.token.length, 64);
  await assertPrivatePath(path, 0o600);
  assert.throws(() => addAccessKey(path, 'laptop'), /DUPLICATE/);
  for (const name of ['Laptop', 'local', '-x', 'a'.repeat(33)]) assert.throws(() => addAccessKey(path, name), /ACCESS_KEY_NAME/);
  addAccessKey(path, 'phone');
  assert.deepEqual(listAccessKeys(path).map(key => key.name), ['laptop', 'phone']);
  assert.equal(JSON.stringify(listAccessKeys(path)).includes(created.token), false);
  assert.equal(removeAccessKey(path, 'laptop'), true);
  assert.equal(removeAccessKey(path, 'laptop'), false);
  assert.deepEqual(listAccessKeys(path).map(key => key.name), ['phone']);
});

test('插件侧在文件变化后重读；文件缺失视为无密钥，损坏时全部失效并只报告一次', async t => {
  const path = await keyFile(t);
  const faults = [];
  const watcher = watchAccessKeys(path, fault => faults.push(fault.message));
  assert.deepEqual(watcher.current(), { valid: true, keys: [], issue: null });
  const created = addAccessKey(path, 'laptop');
  assert.deepEqual(watcher.current().keys.map(key => key.token), [created.token]);
  await writeFile(path, '{broken');
  assert.equal(watcher.current().valid, false);
  assert.deepEqual(watcher.current().keys, []);
  assert.equal(faults.length, 1);
  await writeFile(path, JSON.stringify({ version: 1, keys: [{ name: 'short', token: 'abc' }] }));
  assert.equal(watcher.current().issue, 'ACCESS_KEY_TOKEN_INVALID');
});

test('命令行 add 打印客户端配置，list 不泄露密钥', async t => {
  const path = await keyFile(t);
  const script = fileURLToPath(new URL('../scripts/access-key.mjs', import.meta.url));
  const added = await run(process.execPath, [script, 'add', 'laptop', '--file', path, '--port', '21986']);
  const token = JSON.parse(await readFile(path, 'utf8')).keys[0].token;
  assert.match(added.stdout, new RegExp('Authorization = "Bearer ' + token + '"'));
  assert.match(added.stdout, /:21986\/mcp/);
  const listed = await run(process.execPath, [script, 'list', '--file', path]);
  assert.match(listed.stdout, /^laptop\t/); assert.equal(listed.stdout.includes(token), false);
});
