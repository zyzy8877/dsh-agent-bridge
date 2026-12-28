import { readFile, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertHarnessStopped, backupProfile } from './profile-backup.mjs';
import { withoutBridgeEntry } from './profile-patch.mjs';
import { readOptionalFile, readProfileLocations } from './upgrade-preservation.mjs';
import { relaunchInHostRuntime } from './host-runtime.mjs';
import { cliExecutable } from './host-location.mjs';

const run = promisify(execFile);
// 解析补丁文件用宿主自带的 YAML 解析器，只能在宿主运行时里加载。
relaunchInHostRuntime();
await assertHarnessStopped();
const locations = await readProfileLocations();
const { profile, codexConfig } = locations;
const manifestPath = join(profile, 'package.json');
// 与安装器同一个备份目录、同一种快照：出问题时可以用 rollback.mjs <快照> --restore-snapshot 整体恢复。
const backup = join(homedir(), 'Documents/backup/dsh-codex-bridge', 'before-uninstall-' + new Date().toISOString().replaceAll(':', '-'));
await backupProfile(locations, backup);

const text = bytes => bytes?.toString('utf8');
const originalManifest = await readFile(manifestPath, 'utf8');
const manifest = JSON.parse(originalManifest);
const registered = Boolean(manifest.dependencies?.['dsh-codex-bridge']);
const bundles = manifest.dsh?.profile?.bundles;
if (bundles?.includes('dsh-codex-bridge')) manifest.dsh.profile.bundles = bundles.filter(name => name !== 'dsh-codex-bridge');
const originalCodex = text(await readOptionalFile(codexConfig));
// Codex 配置里的这一块整个由桥接写入，整块移除；补丁文件里的块可能混有用户的其他插件，只删桥接的条目。
const withoutCodexBlock = contents => contents.replace(/# BEGIN CODEX HARNESS BRIDGE[\s\S]*?# END CODEX HARNESS BRIDGE\n?/g, '');
const originalPatch = text(locations.originalPatch);
const rewrites = [
  { path: join(profile, 'cordis.patch.yml'), original: originalPatch, replacement: originalPatch && withoutBridgeEntry(originalPatch) },
  { path: codexConfig, original: originalCodex, replacement: originalCodex && withoutCodexBlock(originalCodex) },
  { path: manifestPath, original: originalManifest, replacement: bundles ? JSON.stringify(manifest, null, 2) + '\n' : originalManifest },
].filter(rewrite => rewrite.original !== undefined && rewrite.replacement !== rewrite.original);

async function replaceFile(path, contents) {
  const temporary = path + '.bridge-removal-' + process.pid;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

const applied = [];
try {
  await assertHarnessStopped();
  for (const rewrite of rewrites) { await replaceFile(rewrite.path, rewrite.replacement); applied.push(rewrite); }
  if (registered) await run(cliExecutable, ['plugin', '--profile', 'desktop', 'remove', '--ignore-scripts', 'dsh-codex-bridge'], { maxBuffer: 1024 * 1024 });
} catch (removalFault) {
  // 只写回仍是本脚本写入内容的文件：宿主的命令行改过的（例如已删掉依赖的清单）不覆盖，由操作者对照备份处理。
  const kept = [];
  for (const rewrite of applied.reverse()) {
    if (await readFile(rewrite.path, 'utf8') === rewrite.replacement) await replaceFile(rewrite.path, rewrite.original);
    else kept.push(rewrite.path);
  }
  throw new Error('卸载失败：' + removalFault.message + '。' + (kept.length ? '以下文件已被改动，未写回：' + kept.join('、') + '。' : '已写回本脚本改过的文件。')
    + '卸载前的备份位于 ' + backup, { cause: removalFault });
}
console.log('桥接已移除，计划记录与 Harness 会话保留。卸载前的备份位于 ' + backup);
