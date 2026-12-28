import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { stop } from './dsh-environment.mjs';

// 调用真实 Codex 的 app-server，使用客户端本身的线程、MCP 连接和请求头命令。
export async function checkCodex({ executable, env, cwd, entry, port, planId }) {
  const server = ['[mcp_servers.harness_desktop]', 'url = ' + JSON.stringify(entry.url)];
  if (entry.headersHelper) server.push('http_headers_helper = ' + JSON.stringify(entry.headersHelper));
  else server.push('[mcp_servers.harness_desktop.http_headers]', 'Authorization = ' + JSON.stringify(entry.headers.Authorization));
  await writeFile(join(env.CODEX_HOME, 'config.toml'), server.join('\n') + '\n', { mode: 0o600 });
  const child = spawn(executable, ['app-server'], { env, cwd, timeout: 120000, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let sequence = 0;
  async function request(method, params) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const line = await replies.next();
      assert(!line.done, 'Codex 在响应前退出 ' + method);
      const message = JSON.parse(line.value);
      if (message.id !== id) continue;
      assert(!message.error, 'Codex 请求失败 ' + method + ' ' + message.error?.code);
      return message.result;
    }
  }
  try {
    await once(child, 'spawn');
    await request('initialize', { clientInfo: { name: 'bridge_desktop_test', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    const server = 'harness_desktop';
    const threads = new Set();
    for (let i = 0; i < 2; i++) {
      const { thread } = await request('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'on-request' });
      const threadId = thread.id;
      assert(threadId);
      threads.add(threadId);
      const inventory = await request('mcpServerStatus/list', { threadId, serverName: server });
      const tools = inventory.data.find(row => row.name === server)?.tools;
      for (const tool of ['harness_status', 'plan_list']) {
        assert(tools?.[tool], 'Codex 未发现 ' + tool);
        const reply = await request('mcpServer/tool/call', { threadId, server, tool, arguments: {} });
        assert(!reply.isError, 'Codex 调用失败 ' + tool);
        const observed = JSON.parse(reply.content.find(row => row.type === 'text').text);
        if (tool === 'harness_status') assert(observed.running && observed.compatible && observed.access.port === port);
        else assert(observed.finished.some(plan => plan.id === planId && plan.completion === 'completed'), 'Codex 未找到已终审任务');
      }
    }
    assert.equal(threads.size, 2);
    return { chats: threads.size, status: true, sharedPlan: true };
  } finally {
    lines.close();
    child.stdin.end();
    await stop(child, closed);
  }
}
