import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRollout, classifyRequests, bridgeTimeline, summarize, requestCredits,
  dispatchTurnStart, segmentTotals, relatedThreadUsage } from '../scripts/collab-usage.mjs';

const plan = '11111111-1111-4111-8111-111111111111';
const at = second => '2026-12-06T12:' + String(Math.floor(second / 60)).padStart(2, '0') + ':' + String(second % 60).padStart(2, '0') + '.000Z';
const line = (second, type, payload) => JSON.stringify({ timestamp: at(second), type, payload });
const usage = (second, input, cached, output) => line(second, 'token_usage_record', { model: 'gpt-6.2-astra', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
const call = (second, callId, name, args) => name === 'exec'
  ? line(second, 'response_item', { type: 'custom_tool_call', call_id: callId, name: 'exec', input: 'ignored' })
  : line(second, 'response_item', { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) });
const output = (second, callId, text) => line(second, 'response_item', { type: 'custom_tool_call_output', call_id: callId, output: text });
const harness = (second, tool, state) => line(second, 'event_msg', { type: 'item_completed', item: { type: 'McpToolCall', server: 'harness_desktop', tool,
  arguments: { planId: plan }, result: { content: [{ type: 'text', text: JSON.stringify({ stages: [{ executionState: state, reviewState: 'pending' }] }) }] } } });

// 一个五分钟等待周期：长等待空返回 → 例行探查 → 再次长等待以事件结束 → 待审取证 → 审核写操作 → 本地核验。
const rollout = [
  call(0, 'w1', 'wait', { cell_id: 'c1', yield_time_ms: 300000 }), usage(0, 100000, 99000, 50),
  harness(30, 'plan_wait', 'running'), output(300, 'w1', 'Script running with cell ID c1\nWall time 301.0 seconds\nOutput:\n'),
  call(301, 'e1', 'exec'), usage(301, 101000, 100000, 60),
  harness(302, 'plan_get', 'running'), harness(302, 'stage_events', null), output(303, 'e1', '[12,"wait"]'),
  call(304, 'w2', 'wait', { cell_id: 'c1', yield_time_ms: 300000 }), usage(304, 102000, 101000, 40),
  harness(400, 'plan_wait', 'awaiting_review'), output(401, 'w2', 'Script completed\nWall time 97 seconds'),
  call(402, 'e2', 'exec'), usage(402, 103000, 102000, 80),
  harness(403, 'plan_get', 'awaiting_review'), output(404, 'e2', 'reply'),
  call(405, 'e3', 'exec'), usage(405, 104000, 103000, 90),
  line(406, 'event_msg', { type: 'item_completed', item: { type: 'McpToolCall', server: 'harness_desktop', tool: 'stage_review', arguments: { planId: plan }, result: { content: [] } } }),
  output(407, 'e3', 'ok'),
  call(408, 'e4', 'exec'), usage(408, 105000, 104000, 100), output(409, 'e4', 'tests passed'),
  '{"not":"a rollout line"}',
];
const bridgeLog = [
  { timestamp: at(0), event: 'stage.transition', plan_id: plan, stage_id: 's1', previous_state: 'submitting', execution_state: 'running' },
  { timestamp: at(100), event: 'stage.transition', plan_id: plan, stage_id: 's1', previous_state: 'running', execution_state: 'needs_attention' },
  { timestamp: at(102), event: 'stage.transition', plan_id: plan, stage_id: 's1', previous_state: 'needs_attention', execution_state: 'running' },
  { timestamp: at(400), event: 'stage.transition', plan_id: plan, stage_id: 's1', previous_state: 'running', execution_state: 'awaiting_review' },
  { timestamp: at(406), event: 'stage.transition', plan_id: plan, stage_id: 's1', previous_state: 'awaiting_review', execution_state: 'passed' },
];

test('度量脚本：按请求发出的动作和期间的 Bridge 调用分类', async () => {
  const rows = await readRollout(rollout, at(0));
  const kinds = classifyRequests(rows, plan, at(0), at(600)).map(request => request.kind);
  assert.deepEqual(kinds, ['idleReturn', 'idleProbe', 'waitEnded', 'reviewRead', 'write', 'work']);
});

test('度量脚本：剔除读取抖动后划分时段，并统计空转占比与审核结论', async () => {
  const rows = await readRollout(rollout, at(0));
  const timeline = bridgeTimeline(bridgeLog, at(0), at(600));
  assert.equal(timeline.attentionFlaps, 1);
  assert.equal(timeline.reviewConclusions, 1);
  assert.ok(Math.abs(timeline.minutes.dsh - 400 / 60) < 1e-9, '抖动的两秒仍算 DSH 执行');
  const summary = summarize(classifyRequests(rows, plan, at(0), at(600)), timeline);
  assert.equal(summary.requests, 6);
  assert.equal(summary.idle.idleReturns, 1);
  assert.equal(summary.idle.probesAfterIdleReturn, 1);
  assert.equal(summary.cacheAfterLongGaps.requests, 1);
  const expected = requestCredits({ input_tokens: 100000, cached_input_tokens: 99000, output_tokens: 50 }, { input: 200, cached: 10, output: 1000 });
  assert.equal(expected, (1000 * 200 + 99000 * 10 + 50 * 1000) / 1e6);
});

test('度量脚本：没有内置费率的模型或空窗口时报错，不猜', async () => {
  const rows = await readRollout([usage(0, 10, 0, 1).replace('gpt-6.2-astra', 'unknown-model')], at(0));
  const classified = classifyRequests(rows, plan, at(0), at(60));
  assert.throws(() => summarize(classified, bridgeTimeline([], at(0), at(60))), /--rates/);
  assert.ok(summarize(classified, bridgeTimeline([], at(0), at(60)), { input: 1, cached: 1, output: 1 }).credits >= 0);
  assert.throws(() => summarize([], bridgeTimeline([], at(0), at(60))), /没有模型用量记录/);
});

test('度量脚本：窗口从派发所在轮次开头算起，准备与登记之后两段相加等于总数', async () => {
  const turn = second => line(second, 'event_msg', { type: 'task_started' });
  const rows = await readRollout([turn(0), usage(1, 1000, 0, 10), turn(10), usage(11, 2000, 1000, 20), usage(30, 3000, 2000, 30), ...rollout.slice(0, 2)], at(0));
  assert.equal(dispatchTurnStart(rows, at(20)), at(10), '取计划日志之前最近的一次轮次开始');
  assert.equal(dispatchTurnStart(rows.filter(row => row.kind !== 'turnStart'), at(20)), null, '找不到时交给调用方退回日志起点');
  const classified = classifyRequests(rows, plan, at(10), at(40));
  const { preparation, sincePlanLog } = segmentTotals(classified, at(20));
  assert.deepEqual([preparation.requests, sincePlanLog.requests], [1, 1]);
  const all = summarize(classified, bridgeTimeline([], at(10), at(40)));
  assert.equal(all.requests, preparation.requests + sincePlanLog.requests);
  assert.ok(Math.abs(all.credits - preparation.credits - sincePlanLog.credits) < 0.02, '两段不重复、不遗漏');
});

test('度量脚本：同一聊天派生的线程按来源单列，没有费率的模型只报 token', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const day = join(root, '2026', '12', '06');
  await mkdir(day, { recursive: true });
  const meta = (id, source) => JSON.stringify({ timestamp: at(0), type: 'session_meta', payload: { id, session_id: id === 'other' ? 'other' : 'main', thread_source: source } });
  const write = (name, lines) => writeFile(join(day, name), lines.join('\n') + '\n');
  await write('rollout-main.jsonl', [meta('main', 'user'), usage(5, 100, 0, 1)]);
  await write('rollout-guardian.jsonl', [meta('guardian', 'guardian_review'),
    usage(5, 1000, 900, 10).replace('gpt-6.2-astra', 'codex-auto-review'), usage(6, 2000, 1900, 20).replace('gpt-6.2-astra', 'codex-auto-review'),
    usage(900, 9999, 0, 9).replace('gpt-6.2-astra', 'codex-auto-review')]);
  await write('rollout-subagent.jsonl', [meta('subagent', 'subagent'), usage(7, 1000, 0, 100)]);
  await write('rollout-other.jsonl', [meta('other', 'user'), usage(5, 777, 0, 7)]);
  await writeFile(join(day, 'notes.txt'), 'not a rollout');
  const related = await relatedThreadUsage({ sessionsRoot: root, mainMeta: { id: 'main', session_id: 'main' }, from: at(0), to: at(600) });
  assert.deepEqual(Object.keys(related).sort(), ['guardian_review', 'subagent'], '主聊天和其他聊天不计入');
  assert.deepEqual(related.guardian_review, { threads: 1, requests: 2, freshInputTokens: 200, cachedInputTokens: 2800, outputTokens: 30, credits: null, models: ['codex-auto-review'] },
    '窗口外的请求不计入；没有费率不估价');
  assert.equal(related.subagent.credits, Number(requestCredits({ input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 }, { input: 200, cached: 10, output: 1000 }).toFixed(2)));
});
