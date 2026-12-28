// 按计划统计 Codex 一侧的模型用量与等待空转，用于改动前后对照。只读，只输出汇总数字，不输出会话正文。
//   node scripts/collab-usage.mjs --rollout <Codex 会话记录.jsonl> --plan <planId> [--from ISO] [--to ISO]
//        [--bridge-logs <目录>] [--sessions-root <目录>] [--rates <输入,缓存读取,输出>]
// 数据来源：Codex 会话记录里每次模型请求一条 token_usage_record，以及 Bridge 诊断日志的阶段迁移。
// 默认窗口从派发所在的 Codex 轮次开头算起；segments 把它拆成派发准备与计划登记之后两段。
// relatedThreads 汇总同一聊天派生的线程（自动审批、子代理），它们不在主会话记录里，费用另列，不与主聊天相加。
// 不随插件包发布，只在仓库里使用。
import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dshHome } from './host-location.mjs';

// Codex 官方费率，每百万 token 的 credits（Standard 速度）。其他模型须用 --rates 显式给出，不猜。
const modelRates = {
  'gpt-6.2-astra': { input: 200, cached: 10, output: 1000 },
  'gpt-6.2-sol': { input: 50, cached: 2.5, output: 250 },
  'gpt-6.1-sol': { input: 50, cached: 2.5, output: 250 },
};
// 超过这个输入规模，API 与购买的 credits 按长上下文费率计；订阅内额度是否加价以官方说明为准，这里只报告占比。
const longContextTokens = 272_000;
const readOnlyHarnessTools = new Set(['plan_get', 'stage_events', 'plan_wait', 'harness_status', 'plan_record', 'plan_list', 'session_binding_get']);
const executingStates = new Set(['running', 'waiting_background', 'submitting', 'queued']);
const dshWorkStates = new Set(['queued', 'submitting', 'running', 'waiting_background', 'waiting_approval', 'waiting_input', 'cancel_requested']);
// 进入 needs_attention 又在这么短时间内回到原状态的，视为读取抖动，不计入时段划分。
const flapSeconds = 10;

export const requestKinds = {
  work: '本地独立核验（不调 Bridge）',
  idleReturn: '长等待空返回后的续等',
  idleProbe: '空返回后的例行探查',
  runningProbe: '其他运行中探查',
  write: '审核、返工、取消等写操作',
  shortPoll: '短轮询（不足 20 秒）',
  reviewRead: '待审时读取成果',
  waitEnded: '长等待，以事件结束',
  otherRead: '其他只读查询',
  message: '消息与询问用户',
};

const outputText = output => typeof output === 'string' ? output : JSON.stringify(output ?? '');

// 解析一行会话记录，只保留统计所需的字段。不认识的行返回 null。
export function parseRolloutLine(line) {
  if (!line.startsWith('{"timestamp":"')) return null;
  const record = JSON.parse(line);
  const payload = record.payload ?? {};
  const base = { ts: record.timestamp };
  if (record.type === 'token_usage_record') return { ...base, kind: 'usage', model: payload.model ?? null, usage: payload.usage };
  if (record.type === 'response_item') {
    if (payload.type === 'function_call') return { ...base, kind: 'call', name: payload.name, callId: payload.call_id, arguments: payload.arguments };
    if (payload.type === 'custom_tool_call') return { ...base, kind: 'call', name: 'exec', callId: payload.call_id };
    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      return { ...base, kind: 'output', callId: payload.call_id, head: outputText(payload.output).slice(0, 300) };
    }
    if (payload.type === 'message') return { ...base, kind: payload.role === 'user' ? 'userMessage' : 'assistantMessage' };
    return null;
  }
  if (record.type === 'event_msg' && payload.type === 'task_complete') return { ...base, kind: 'turnComplete' };
  if (record.type === 'event_msg' && payload.type === 'task_started') return { ...base, kind: 'turnStart' };
  if (record.type === 'event_msg' && payload.type === 'item_completed' && payload.item?.type === 'McpToolCall') {
    const item = payload.item;
    const parsed = { ...base, kind: 'mcp', server: item.server, tool: item.tool, planId: item.arguments?.planId ?? null, state: null };
    if (String(item.server).startsWith('harness') && ['plan_get', 'plan_wait'].includes(item.tool)) {
      const text = (item.result?.content ?? []).map(part => part?.text ?? '').join('');
      try {
        const stages = JSON.parse(text).stages ?? [];
        parsed.state = stages.find(stage => stage.reviewState !== 'passed')?.executionState ?? null;
      } catch { /* 返回不是 JSON（例如报错文本）时不记录阶段状态。 */ }
    }
    return parsed;
  }
  return null;
}

