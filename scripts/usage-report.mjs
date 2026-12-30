// 按周汇总桥接的使用情况，用于改动前后对照。只读，只输出数字、工具名和版本号，不输出指令、回复或会话正文。
//   node scripts/usage-report.mjs [--week YYYY-MM-DD]
// --week 取该日所在的那一周（周一起），省略时是当前这一周。
// 数据来源：计划库（执行、审核、用量）、Bridge 诊断日志（调用与运行时间段）、本周执行用到的 DSH 会话（时间去向）。
// 会话经宿主自己的持久化插件只读打开，须在 Harness 自带的运行时里进行；用普通 node 启动时会自动改用它重新执行。
// 不随插件包发布，只在仓库里使用。
import { readdirSync, readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readBridgeConfig, relaunchInHostRuntime } from './host-runtime.mjs';
import { dshHome, hostRequire } from './host-location.mjs';

// 报告按 UTC+8 划分周并显示时间，与 CHANGELOG 的时间口径一致。
const reportOffsetMs = 8 * 3600 * 1000;
const dayMs = 24 * 3600 * 1000;
const comparedWeeks = 8;
// 执行记录的开始时间是桥接创建记录的时刻，比会话里那一轮的开始略早；放宽这么多再匹配。
const windowSlackMs = 5000;
// DSH 回复开头的这些说法表示它没做完就交回了。只看开头，正文里出现同样的词不算。
const unfinishedOpening = /进展|未完成|部分完成|尚未|受阻|阻塞|未能|中断|仍未|blocked|in progress/i;
const replyOpeningChars = 90;

export const reportDay = instantMs => new Date(instantMs + reportOffsetMs).toISOString().slice(0, 10);
const reportMinute = iso => new Date(Date.parse(iso) + reportOffsetMs).toISOString().slice(5, 16).replace('T', ' ');

// dayText 按 UTC+8 的日历日理解。返回它所在那一周的周一日期，以及这一周的起止时刻（左闭右开）。
export function weekRangeContaining(dayText) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayText);
  const dayStart = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : NaN;
  if (!Number.isFinite(dayStart) || new Date(dayStart).toISOString().slice(0, 10) !== dayText) throw new Error('--week 需要一个有效日期，格式 YYYY-MM-DD');
  const monday = dayStart - ((new Date(dayStart).getUTCDay() + 6) % 7) * dayMs;
  return { monday: new Date(monday).toISOString().slice(0, 10),
    from: new Date(monday - reportOffsetMs).toISOString(), to: new Date(monday + 7 * dayMs - reportOffsetMs).toISOString() };
}

const durationMinutes = (fromIso, toIso) => (Date.parse(toIso) - Date.parse(fromIso)) / 60000;
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };

// 一周内的计划、执行和审核。归属规则：计划按创建时间，执行按开始时间，审核按结论时间。
// 一次通过率看的是首次审核落在这一周的阶段；返工占比是第二次及以后的执行占全部执行时长的比例。
export function summarizeExecutions(store, range) {
  const inRange = iso => typeof iso === 'string' && iso >= range.from && iso < range.to;
  const planIds = new Set(store.plans.filter(plan => inRange(plan.createdAt)).map(plan => plan.id));
  const attempts = store.attempts.filter(attempt => inRange(attempt.startedAt));
  const minutesOf = attempt => attempt.endedAt ? durationMinutes(attempt.startedAt, attempt.endedAt) : 0;
  const total = pick => attempts.reduce((sum, attempt) => sum + (pick(attempt) ?? 0), 0);
  const endReasons = {};
  for (const attempt of attempts) endReasons[attempt.endReason ?? 'running'] = (endReasons[attempt.endReason ?? 'running'] ?? 0) + 1;
  const verdicts = reviews => ({ pass: reviews.filter(review => review.verdict === 'pass').length, revise: reviews.filter(review => review.verdict === 'revise').length });
  const firstReviews = store.stageReviews.filter(review => review.ordinal === 0 && inRange(review.reviewedAt));
  const completed = attempts.filter(attempt => attempt.endReason === 'completed');
  const runMinutes = total(minutesOf);
  return {
    plans: planIds.size, stages: store.stages.filter(stage => planIds.has(stage.planId)).length, attempts: attempts.length, endReasons,
    runMinutes, steps: total(attempt => attempt.steps), toolCalls: total(attempt => attempt.toolCalls),
    tokens: { input: total(attempt => attempt.inputTokens), cacheRead: total(attempt => attempt.cacheReadTokens), output: total(attempt => attempt.outputTokens) },
    stageReviews: verdicts(store.stageReviews.filter(review => inRange(review.reviewedAt))),
    taskReviews: verdicts(store.taskReviews.filter(review => inRange(review.reviewedAt))),
    firstPass: { stages: firstReviews.length, passed: firstReviews.filter(review => review.verdict === 'pass').length },
    reworkMinutes: attempts.filter(attempt => attempt.ordinal > 0).reduce((sum, attempt) => sum + minutesOf(attempt), 0),
    unfinishedHandoffs: { completed: completed.length, selfReported: completed.filter(attempt => unfinishedOpening.test(attempt.replyOpening ?? '')).length },
  };
}

