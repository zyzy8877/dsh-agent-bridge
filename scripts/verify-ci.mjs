import { readFile, readdir, appendFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import manifest from '../package.json' with { type: 'json' };
import { sourceFingerprint } from '../src/package-fingerprint.mjs';
import { verifyEvidence } from './ci-evidence.mjs';

const reports = {};
for (const key of ['unit-darwin', 'unit-win32', 'dsh-darwin', 'dsh-win32']) {
  reports[key] = JSON.parse(await readFile('reports/' + key + '.json', 'utf8'));
}
const digest = createHash('sha256').update(await readFile('dist/dsh-codex-bridge.tgz')).digest('hex');
const passed = verifyEvidence(reports, {
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  files: (await readdir('test')).filter(file => file.endsWith('.test.mjs')).length,
  fingerprint: sourceFingerprint('.'), hostVersion: manifest.peerDependencies['@deepseek-ai/dsh'], digest,
});
const summary = 'macOS 与 Windows 均通过 ' + passed + ' 项单元测试。真实 DSH 的两种安装来源均完成模拟模型任务、审核和重启，五组原生检查通过。\n\n候选包 SHA-256 为 ' + digest;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
