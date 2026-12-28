import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  const script = `
    $ErrorActionPreference = 'Stop'
    $acl = Get-Acl -LiteralPath $env:BRIDGE_TEST_PATH
    $sid = [System.Security.Principal.SecurityIdentifier]
    $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($current, 'S-1-5-18', 'S-1-5-32-544')
    $readable = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
      if ($rule.AccessControlType -ne 'Allow' -or !(1 -band [int]$rule.FileSystemRights)) { continue }
      $who = $rule.IdentityReference.Value
      if ($who -notin $trusted) { throw 'unexpected read grant' }
      if ($who -eq $current) { $readable = $true }
    }
    if (!$readable) { throw 'missing current user access' }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, BRIDGE_TEST_PATH: path }, windowsHide: true });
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