// 把会话事件拆成模型生成、工具执行和其他。sessions 的每一项是一个会话的全部事件，加上本周在这个会话上各次执行的起止毫秒数；
// 只统计落在这些时间窗里且已经结束的轮次，用户自己在同一会话里发起的轮次不计入。
// 失败的模型请求：每次重试事件之前等了多久。等待从该步开始或上一次重试的退避结束算起。
// 工具耗时只取每次调用的第一条返回：宿主裁剪旧的工具返回时会把它重发一遍，按最后一条算会把耗时算成几个小时。
export function summarizeSessionTime(sessions) {
  const summary = { turns: 0, steps: 0, totalMs: 0, modelMs: 0, toolMs: 0, steppedMs: 0, failedWaitsMs: {}, tools: {} };
  for (const { events, windows } of sessions) {
    const turns = new Map(), steps = new Map(), calls = new Map(), retries = [];
    for (const event of events) {
      const body = event.data ?? {};
      if (event.type === 'turn/start') {
        if (windows.some(window => event.time >= window.from - windowSlackMs && event.time <= window.to)) turns.set(body.turn, { start: event.time });
        continue;
      }
      const turn = turns.get(body.turn);
      if (!turn) continue;
      const stepKey = body.turn + '/' + body.step;
      const step = steps.get(stepKey);
      if (event.type === 'turn/end') turn.end = event.time;
      else if (event.type === 'step/start') steps.set(stepKey, { turn: body.turn, start: event.time, requestFrom: event.time });
      else if (event.type === 'llm/retry' && step) {
        retries.push({ turn: body.turn, code: body.failure?.code ?? 'UNKNOWN', waitedMs: event.time - step.requestFrom });
        step.requestFrom = event.time + (body.delayMs ?? 0);
      } else if (event.type === 'assistant/message' && step) step.answered = event.time;
      else if (event.type === 'step/end' && step) step.end = event.time;
      else if (event.type === 'tool/call') calls.set(body.callId, { turn: body.turn, name: body.name, start: event.time });
      else if (event.type === 'tool/result') {
        const call = calls.get(body.message?.toolCallId ?? body.message?.source?.callId);
        if (call && call.end === undefined) call.end = event.time;
      }
    }
    const finished = turnNumber => turns.get(turnNumber)?.end !== undefined;
    for (const turn of turns.values()) { if (turn.end === undefined) continue; summary.turns += 1; summary.totalMs += turn.end - turn.start; }
    for (const step of steps.values()) {
      if (!finished(step.turn)) continue;
      summary.steps += 1;
      if (step.answered !== undefined) summary.modelMs += step.answered - step.start;
      if (step.answered !== undefined && step.end !== undefined) summary.toolMs += step.end - step.answered;
      if (step.end !== undefined) summary.steppedMs += step.end - step.start;
    }
    for (const retry of retries) if (finished(retry.turn)) (summary.failedWaitsMs[retry.code] ??= []).push(retry.waitedMs);
    for (const call of calls.values()) {
      if (!finished(call.turn) || call.end === undefined) continue;
      const tool = summary.tools[call.name] ??= { calls: 0, ms: 0 };
      tool.calls += 1; tool.ms += call.end - call.start;
    }
  }
  return summary;
}

