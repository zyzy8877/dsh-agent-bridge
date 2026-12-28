import { execFileSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// 由 node --test 直接加载。按文件、行号和名称比对两个系统实际运行的用例，不能只看通过数。
export default async function* report(events) {
  const files = (await readdir('test')).filter(file => file.endsWith('.test.mjs')).sort();
  const seen = new Set();
  const cases = [];
  let counts;
  for await (const { type, data: entry } of events) {
    if (type === 'test:summary' && !entry.file) counts = entry.counts;
    if (!['test:pass', 'test:fail'].includes(type)) continue;
    const file = basename(entry.file ?? '');
    if (!files.includes(file) || entry.name === entry.file) continue;
    if (resolve(entry.file) !== resolve('test', file)) throw new Error('测试文件位于清单外');
    seen.add(file);
    cases.push([file, entry.line, entry.name]);
    if (type === 'test:fail' || entry.skip || entry.todo) {
      const location = relative(process.cwd(), entry.file) + ':' + entry.line;
      yield location + ' ' + entry.name + ' ' + (entry.details?.error?.failureType ?? '未完整运行') + '\n';
    }
  }
  const missing = files.filter(file => !seen.has(file));
  const passed = counts?.tests > 0 && counts.passed === counts.tests && counts.tests === cases.length &&
    !counts.failed && !counts.cancelled && !counts.skipped && !counts.todo && !missing.length;
  const evidence = {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    platform: process.platform, node: process.version, files: files.length, missing, counts,
    casesSha256: createHash('sha256').update(JSON.stringify(cases.map(row => JSON.stringify(row)).sort())).digest('hex'),
  };
  await mkdir('reports', { recursive: true });
  await writeFile('reports/unit-' + process.platform + '.json', JSON.stringify(evidence, null, 2) + '\n');
  yield JSON.stringify(evidence) + '\n';
  if (!passed) throw new Error('完整测试集未通过，请检查失败、缺失或跳过的测试');
}