export async function readRollout(lines, from) {
  const rows = [];
  for await (const line of lines) {
    // 行首就是时间戳，先按前缀过滤，避免解析几百 MB 的历史记录。
    if (line.slice(14, 38) < from) continue;
    const row = parseRolloutLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

// 每次模型请求：它发出的调用（outs）和触发它的输入（inputs）。
function groupRequests(rows) {
  const requests = []; let outs = []; let inputs = [];
  for (const row of rows) {
    if (row.kind === 'call' || row.kind === 'assistantMessage') outs.push(row);
    else if (row.kind === 'output' || row.kind === 'userMessage') inputs.push(row);
    else if (row.kind === 'usage') { requests.push({ ts: row.ts, model: row.model, usage: row.usage, outs, inputs }); outs = []; inputs = []; }
  }
  return requests;
}

export function classifyRequests(rows, planId, from, to) {
  const outputs = new Map(rows.filter(row => row.kind === 'output').map(row => [row.callId, row]));
  const harness = rows.filter(row => row.kind === 'mcp' && String(row.server).startsWith('harness') && (!row.planId || row.planId === planId));
  const harnessBetween = (start, end) => harness.filter(row => row.ts >= start && row.ts <= end);
  const classified = [];
  let previous = null;
  for (const request of groupRequests(rows)) {
    if (request.ts < from || request.ts > to) continue;
    const execs = request.outs.filter(row => row.kind === 'call' && row.name === 'exec');
    const waits = request.outs.filter(row => row.kind === 'call' && row.name === 'wait');
    let kind;
    if (waits.length && !execs.length) {
      const wait = waits[0];
      const output = outputs.get(wait.callId);
      const yieldMs = JSON.parse(wait.arguments || '{}').yield_time_ms ?? 0;
      const polled = output ? harnessBetween(wait.ts, output.ts).some(row => row.tool === 'plan_wait') : false;
      if (polled || yieldMs >= 20_000) kind = output?.head.includes('Script running') ? 'idleReturn' : 'waitEnded';
      else kind = 'shortPoll';
    } else {
      const calls = execs.flatMap(exec => { const output = outputs.get(exec.callId); return output ? harnessBetween(exec.ts, output.ts) : []; });
      const tools = new Set(calls.map(row => row.tool));
      if (tools.size && [...tools].every(tool => readOnlyHarnessTools.has(tool))) {
        const state = calls.filter(row => row.state !== null).at(-1)?.state ?? null;
        if (executingStates.has(state)) kind = previous === 'idleReturn' ? 'idleProbe' : 'runningProbe';
        else kind = state === 'awaiting_review' ? 'reviewRead' : 'otherRead';
      } else if (tools.size) kind = 'write';
      else kind = execs.length ? 'work' : 'message';
    }
    classified.push({ ts: request.ts, model: request.model, usage: request.usage, kind });
    previous = kind;
  }
  return classified;
}

export function requestCredits(usage, rates) {
  const fresh = usage.input_tokens - usage.cached_input_tokens;
  return (fresh * rates.input + usage.cached_input_tokens * rates.cached + usage.output_tokens * rates.output) / 1e6;
}

// 默认窗口从派发所在的 Codex 轮次开头算起：写任务书、查绑定、提交请求时计划还没登记，按日志起点会漏掉这部分。
// 找不到轮次开头（记录被截断或格式变化）时退回日志起点，并如实标出。
export function dispatchTurnStart(rows, planLogStart) {
  return rows.filter(row => row.kind === 'turnStart' && row.ts <= planLogStart).at(-1)?.ts ?? null;
}

// 把窗口内的请求按计划日志起点拆成“派发准备”和“计划登记之后”两段，两段相加等于总数，不重复计算。
export function segmentTotals(classified, planLogStart, override) {
  const total = requests => ({ requests: requests.length,
    credits: Number(requests.reduce((sum, request) => sum + requestCredits(request.usage, ratesFor(request.model, override)), 0).toFixed(2)) });
  return { preparation: total(classified.filter(request => request.ts < planLogStart)), sincePlanLog: total(classified.filter(request => request.ts >= planLogStart)) };
}

// 同一聊天派生出的线程（自动审批、子代理）各写自己的会话记录，session_id 与主聊天相同，这里按来源分别汇总。
// 只读每个文件的首行判断归属，命中的文件才读用量。没有内置费率的模型只报 token，credits 记为 null，不猜。
export async function relatedThreadUsage({ sessionsRoot, mainMeta, from, to }) {
  const lookbackDays = 7;
  const days = [];
  for (let time = Date.parse(from) - lookbackDays * 86400000; time <= Date.parse(to) + 86400000; time += 86400000) {
    const day = new Date(time).toISOString();
    days.push(join(sessionsRoot, day.slice(0, 4), day.slice(5, 7), day.slice(8, 10)));
  }
  const bySource = {};
  for (const directory of days) {
    let names;
    try { names = readdirSync(directory).filter(name => name.endsWith('.jsonl')); } catch { continue; } // 当天没有会话目录
    for (const name of names) {
      const path = join(directory, name);
      const meta = await readSessionMeta(path);
      if (!meta || meta.session_id !== mainMeta.session_id || meta.id === mainMeta.id) continue;
      const source = bySource[meta.thread_source ?? 'unknown'] ??= { threads: 0, requests: 0, freshInputTokens: 0, cachedInputTokens: 0, outputTokens: 0, credits: 0, models: [] };
      let used = false;
      for (const row of await readRollout(createInterface({ input: createReadStream(path), crlfDelay: Infinity }), from)) {
        if (row.kind !== 'usage' || row.ts > to) continue;
        used = true;
        source.requests += 1;
        source.freshInputTokens += row.usage.input_tokens - row.usage.cached_input_tokens;
        source.cachedInputTokens += row.usage.cached_input_tokens; source.outputTokens += row.usage.output_tokens;
        if (!source.models.includes(row.model)) source.models.push(row.model);
        const rates = modelRates[row.model];
        source.credits = rates && source.credits !== null ? source.credits + requestCredits(row.usage, rates) : null;
      }
      if (used) source.threads += 1;
    }
  }
  for (const [name, source] of Object.entries(bySource)) {
    if (!source.requests) delete bySource[name];
    else if (source.credits !== null) source.credits = Number(source.credits.toFixed(2));
  }
  return bySource;
}

export async function readSessionMeta(path) {
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    lines.close();
    try { const record = JSON.parse(line); return record.type === 'session_meta' ? record.payload : null; }
    catch { return null; } // 首行不是完整 JSON：不是可识别的会话记录
  }
  return null;
}

function ratesFor(model, override) {
  if (override) return override;
  const rates = modelRates[model];
  if (!rates) throw new Error('模型 ' + model + ' 没有内置费率，请用 --rates <输入,缓存读取,输出> 给出每百万 token 的 credits');
  return rates;
}

export function readBridgeLog(directory, planId) {
  const records = [];
  for (const name of readdirSync(directory).filter(name => /^bridge.*\.jsonl(\.gz)?$/.test(name)).sort()) {
    const bytes = readFileSync(join(directory, name));
    const text = name.endsWith('.gz') ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8');
    for (const line of text.split('\n')) {
      if (!line.includes(planId)) continue;
      const record = JSON.parse(line);
      if (record.plan_id === planId) records.push(record);
    }
  }
  return records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

// 时段划分：以最近一次有效迁移的状态为准，剔除短暂进出 needs_attention 的抖动。
export function bridgeTimeline(records, from, to) {
  const transitions = records.filter(record => record.event === 'stage.transition');
  const seconds = (a, b) => (Date.parse(b) - Date.parse(a)) / 1000;
  const flaps = new Set();
  transitions.forEach((record, index) => {
    if (record.execution_state !== 'needs_attention') return;
    const next = transitions.slice(index + 1).find(other => other.stage_id === record.stage_id);
    if (next && next.previous_state === 'needs_attention' && seconds(record.timestamp, next.timestamp) <= flapSeconds) { flaps.add(record); flaps.add(next); }
  });
  const steady = transitions.filter(record => !flaps.has(record));
  const minutes = { dsh: 0, review: 0, attention: 0 };
  steady.forEach((record, index) => {
    const start = record.timestamp < from ? from : record.timestamp;
    const endRaw = steady[index + 1]?.timestamp ?? to;
    const end = endRaw > to ? to : endRaw;
    if (end <= start) return;
    const bucket = dshWorkStates.has(record.execution_state) ? 'dsh' : record.execution_state === 'awaiting_review' ? 'review' : record.execution_state === 'passed' ? null : 'attention';
    if (bucket) minutes[bucket] += seconds(start, end) / 60;
  });
  const inWindow = record => record.timestamp >= from && record.timestamp <= to;
  return {
    minutes,
    reviewConclusions: transitions.filter(record => inWindow(record) && record.previous_state === 'awaiting_review' && ['queued', 'passed'].includes(record.execution_state)).length,
    attentionFlaps: [...flaps].filter(record => inWindow(record) && record.execution_state === 'needs_attention').length,
    reconcileFailures: records.filter(record => inWindow(record) && record.event === 'stage.reconcile.failed').length,
    observationDelays: records.filter(record => inWindow(record) && record.event === 'stage.observation.delayed').length,
  };
}

export function summarize(classified, timeline, override) {
  if (!classified.length) throw new Error('时间窗内没有模型用量记录：会话记录、计划编号或时间窗不对，或会话记录格式已变化');
  const round = (value, digits = 1) => Number(value.toFixed(digits));
  let credits = 0; let fresh = 0; let cached = 0; let output = 0;
  const byKind = {};
  for (const request of classified) {
    const cost = requestCredits(request.usage, ratesFor(request.model, override));
    credits += cost;
    fresh += request.usage.input_tokens - request.usage.cached_input_tokens; cached += request.usage.cached_input_tokens; output += request.usage.output_tokens;
    byKind[request.kind] ??= { requests: 0, credits: 0 };
    byKind[request.kind].requests += 1; byKind[request.kind].credits += cost;
  }
  const count = kind => byKind[kind]?.requests ?? 0;
  const share = kind => (byKind[kind]?.credits ?? 0) / credits;
  const contexts = classified.map(request => request.usage.input_tokens);
  const dshHours = timeline.minutes.dsh / 60;
  const longGaps = classified.slice(1).filter((request, index) => (Date.parse(request.ts) - Date.parse(classified[index].ts)) / 1000 >= 300);
  return {
    window: { from: classified[0].ts, to: classified.at(-1).ts },
    requests: classified.length,
    credits: round(credits, 2),
    creditsPerRequest: round(credits / classified.length, 2),
    composition: { freshInputTokens: fresh, cachedInputTokens: cached, outputTokens: output },
    context: { meanInputTokens: Math.round(contexts.reduce((a, b) => a + b, 0) / contexts.length), maxInputTokens: Math.max(...contexts),
      shareAboveLongContextThreshold: round(contexts.filter(value => value > longContextTokens).length / contexts.length, 3) },
    idle: {
      share: round(share('idleReturn') + share('idleProbe'), 3),
      idleReturns: count('idleReturn'), probesAfterIdleReturn: count('idleProbe'),
      idleReturnsPerDshHour: dshHours ? round(count('idleReturn') / dshHours) : null,
      probesPerDshHour: dshHours ? round(count('idleProbe') / dshHours) : null,
    },
    review: { conclusions: timeline.reviewConclusions,
      requestsPerConclusion: timeline.reviewConclusions ? round(classified.length / timeline.reviewConclusions) : null,
      creditsPerConclusion: timeline.reviewConclusions ? round(credits / timeline.reviewConclusions, 2) : null },
    bridge: { dshMinutes: round(timeline.minutes.dsh), reviewMinutes: round(timeline.minutes.review), attentionMinutes: round(timeline.minutes.attention),
      attentionFlaps: timeline.attentionFlaps, reconcileFailures: timeline.reconcileFailures, observationDelays: timeline.observationDelays },
    cacheAfterLongGaps: { requests: longGaps.length,
      hits: longGaps.filter(request => request.usage.cached_input_tokens >= request.usage.input_tokens / 2).length },
    byKind: Object.fromEntries(Object.entries(requestKinds).filter(([kind]) => byKind[kind]).map(([kind, label]) =>
      [kind, { label, requests: byKind[kind].requests, credits: round(byKind[kind].credits, 2), share: round(byKind[kind].credits / credits, 3) }])),
  };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [key, value] = [argv[index], argv[index + 1]];
    if (!key?.startsWith('--') || value === undefined) throw new Error('参数格式：--名称 值');
    options[key.slice(2)] = value;
  }
  if (!options.rollout || !options.plan) throw new Error('用法：node scripts/collab-usage.mjs --rollout <会话记录.jsonl> --plan <planId> [--from ISO] [--to ISO] [--bridge-logs 目录] [--sessions-root 目录] [--rates 输入,缓存读取,输出]');
  if (options.rates) {
    const [input, cached, output] = options.rates.split(',').map(Number);
    if (![input, cached, output].every(Number.isFinite)) throw new Error('--rates 需要三个数字');
    options.rates = { input, cached, output };
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const records = readBridgeLog(options['bridge-logs'] ?? join(dshHome, 'logs', 'codex-bridge'), options.plan);
  if (!records.length && !(options.from && options.to)) throw new Error('Bridge 日志里没有这个计划的记录；日志可能已轮转删除，可用 --from 和 --to 指定时间窗');
  const planLogStart = records[0]?.timestamp;
  // 往前多读 6 小时，用来找派发所在轮次的开头；单轮超过这个跨度的极少，找不到时退回日志起点并标出。
  const lookback = new Date(Date.parse(options.from ?? planLogStart) - 6 * 3600000).toISOString();
  const rows = await readRollout(createInterface({ input: createReadStream(options.rollout), crlfDelay: Infinity }), lookback);
  const turnStart = options.from || !planLogStart ? null : dispatchTurnStart(rows, planLogStart);
  const from = options.from ?? turnStart ?? planLogStart;
  // 默认窗口结束于最后一次终审所在的 Codex 轮次结束时，覆盖终审之后的收尾回复。
  let to = options.to;
  if (!to) {
    const lastReview = records.filter(record => ['plan.reviewed', 'stage.transition'].includes(record.event)).at(-1).timestamp;
    to = rows.find(row => row.kind === 'turnComplete' && row.ts >= lastReview)?.ts ?? lastReview;
  }
  const classified = classifyRequests(rows, options.plan, from, to);
  const mainMeta = await readSessionMeta(options.rollout);
  console.log(JSON.stringify({
    range: { from, to, planLogStart: planLogStart ?? null, startsAt: options.from ? 'explicit' : turnStart ? 'dispatch-turn' : 'plan-log' },
    ...summarize(classified, bridgeTimeline(records, from, to), options.rates),
    segments: planLogStart ? segmentTotals(classified, planLogStart, options.rates) : null,
    relatedThreads: mainMeta
      ? await relatedThreadUsage({ sessionsRoot: options['sessions-root'] ?? join(homedir(), '.codex', 'sessions'), mainMeta, from, to })
      : null,
  }, null, 2));
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(fault => { console.error(fault.message); process.exitCode = 1; });
}