// 桥接日志里的 MCP 调用和运行时间段。运行时间段按启动批次算：从 plugin.ready 到 plugin.stopped；
// 没有停止记录的批次（进程被直接结束），最新一批算到 nowIso，更早的算到它最后一条记录。
// 未运行时长从“这一周的开头”和“日志最早一条记录”里较晚的那个算起，日志被轮转掉的部分不计入。
export function summarizeBridgeLog(records, range, nowIso) {
  const ordered = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const tools = {};
  for (const record of ordered) {
    const outcome = { 'mcp.call.completed': 'completed', 'mcp.call.rejected': 'rejected', 'mcp.call.failed': 'failed' }[record.event];
    if (!outcome || record.timestamp < range.from || record.timestamp >= range.to) continue;
    const tool = tools[record.tool_name ?? '(未记录)'] ??= { completed: 0, rejected: 0, failed: 0, durationsMs: [] };
    tool[outcome] += 1;
    if (outcome === 'completed' && Number.isFinite(record.duration_ms)) tool.durationsMs.push(record.duration_ms);
  }
  const boots = new Map();
  let latestBoot = null;
  for (const record of ordered) {
    const boot = boots.get(record.boot_id) ?? boots.set(record.boot_id, { version: record.plugin_version }).get(record.boot_id);
    boot.lastSeen = record.timestamp;
    // 首条日志可能早于就绪，按时间顺序记录最后就绪的批次，保留明细的首次出现顺序。
    if (record.event === 'plugin.ready') {
      boot.readyAt = record.timestamp;
      latestBoot = boot;
    }
    if (record.event === 'plugin.stopped') boot.stoppedAt = record.timestamp;
  }
  const until = range.to < nowIso ? range.to : nowIso;
  const runs = [];
  for (const boot of boots.values()) {
    if (!boot.readyAt) continue;
    const from = boot.readyAt > range.from ? boot.readyAt : range.from;
    const stopped = boot.stoppedAt ?? (boot === latestBoot ? nowIso : boot.lastSeen);
    const to = stopped < until ? stopped : until;
    // 周区间左闭右开，到达周末时就应显示截断时间，不能再显示“现在”。
    const stillRunning = !boot.stoppedAt && boot === latestBoot && nowIso < range.to;
    if (to > from) runs.push({ from, to, version: boot.version, stillRunning });
  }
  const logFrom = ordered[0]?.timestamp ?? null;
  const observedFrom = logFrom === null || logFrom < range.from ? range.from : logFrom;
  const observedMinutes = logFrom !== null && until > observedFrom ? durationMinutes(observedFrom, until) : 0;
  // 运行时间段可能来自重叠的启动批次；在副本里按开始时间排序后合并，不改变 runs 的顺序和明细。
  const observedRuns = runs
    .map(run => ({ from: run.from > observedFrom ? run.from : observedFrom, to: run.to }))
    .filter(run => run.to > run.from)
    .sort((a, b) => a.from.localeCompare(b.from));
  let runningMinutes = 0;
  let runningUntil = null;
  for (const run of observedRuns) {
    if (runningUntil === null || run.from > runningUntil) {
      runningMinutes += durationMinutes(run.from, run.to);
      runningUntil = run.to;
    } else if (run.to > runningUntil) {
      runningMinutes += durationMinutes(runningUntil, run.to);
      runningUntil = run.to;
    }
  }
  return { tools, runs, logFrom, observedFrom, notRunningMinutes: Math.max(0, observedMinutes - runningMinutes) };
}

