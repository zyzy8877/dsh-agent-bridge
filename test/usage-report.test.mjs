import test from 'node:test';
import assert from 'node:assert/strict';
import { weekRangeContaining, summarizeExecutions, summarizeSessionTime, summarizeBridgeLog } from '../scripts/usage-report.mjs';

test('周按 UTC+8 的周一划分：周内任意一天得到同一周，周日属于它之前的周一', () => {
  const week = { monday: '2026-12-21', from: '2026-12-20T16:00:00.000Z', to: '2026-12-27T16:00:00.000Z' };
  assert.deepEqual(weekRangeContaining('2026-12-21'), week);
  assert.deepEqual(weekRangeContaining('2026-12-25'), week);
  assert.deepEqual(weekRangeContaining('2026-12-27'), week);
  assert.equal(weekRangeContaining('2026-12-28').monday, '2026-12-28');
  assert.throws(() => weekRangeContaining('2026-02-31'), /有效日期/);
  assert.throws(() => weekRangeContaining('上周'), /有效日期/);
});

const week = weekRangeContaining('2026-12-21');
const at = (day, time) => new Date(Date.parse('2026-12-' + day + 'T' + time + ':00+08:00')).toISOString();

test('执行汇总：计划按创建时间、执行按开始时间、审核按结论时间归到这一周', () => {
  const store = {
    plans: [{ id: 'earlier', createdAt: at('18', '09:00') }, { id: 'thisWeek', createdAt: at('22', '09:00') }],
    stages: [{ id: 'old', planId: 'earlier' }, { id: 'first', planId: 'thisWeek' }, { id: 'second', planId: 'thisWeek' }],
    attempts: [
      { stageId: 'old', ordinal: 0, startedAt: at('18', '10:00'), endedAt: at('18', '11:00'), endReason: 'completed', steps: 99, toolCalls: 99, inputTokens: 9, cacheReadTokens: 9, outputTokens: 9, replyOpening: '完成' },
      { stageId: 'first', ordinal: 0, startedAt: at('22', '10:00'), endedAt: at('22', '10:10'), endReason: 'completed', steps: 5, toolCalls: 4, inputTokens: 100, cacheReadTokens: 1000, outputTokens: 10, replyOpening: '## 阶段一进展\n已完成的部分' },
      { stageId: 'first', ordinal: 1, startedAt: at('22', '11:00'), endedAt: at('22', '11:05'), endReason: 'completed', steps: 3, toolCalls: 2, inputTokens: 50, cacheReadTokens: 500, outputTokens: 5, replyOpening: '## 返工完成' },
      { stageId: 'second', ordinal: 0, startedAt: at('23', '09:00'), endedAt: at('23', '09:02'), endReason: 'aborted', steps: 1, toolCalls: 0, inputTokens: null, cacheReadTokens: null, outputTokens: null, replyOpening: '' },
      { stageId: 'second', ordinal: 1, startedAt: at('23', '09:30'), endedAt: null, endReason: null, steps: 2, toolCalls: 1, inputTokens: null, cacheReadTokens: null, outputTokens: null, replyOpening: '' },
    ],
    stageReviews: [
      { stageId: 'old', ordinal: 0, verdict: 'pass', reviewedAt: at('18', '12:00') },
      { stageId: 'first', ordinal: 0, verdict: 'revise', reviewedAt: at('22', '10:30') },
      { stageId: 'first', ordinal: 1, verdict: 'pass', reviewedAt: at('22', '11:20') },
    ],
    taskReviews: [{ planId: 'earlier', verdict: 'revise', reviewedAt: at('19', '09:00') }, { planId: 'thisWeek', verdict: 'pass', reviewedAt: at('24', '09:00') }],
  };
  assert.deepEqual(summarizeExecutions(store, week), {
    plans: 1, stages: 2, attempts: 4, endReasons: { completed: 2, aborted: 1, running: 1 },
    // 还在运行的执行没有结束时间，不计时长。
    runMinutes: 17, steps: 11, toolCalls: 7, tokens: { input: 150, cacheRead: 1500, output: 15 },
    stageReviews: { pass: 1, revise: 1 }, taskReviews: { pass: 1, revise: 0 },
    firstPass: { stages: 1, passed: 0 }, reworkMinutes: 5,
    unfinishedHandoffs: { completed: 2, selfReported: 1 },
  });
});

