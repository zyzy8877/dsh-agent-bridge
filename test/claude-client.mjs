import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const tools = ['harness_status', 'plan_list'].map(name => 'mcp__harness_desktop__' + name);

// 模拟 Messages 只指定工具和顺序。MCP 连接、审批规则、参数与工具结果都来自真实 Claude Code。
function respond(res, model, action) {
  const block = action ? { type: 'tool_use', id: 'toolu_' + randomUUID(), name: action, input: {} } : { type: 'text', text: '' };
  const stop = action ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 8, output_tokens: 3 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
    model, content: [], stop_reason: null, stop_sequence: null, usage } });
  event('content_block_start', { index: 0, content_block: block });
  event('content_block_delta', { index: 0, delta: action ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: 'ok' } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage });
  event('message_stop', {});
  res.end();
}

async function runChat({ executable, env, cwd, port, planId }, config) {
  const marker = 'bridge-' + randomUUID();
  const key = 'sk-ant-test-' + randomUUID();
  let turns = 0;
  let fault;
  const model = createServer(async (req, res) => {
    try {
      assert(req.method === 'POST' && req.headers['x-api-key'] === key);
      if (req.url.includes('/count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
      assert(req.url.startsWith('/v1/messages'));
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        assert(body.length < 4 * 1024 * 1024);
      }
      const payload = JSON.parse(body);
      if (!JSON.stringify(payload.messages).includes(marker)) return respond(res, payload.model);
      assert(payload.stream && tools.every(name => payload.tools.some(t => t.name === name)));
      const blocks = payload.messages.flatMap(row => Array.isArray(row.content) ? row.content : []);
      const replies = blocks.filter(item => item.type === 'tool_result');
      assert.equal(replies.length, turns);
      if (turns > 0) {
        const last = replies.at(-1);
        assert(!last.is_error, 'Claude Code 工具返回错误');
        const text = Array.isArray(last.content) ? last.content.find(row => row.type === 'text').text : last.content;
        const observed = JSON.parse(text);
        if (turns === 1) assert(observed.running && observed.compatible && observed.access.port === port);
        else assert(observed.finished.some(plan => plan.id === planId && plan.completion === 'completed'));
      }
      respond(res, payload.model, tools[turns++]);
    } catch (error) {
      fault ??= error.code ?? error.name;
      res.writeHead(400).end();
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  try {
    const args = ['-p', marker, '--mcp-config', config, '--strict-mcp-config', '--output-format', 'stream-json',
      '--verbose', '--allowedTools', ...tools, '--tools', '', '--max-turns', '5', '--model', 'claude-sonnet-4-6'];
    const child = spawn(executable, args, { cwd, timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'], env: {
      ...env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + model.address().port, ANTHROPIC_API_KEY: key,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
    } });
    const closed = once(child, 'close');
    let session;
    let success;
    for await (const line of createInterface({ input: child.stdout })) {
      const row = JSON.parse(line);
      if (row.type === 'system' && row.subtype === 'init' &&
          row.mcp_servers.some(item => item.name === 'harness_desktop' && item.status === 'connected')) session = row.session_id;
      if (row.type === 'result') success = row.subtype === 'success' && !row.is_error && row.session_id === session;
    }
    const [code] = await closed;
    assert(!fault && code === 0 && success && session && turns === 3,
      'Claude Code 验收失败 exit=' + code + ' messages=' + turns + ' connected=' + !!session + ' fault=' + fault);
    return session;
  } finally {
    model.closeAllConnections();
    model.close();
  }
}

export async function checkClaude(options) {
  const config = join(options.env.HOME, 'mcp.json');
  await writeFile(config, JSON.stringify({ mcpServers: { harness_desktop: options.entry } }), { mode: 0o600 });
  const first = await runChat(options, config);
  const second = await runChat(options, config);
  assert(first !== second, '两次新建聊天的 session_id 重复');
  return { chats: 2, status: true, sharedPlan: true };
}