function readPlanStore(DatabaseSync, databasePath) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = sql => db.prepare(sql).all();
    return {
      plans: rows('SELECT id, created_at AS createdAt FROM plans'),
      stages: rows('SELECT id, plan_id AS planId FROM stages'),
      attempts: rows(`SELECT stage_id AS stageId, ordinal, session_id AS sessionId, started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason,
        steps, tool_calls AS toolCalls, json_extract(detail, '$.usage.input') AS inputTokens, json_extract(detail, '$.usage.cacheRead') AS cacheReadTokens,
        json_extract(detail, '$.usage.output') AS outputTokens, substr(final_text, 1, ${replyOpeningChars}) AS replyOpening FROM attempts`),
      stageReviews: rows('SELECT stage_id AS stageId, ordinal, verdict, reviewed_at AS reviewedAt FROM stage_reviews'),
      taskReviews: rows('SELECT plan_id AS planId, verdict, reviewed_at AS reviewedAt FROM task_reviews'),
    };
  } finally { db.close(); }
}

// 按行解析 JSON。正在写入的文件最后一行可能不完整，只跳过这一行；其他位置解析失败说明文件格式变了，照常抛出。
function parseJsonLines(text) {
  const lines = text.split('\n').filter(Boolean);
  return lines.flatMap((line, index) => {
    try { return [JSON.parse(line)]; }
    catch (fault) { if (index === lines.length - 1) return []; throw fault; }
  });
}

