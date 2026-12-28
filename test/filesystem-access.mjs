import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';

// chmod 在 Windows 不能表达“只有本人可读”。检查真实 ACL，避免把只读属性当作访问控制。
export async function assertPrivatePath(path, expectedMode) {
  const entry = await stat(path);
  assert.equal(entry.isDirectory(), expectedMode === 0o700);
  if (process.platform !== 'win32') {
    assert.equal(entry.mode & 0o777, expectedMode);
    return;
  }
  // 与 Windows 作业使用同一套 PowerShell。文件路径作为参数传递，不插入命令文本。
  const script = fileURLToPath(new URL('./read-test-acl.ps1', import.meta.url));
  const args = ['-NoProfile', '-NonInteractive', '-File', script, '-TargetPath', path];
  const options = { windowsHide: true, encoding: 'utf8', timeout: 30000 };
  let command = spawnSync('pwsh.exe', args, options);
  if (command.error?.code === 'ENOENT') command = spawnSync('powershell.exe', args, options);
  if (command.error) throw command.error;
  const permissions = JSON.parse(command.stdout.trim() || '{}');
  if (command.status !== 0) {
    const failure = /^[A-Za-z]+Exception$/.test(permissions.failure) ? permissions.failure : 'LAUNCH';
    throw new Error('ACL_' + failure + '_' + (Number(permissions.line) || 0));
  }
  assert.equal(permissions.current, true, 'ACL_CURRENT_USER_READ');
  assert.equal(permissions.extra, 0, 'ACL_UNEXPECTED_READER');
}

// 仅限测试创建的临时目录。禁止继承到下层，让回退测试能先完成模块暂存再在登记步骤失败。
export async function restrictTestDirectory(directory, access) {
  const subdir = relative(realpathSync(tmpdir()), realpathSync(directory));
  assert(subdir && !isAbsolute(subdir) && subdir.split(sep)[0] !== '..');
  assert(['read-only', 'no-list'].includes(access));
  if (process.platform !== 'win32') {
    const previous = (await stat(directory)).mode & 0o777;
    await chmod(directory, access === 'read-only' ? 0o500 : 0o000);
    return () => chmod(directory, previous);
  }
  const identity = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const sid = identity.match(/S-1-(?:[0-9]+-)+[0-9]+/)?.[0];
  assert(sid, '当前测试账户 SID 缺失');
  const target = '*' + sid;
  execFileSync('icacls.exe', [directory, '/deny', target + (access === 'read-only' ? ':(WD,AD)' : ':(RD)')]);
  return () => execFileSync('icacls.exe', [directory, '/remove:d', target]);
}
