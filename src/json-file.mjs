import { mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// 整体替换一个 JSON 文件：先写同目录的临时文件并落盘，再改名覆盖。中途失败时原文件保持不变，不会留下写了一半的内容。
// 目录与文件只对当前用户可读写。
export async function replaceJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, path);
}