const sessionEvent = (type, time, data) => ({ type, time, data });

test('会话时间去向：超时后重试成功的步，等待计入失败请求；被裁剪后重发的工具返回不改变耗时', () => {
  const events = [
    sessionEvent('turn/start', 1_000, { turn: 1 }),
    sessionEvent('step/start', 1_000, { turn: 1, step: 1 }),
    // 第一次请求挂满 300 秒没有首包，退避 500 毫秒后重试成功。
    sessionEvent('llm/retry', 301_000, { turn: 1, step: 1, failure: { code: 'TIMEOUT' }, delayMs: 500 }),
    sessionEvent('assistant/message', 311_000, { turn: 1, step: 1 }),
    sessionEvent('tool/call', 311_000, { turn: 1, step: 1, callId: 'call-1', name: 'bash' }),
    sessionEvent('tool/result', 313_000, { turn: 1, step: 1, message: { toolCallId: 'call-1' } }),
    sessionEvent('step/end', 313_000, { turn: 1, step: 1 }),
    sessionEvent('step/start', 313_000, { turn: 1, step: 2 }),
    sessionEvent('assistant/message', 321_000, { turn: 1, step: 2 }),
    sessionEvent('step/end', 321_000, { turn: 1, step: 2 }),
    sessionEvent('turn/end', 322_000, { turn: 1 }),
    // 宿主裁剪旧的工具返回时把它重发了一遍，时间已经是很久以后。
    sessionEvent('tool/result', 9_000_000, { turn: 1, step: 1, message: { toolCallId: 'call-1' } }),
    // 用户自己在同一会话里发起的一轮，不在任何执行的时间窗里。
    sessionEvent('turn/start', 500_000, { turn: 2 }),
    sessionEvent('step/start', 500_000, { turn: 2, step: 1 }),
    sessionEvent('assistant/message', 560_000, { turn: 2, step: 1 }),
    sessionEvent('step/end', 560_000, { turn: 2, step: 1 }),
    sessionEvent('turn/end', 560_000, { turn: 2 }),
    // 还没结束的一轮：没有总时长可算，它的步也不计。
    sessionEvent('turn/start', 700_000, { turn: 3 }),
    sessionEvent('step/start', 700_000, { turn: 3, step: 1 }),
    sessionEvent('llm/retry', 760_000, { turn: 3, step: 1, failure: { code: 'TRANSPORT' }, delayMs: 0 }),
    sessionEvent('assistant/message', 770_000, { turn: 3, step: 1 }),
  ];
  // 执行记录的开始时间比会话里那一轮略早。
  const windows = [{ from: 0, to: 322_000 }, { from: 698_000, to: 900_000 }];
  assert.deepEqual(summarizeSessionTime([{ events, windows }]), {
    turns: 1, steps: 2, totalMs: 321_000, modelMs: 318_000, toolMs: 2_000, steppedMs: 320_000,
    failedWaitsMs: { TIMEOUT: [300_000] }, tools: { bash: { calls: 1, ms: 2_000 } },
  });
});