function readBridgeLogRecords(directory) {
  const records = [];
  for (const name of readdirSync(directory).filter(entry => /^bridge.*\.jsonl(\.gz)?$/.test(entry)).sort()) {
    const bytes = readFileSync(join(directory, name));
    records.push(...parseJsonLines(name.endsWith('.gz') ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8')));
  }
  return records;
}

// 经宿主的会话持久化插件读会话：目录布局、分段压缩、代际文件和历史格式转换都由它负责，这里只拿到当前格式的事件。
// 只读打开不加锁、不写任何文件，Harness 运行中也可以读。内置 profile 用的是 JSONL 后端，根目录是主目录下的 sessions。
async function openSessionStore(sessionRoot) {
  const host = hostRequire();
  const { Context } = host('@deepseek-ai/cordis');
  const backend = new Context().plugin(host('@deepseek-ai/dsh-session-persistence-jsonl'), { root: sessionRoot });
  await backend.await();
  const persistence = backend.ctx.get('sessionPersistence');
  return {
    // 会话已被 DSH 删除时返回 null，由调用方计数。
    async events(sessionId) {
      if (!await persistence.stat(sessionId)) return null;
      const reader = await persistence.open(sessionId, 'read');
      try { return (await reader.read()).events; }
      finally { await reader.close(); }
    },
    close: () => backend.dispose(),
  };
}

const fixed = (value, digits = 1) => value.toFixed(digits);
const share = (part, whole) => whole ? Math.round(part / whole * 100) + '%' : '-';
const millions = tokens => fixed(tokens / 1e6) + 'M';

function renderExecutions(week) {
  const reasons = Object.entries(week.endReasons).map(([reason, count]) => reason + ' ' + count).join('，') || '无';
  return [
    '  计划 ' + week.plans + '，阶段 ' + week.stages + '，执行 ' + week.attempts + ' 次（' + reasons + '）',
    '  DSH 执行 ' + fixed(week.runMinutes, 0) + ' 分钟，' + week.steps + ' 步，' + week.toolCalls + ' 次工具调用',
    '  用量：输入 ' + millions(week.tokens.input) + '，缓存读取 ' + millions(week.tokens.cacheRead) + '，输出 ' + millions(week.tokens.output) + ' token',
    '  阶段审核 通过 ' + week.stageReviews.pass + '，返工 ' + week.stageReviews.revise + '；终审 通过 ' + week.taskReviews.pass + '，返工 ' + week.taskReviews.revise,
    '  一次通过 ' + week.firstPass.passed + '/' + week.firstPass.stages + '（' + share(week.firstPass.passed, week.firstPass.stages) + '）；返工占执行时间 '
      + share(week.reworkMinutes, week.runMinutes) + '；回复开头自述未完成 ' + week.unfinishedHandoffs.selfReported + '/' + week.unfinishedHandoffs.completed
      + '（' + share(week.unfinishedHandoffs.selfReported, week.unfinishedHandoffs.completed) + '）',
  ];
}

function renderWeekTable(weeks) {
  const lines = ['  周一         计划  执行  执行分钟    步数  一次通过    返工占比  自述未完成'];
  for (const { monday, week } of weeks) {
    lines.push('  ' + [monday, String(week.plans).padStart(4), String(week.attempts).padStart(4), fixed(week.runMinutes, 0).padStart(8), String(week.steps).padStart(6),
      (week.firstPass.passed + '/' + week.firstPass.stages + ' ' + share(week.firstPass.passed, week.firstPass.stages)).padStart(10),
      share(week.reworkMinutes, week.runMinutes).padStart(8), (week.unfinishedHandoffs.selfReported + '/' + week.unfinishedHandoffs.completed).padStart(8)].join('  '));
  }
  return lines;
}

function renderSessionTime(time, sessionCount, missingSessions) {
  if (!time.turns) return ['  本周执行用到的会话里没有可统计的轮次' + (missingSessions ? '（' + missingSessions + ' 个会话文件已不存在）' : '')];
  const minutes = ms => fixed(ms / 60000);
  const failed = Object.entries(time.failedWaitsMs).sort((a, b) => b[1].length - a[1].length);
  const failedMs = failed.reduce((sum, [, waits]) => sum + waits.reduce((a, b) => a + b, 0), 0);
  const lines = [
    '  ' + time.turns + ' 轮、' + time.steps + ' 步，来自 ' + sessionCount + ' 个会话' + (missingSessions ? '（另有 ' + missingSessions + ' 个会话文件已不存在）' : '') + '，合计 ' + minutes(time.totalMs) + ' 分钟',
    '  模型生成 ' + minutes(time.modelMs) + ' 分钟（' + share(time.modelMs, time.totalMs) + '），工具执行 ' + minutes(time.toolMs) + ' 分钟（' + share(time.toolMs, time.totalMs)
      + '），其他 ' + minutes(time.totalMs - time.steppedMs) + ' 分钟（' + share(time.totalMs - time.steppedMs, time.totalMs) + '）',
    '  失败的模型请求 ' + failed.reduce((sum, [, waits]) => sum + waits.length, 0) + ' 次，失败前共等待 ' + minutes(failedMs) + ' 分钟（占执行时间 ' + share(failedMs, time.totalMs) + '）',
  ];
  for (const [code, waits] of failed) {
    lines.push('    ' + code + ' ' + waits.length + ' 次，合计 ' + minutes(waits.reduce((a, b) => a + b, 0)) + ' 分钟，中位 ' + fixed(median(waits) / 1000, 0) + ' 秒，最长 ' + fixed(Math.max(...waits) / 1000, 0) + ' 秒');
  }
  const tools = Object.entries(time.tools).sort((a, b) => b[1].ms - a[1].ms).slice(0, 6);
  if (tools.length) lines.push('  工具（按耗时，并行调用会重复计时）：' + tools.map(([name, tool]) => name + ' ' + tool.calls + ' 次 ' + minutes(tool.ms) + ' 分钟').join('；'));
  return lines;
}

function renderBridgeLog(log) {
  const tools = Object.entries(log.tools).sort((a, b) => (b[1].completed + b[1].rejected + b[1].failed) - (a[1].completed + a[1].rejected + a[1].failed));
  const count = pick => tools.reduce((sum, [, tool]) => sum + pick(tool), 0);
  const lines = [
    '  日志覆盖自 ' + (log.logFrom ? reportMinute(log.logFrom) : '（没有日志）') + '；MCP 调用 ' + count(tool => tool.completed + tool.rejected + tool.failed)
      + ' 次，其中被拒绝 ' + count(tool => tool.rejected) + '，失败 ' + count(tool => tool.failed),
  ];
  for (const [name, tool] of tools) {
    lines.push('    ' + name.padEnd(24) + String(tool.completed + tool.rejected + tool.failed).padStart(5) + ' 次，拒绝 ' + tool.rejected + '，失败 ' + tool.failed
      + '，耗时中位 ' + (tool.durationsMs.length ? fixed(median(tool.durationsMs), 0) + ' ms' : '-'));
  }
  lines.push('  运行时间段：' + (log.runs.length ? '' : '本周没有运行记录'));
  for (const run of log.runs) {
    lines.push('    ' + reportMinute(run.from) + ' → ' + (run.stillRunning ? '现在       ' : reportMinute(run.to)) + '  ' + String(run.version).padEnd(14) + fixed(durationMinutes(run.from, run.to), 0).padStart(6) + ' 分钟');
  }
  lines.push('  未运行合计 ' + fixed(log.notRunningMinutes, 0) + ' 分钟（自 ' + reportMinute(log.observedFrom) + ' 起算，包含 Harness 本身没开的时间）');
  return lines;
}

function parseArguments(argv) {
  if (argv.length === 0) return {};
  if (argv.length !== 2 || argv[0] !== '--week') throw new Error('用法：node scripts/usage-report.mjs [--week YYYY-MM-DD]');
  return { week: argv[1] };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const now = new Date();
  const week = weekRangeContaining(options.week ?? reportDay(now.getTime()));
  relaunchInHostRuntime();
  const { DatabaseSync } = await import('node:sqlite');
  const config = await readBridgeConfig();
  const store = readPlanStore(DatabaseSync, config.stateDatabasePath);
  const weeks = [];
  for (let back = comparedWeeks - 1; back >= 0; back--) {
    const range = weekRangeContaining(reportDay(Date.parse(week.from) - back * 7 * dayMs));
    weeks.push({ monday: range.monday, week: summarizeExecutions(store, range) });
  }
  // 每个会话只统计本周在它上面的执行；还没结束的执行算到现在。
  const windowsBySession = new Map();
  for (const attempt of store.attempts) {
    if (!attempt.sessionId || typeof attempt.startedAt !== 'string' || attempt.startedAt < week.from || attempt.startedAt >= week.to) continue;
    const windows = windowsBySession.get(attempt.sessionId) ?? windowsBySession.set(attempt.sessionId, []).get(attempt.sessionId);
    windows.push({ from: Date.parse(attempt.startedAt), to: attempt.endedAt ? Date.parse(attempt.endedAt) : now.getTime() });
  }
  const sessions = [];
  let missingSessions = 0;
  const sessionStore = await openSessionStore(join(dshHome, 'sessions'));
  try {
    for (const [sessionId, windows] of windowsBySession) {
      const events = await sessionStore.events(sessionId);
      if (events) sessions.push({ events, windows }); else missingSessions += 1;
    }
  } finally { await sessionStore.close(); }
  const log = summarizeBridgeLog(readBridgeLogRecords(config.logDirectory ?? join(dshHome, 'logs', 'codex-bridge')), week, now.toISOString());
  const lastDay = reportDay(Date.parse(week.to) - dayMs);
  console.log([
    '桥接用量周报 ' + week.monday + ' 至 ' + lastDay + '（UTC+8）',
    '', '一、本周概览', ...renderExecutions(weeks.at(-1).week),
    '', '二、近 ' + comparedWeeks + ' 周', ...renderWeekTable(weeks),
    '', '三、DSH 时间去向', ...renderSessionTime(summarizeSessionTime(sessions), sessions.length, missingSessions),
    '', '四、桥接调用与可用性', ...renderBridgeLog(log),
  ].join('\n'));
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(fault => { console.error(fault.message); process.exitCode = 1; });
}
