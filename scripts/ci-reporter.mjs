import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// 只报告可定位故障的错误类型、系统调用和源码位置。断言原文可能含路径、凭据或请求正文。
function failureLocation(error) {
  const cause = error?.cause ?? error;
  const code = String(cause?.code ?? cause?.name ?? '');
  const syscall = String(cause?.syscall ?? '');
  const frame = cause?.stack?.match(/(?:^|[\\/])((?:test|src|scripts)[\\/][\w.-]+\.mjs:\d+:\d+)/m)?.[1];
  const check = cause?.message?.match(/^ACL_(?:CURRENT_USER_READ|UNEXPECTED_READER|(?:[A-Za-z]+Exception|LAUNCH)_\d+)/)?.[0];
  return [error?.failureType, /^[A-Za-z0-9_]{1,40}$/.test(code) && code,
    /^[a-z]{1,20}$/.test(syscall) && syscall, check, frame].filter(Boolean).join(' ') || '未完整运行';
}

// 由 node --test 直接加载。将真实执行的用例排序后计算摘要，避免并发完成顺序影响结果。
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
      yield location + ' ' + entry.name + ' ' + failureLocation(entry.details?.error) + '\n';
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
  if (process.env.GITHUB_OUTPUT) {
    // 与上传的文件分开传递，汇总时可核对取回的报告是否来自这次单测。
    await appendFile(process.env.GITHUB_OUTPUT, 'tests=' + counts.tests + '\ncases_sha256=' + evidence.casesSha256 + '\n');
  }
}