test('会话时间去向：多个会话各用自己的时间窗后相加', () => {
  const oneTurn = offset => [
    sessionEvent('turn/start', offset, { turn: 1 }), sessionEvent('step/start', offset, { turn: 1, step: 1 }),
    sessionEvent('assistant/message', offset + 4_000, { turn: 1, step: 1 }), sessionEvent('step/end', offset + 5_000, { turn: 1, step: 1 }),
    sessionEvent('turn/end', offset + 6_000, { turn: 1 }),
  ];
  const summary = summarizeSessionTime([
    { events: oneTurn(10_000), windows: [{ from: 10_000, to: 16_000 }] },
    // 第二个会话的这一轮落在第一个会话的时间窗里，但不在它自己的时间窗里。
    { events: oneTurn(11_000), windows: [{ from: 100_000, to: 200_000 }] },
    { events: oneTurn(150_000), windows: [{ from: 100_000, to: 200_000 }] },
  ]);
  assert.deepEqual([summary.turns, summary.steps, summary.totalMs, summary.modelMs, summary.toolMs], [2, 2, 12_000, 8_000, 2_000]);
});

const logRecord = (timestamp, event, fields = {}) => ({ timestamp, event, boot_id: 'boot-a', plugin_version: '0.3.0-rc.5', ...fields });

