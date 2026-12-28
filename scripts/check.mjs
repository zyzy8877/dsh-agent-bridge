import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// 只检查项目模块和测试入口，场景样例由各自的测试驱动。
for (const directory of ['src', 'scripts', 'test']) {
  for (const file of readdirSync(directory).filter(name => name.endsWith('.mjs')).sort()) {
    execFileSync(process.execPath, ['--check', join(directory, file)], { stdio: 'inherit' });
  }
}
