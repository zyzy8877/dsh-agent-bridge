import { readFile, readdir, appendFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import manifest from '../package.json' with { type: 'json' };
import { sourceFingerprint } from '../src/package-fingerprint.mjs';
import { verifyEvidence } from './ci-evidence.mjs';

const reports = {};
for (const key of ['unit-linux', 'dsh-linux']) {
  reports[key] = JSON.parse(await readFile('reports/' + key + '.json', 'utf8'));
}
const digest = createHash('sha256').update(await readFile('dist/dsh-codex-bridge.tgz')).digest('hex');
const passed = verifyEvidence(reports, {
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  // 复核已下载的报告时没有作业上下文。Actions 中这两项必须来自本次 unit 的输出。
  unitRun: process.env.GITHUB_ACTIONS === 'true' ? {
    tests: Number(process.env.UNIT_TEST_COUNT), casesSha256: process.env.UNIT_CASES_SHA256,
  } : undefined,
  files: (await readdir('test')).filter(file => file.endsWith('.test.mjs')).length,
  fingerprint: sourceFingerprint('.'), hostVersion: manifest.peerDependencies['@deepseek-ai/dsh'], digest,
});
const summary = 'Ubuntu 通过 ' + passed + ' 项单元测试。真实 DSH 的两种安装来源均完成模拟模型任务、审核和重启，五组原生检查通过。\n\n候选包 SHA-256 为 ' + digest;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