test('桥接日志：调用按结果分类，运行时间段按启动批次划分', () => {
  const records = [
    logRecord(at('22', '10:00'), 'plugin.ready'),
    logRecord(at('22', '10:05'), 'mcp.call.completed', { tool_name: 'plan_wait', duration_ms: 28_000 }),
    logRecord(at('22', '10:06'), 'mcp.call.completed', { tool_name: 'plan_wait', duration_ms: 3_000 }),
    logRecord(at('22', '10:07'), 'mcp.call.completed', { tool_name: 'plan_wait', duration_ms: 28_010 }),
    logRecord(at('22', '10:08'), 'mcp.call.rejected', { tool_name: 'plan_submit' }),
    logRecord(at('22', '10:09'), 'mcp.call.failed', { tool_name: 'plan_submit' }),
    logRecord(at('22', '12:00'), 'plugin.stopped'),
    // 这一批没有停止记录，也不是最新一批：进程被直接结束，算到它最后一条记录。
    logRecord(at('22', '13:00'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.3.0-rc.5-1' }),
    logRecord(at('22', '13:30'), 'mcp.call.completed', { boot_id: 'boot-b', tool_name: 'plan_get', duration_ms: 4 }),
    // 最新一批还在运行，算到现在。
    logRecord(at('22', '15:00'), 'plugin.ready', { boot_id: 'boot-c', plugin_version: '0.3.0-rc.5-2' }),
  ];
  const tools = {
    plan_wait: { completed: 3, rejected: 0, failed: 0, durationsMs: [28_000, 3_000, 28_010] },
    plan_submit: { completed: 0, rejected: 1, failed: 1, durationsMs: [] },
    plan_get: { completed: 1, rejected: 0, failed: 0, durationsMs: [4] },
  };
  const runs = [
    { from: at('22', '10:00'), to: at('22', '12:00'), version: '0.3.0-rc.5', stillRunning: false },
    { from: at('22', '13:00'), to: at('22', '13:30'), version: '0.3.0-rc.5-1', stillRunning: false },
    { from: at('22', '15:00'), to: at('22', '16:00'), version: '0.3.0-rc.5-2', stillRunning: true },
  ];
  const log = summarizeBridgeLog(records, week, at('22', '16:00'));
  assert.deepEqual([log.tools, log.runs], [tools, runs]);
  // 日志从周二 10:00 才开始，更早的部分已被轮转掉：只从 10:00 算到 16:00 共 360 分钟，其中运行 120 + 30 + 60 分钟。
  assert.equal(log.logFrom, at('22', '10:00'));
  assert.equal(log.notRunningMinutes, 150);

  // 日志里还留着上一周的记录时：上一周的调用和运行时间段不计入，未运行时长从这一周的开头算起。
  const previousWeek = [
    logRecord(at('18', '09:00'), 'plugin.ready', { boot_id: 'boot-0' }),
    logRecord(at('18', '09:30'), 'mcp.call.completed', { boot_id: 'boot-0', tool_name: 'plan_get', duration_ms: 5 }),
    logRecord(at('18', '10:00'), 'plugin.stopped', { boot_id: 'boot-0' }),
  ];
  const longer = summarizeBridgeLog([...records, ...previousWeek], week, at('22', '16:00'));
  assert.deepEqual([longer.tools, longer.runs], [tools, runs]);
  assert.equal(longer.observedFrom, week.from);
  // 周一 00:00 到周二 16:00 共 2400 分钟，运行 210 分钟。
  assert.equal(longer.notRunningMinutes, 2190);
});

test('桥接日志：没有日志时不编造运行时间段和未运行时长', () => {
  const log = summarizeBridgeLog([], week, at('22', '16:00'));
  assert.deepEqual([log.tools, log.runs, log.logFrom, log.notRunningMinutes], [{}, [], null, 0]);
});

test('桥接日志：两个启动批次时间重叠时按运行区间并集计算停机，并保留两条明细', () => {
  const records = [
    logRecord(at('22', '10:00'), 'plugin.ready'),
    logRecord(at('22', '10:40'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '11:00'), 'plugin.stopped'),
    logRecord(at('22', '11:20'), 'plugin.stopped', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
  ];
  const log = summarizeBridgeLog(records, week, at('22', '12:00'));
  assert.deepEqual(log.runs, [
    { from: at('22', '10:00'), to: at('22', '11:00'), version: '0.3.0-rc.5', stillRunning: false },
    { from: at('22', '10:40'), to: at('22', '11:20'), version: '0.4.0', stillRunning: false },
  ]);
  // 窗口 10:00–12:00 共 120 分钟，两批的并集为 10:00–11:20 共 80 分钟，停机 40 分钟。
  assert.equal(log.notRunningMinutes, 40);
});

test('桥接日志：一个启动批次包含在另一个批次内时只计一次运行时间', () => {
  const records = [
    logRecord(at('22', '10:00'), 'plugin.ready'),
    logRecord(at('22', '10:20'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '10:40'), 'plugin.stopped', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '11:00'), 'plugin.stopped'),
  ];
  const log = summarizeBridgeLog(records, week, at('22', '12:00'));
  assert.deepEqual(log.runs, [
    { from: at('22', '10:00'), to: at('22', '11:00'), version: '0.3.0-rc.5', stillRunning: false },
    { from: at('22', '10:20'), to: at('22', '10:40'), version: '0.4.0', stillRunning: false },
  ]);
  // 外层批次 60 分钟，内层批次 20 分钟完全落在其中，并集仍是 60 分钟，停机 60 分钟。
  assert.equal(log.notRunningMinutes, 60);
});

test('桥接日志：批次未按开始时间出现时，重叠区间仍按并集计算', () => {
  const records = [
    // boot-b 先出现一条早于它自己 plugin.ready 的记录，使批次出现顺序与实际开始时间不同。
    logRecord(at('22', '10:00'), 'mcp.call.completed', { boot_id: 'boot-b', plugin_version: '0.4.0', tool_name: 'plan_get', duration_ms: 1 }),
    logRecord(at('22', '10:00'), 'plugin.ready'),
    logRecord(at('22', '10:40'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '11:00'), 'plugin.stopped'),
    logRecord(at('22', '11:20'), 'plugin.stopped', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
  ];
  const log = summarizeBridgeLog(records, week, at('22', '12:00'));
  const runs = [...log.runs].sort((a, b) => a.from.localeCompare(b.from));
  assert.deepEqual(runs, [
    { from: at('22', '10:00'), to: at('22', '11:00'), version: '0.3.0-rc.5', stillRunning: false },
    { from: at('22', '10:40'), to: at('22', '11:20'), version: '0.4.0', stillRunning: false },
  ]);
  // 两批重叠 20 分钟，并集 80 分钟，窗口 120 分钟内停机 40 分钟。
  assert.equal(log.notRunningMinutes, 40);
});

test('桥接日志：前后相接的启动批次不重复扣减停机时间', () => {
  const records = [
    logRecord(at('22', '10:00'), 'plugin.ready'),
    logRecord(at('22', '11:00'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '11:00'), 'plugin.stopped'),
    logRecord(at('22', '11:40'), 'plugin.stopped', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
  ];
  const log = summarizeBridgeLog(records, week, at('22', '12:00'));
  assert.deepEqual(log.runs, [
    { from: at('22', '10:00'), to: at('22', '11:00'), version: '0.3.0-rc.5', stillRunning: false },
    { from: at('22', '11:00'), to: at('22', '11:40'), version: '0.4.0', stillRunning: false },
  ]);
  // 两批首尾相接，并集 10:00–11:40 共 100 分钟，窗口 120 分钟内停机 20 分钟。
  assert.equal(log.notRunningMinutes, 20);
});

test('桥接日志：跨周仍未停止的批次在历史周截止到周末且不再显示为运行中', () => {
  const lastWeek = weekRangeContaining('2026-12-14');
  const nowIso = at('21', '01:00');
  const records = [
    logRecord(at('20', '23:20'), 'mcp.call.completed', { tool_name: 'plan_get', duration_ms: 5 }),
    logRecord(at('20', '23:30'), 'plugin.ready'),
    logRecord(at('21', '00:10'), 'mcp.call.completed', { tool_name: 'plan_get', duration_ms: 5 }),
  ];
  const historical = summarizeBridgeLog(records, lastWeek, nowIso);
  assert.deepEqual(historical.runs, [
    { from: at('20', '23:30'), to: at('21', '00:00'), version: '0.3.0-rc.5', stillRunning: false },
  ]);
  assert.equal(historical.logFrom, at('20', '23:20'));
  assert.equal(historical.observedFrom, at('20', '23:20'));
  // 历史周从周日 23:20 算到周一 00:00 共 40 分钟，运行 30 分钟，停机 10 分钟。
  assert.equal(historical.notRunningMinutes, 10);

  // nowIso 正好等于这一周的结束时刻时，该周也已经结束，不应再显示为运行中。
  const atWeekEnd = summarizeBridgeLog(records, lastWeek, lastWeek.to);
  assert.deepEqual(atWeekEnd.runs, [
    { from: at('20', '23:30'), to: at('21', '00:00'), version: '0.3.0-rc.5', stillRunning: false },
  ]);
  assert.equal(atWeekEnd.notRunningMinutes, 10);

  const current = summarizeBridgeLog(records, week, nowIso);
  assert.deepEqual(current.runs, [
    { from: at('21', '00:00'), to: at('21', '01:00'), version: '0.3.0-rc.5', stillRunning: true },
  ]);
  assert.equal(current.logFrom, at('20', '23:20'));
  assert.equal(current.observedFrom, at('21', '00:00'));
  // 当前周从周一 00:00 算到 01:00 共 60 分钟，全部在运行。
  assert.equal(current.notRunningMinutes, 0);
});

test('桥接日志：按最后就绪的批次判断仍在运行，输出保持首次记录顺序', () => {
  const records = [
    logRecord(at('22', '10:00'), 'plugin.starting', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '10:01'), 'plugin.starting', { boot_id: 'boot-a' }),
    logRecord(at('22', '10:05'), 'plugin.ready', { boot_id: 'boot-a' }),
    logRecord(at('22', '10:40'), 'plugin.ready', { boot_id: 'boot-b', plugin_version: '0.4.0' }),
    logRecord(at('22', '11:00'), 'plugin.stopped', { boot_id: 'boot-a' }),
  ];
  const log = summarizeBridgeLog(records, week, at('22', '12:00'));
  assert.deepEqual(log.runs, [
    { from: at('22', '10:40'), to: at('22', '12:00'), version: '0.4.0', stillRunning: true },
    { from: at('22', '10:05'), to: at('22', '11:00'), version: '0.3.0-rc.5', stillRunning: false },
  ]);
  // 最后就绪的是 b（10:40），它运行到 12:00；两批并集为 10:05–12:00，窗口 10:00–12:00 停机 5 分钟。
  assert.equal(log.notRunningMinutes, 5);
});
