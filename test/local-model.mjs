import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';

// DSH 的 DeepSeek 适配器使用 Messages 流式协议。只替换模型上游，工作区、
// 会话、模型路由、SQLite、会话事件和 MCP 请求均由真实宿主和已安装插件处理。
export async function localModel() {
  const key = randomBytes(32).toString('hex');
  const marker = 'bridge-check-' + randomUUID();
  const answer = 'bridge-reply-' + randomUUID();
  const counts = { accepted: 0, matched: 0, rejected: 0 };
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url.endsWith('/v1/messages') || request.headers['x-api-key'] !== key) {
      counts.rejected++;
      response.writeHead(403).end();
      return;
    }
    try {
      let raw = '';
      request.setEncoding('utf8');
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 4 * 1024 * 1024) throw new Error('模拟请求超长');
      }
      const payload = JSON.parse(raw);
      if (!Array.isArray(payload.messages) || !payload.stream) throw new Error('意外的模型请求格式');
      // 宿主可能另行请求生成标题，不能凭任意一条成功的请求判定任务通过。
      const matched = payload.messages.some(row => row.role === 'user' && JSON.stringify(row.content).includes(marker));
      counts.accepted++;
      if (matched) counts.matched++;
      const event = (type, fields = {}) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
        model: payload.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: matched ? answer : 'CI workspace' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 16 } });
      event('message_stop');
      response.end();
    } catch {
      // 不把宿主请求正文或凭据写入日志。
      counts.rejected++;
      response.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port, key, marker, answer, counts,
    close: async () => {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}
