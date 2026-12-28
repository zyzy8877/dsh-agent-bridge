import { request } from 'node:http';
import { realpathSync } from 'node:fs';
import { clientHome } from './host-location.mjs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readBridgeConfig, readLocalToken, relaunchInHostRuntime } from './host-runtime.mjs';

async function authorization(readToken) {
  const token = await readToken();
  if (typeof token !== 'string' || !/^[!-~]{32,}$/.test(token)) throw new Error('本机桥接凭据不可用');
  return { Authorization: 'Bearer ' + token };
}

// 本插件的 HTTP 服务对每个请求独立返回 JSON。只向回环地址发 POST，
// 不跟随重定向，不接受消息传来的 URL 或请求头，不重试结果未知的写操作。
function post(port, headers, body) {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false,
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      signal: AbortSignal.timeout(45000),
    }, response => {
      response.once('error', reject);
      if (response.statusCode === 202 || response.statusCode === 204) {
        response.resume();
        resolve(null);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('桥接请求未成功'));
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks))); }
        catch (fault) { reject(fault); }
      });
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function forward(line, port, readToken) {
  let message;
  try { message = JSON.parse(line); }
  catch { return rpcError(null, -32700, '无效 JSON'); }
  const id = message?.id;
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (id !== undefined && typeof id !== 'number' && typeof id !== 'string') || Buffer.byteLength(line) > 1024 * 1024) {
    return rpcError(null, -32600, '无效 MCP 请求');
  }
  try {
    const reply = await post(port, await authorization(readToken), line);
    if (id === undefined) return null;
    if (reply?.jsonrpc !== '2.0' || reply.id !== id) throw new Error('MCP 回执不匹配');
    return reply;
  } catch {
    // 凭据解析错误可能包含文件原文。只返回固定提示，不把原始异常写入客户端日志。
    if (id === undefined) return null;
    return rpcError(id, -32000, '无法确认 DSH 请求结果，请检查本机连接和鉴权，核对任务状态后再重试');
  }
}

export async function serveClient({ mode, port, serverUrl, input, output, readToken }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('无效的桥接端口');
  if (serverUrl && serverUrl !== 'http://127.0.0.1:' + port + '/mcp') throw new Error('客户端地址与本机桥接不符');
  if (mode === 'headers') {
    if (output.isTTY) throw new Error('请求头只提供给本机客户端');
    output.write(JSON.stringify(await authorization(readToken)) + '\n');
    return;
  }
  if (mode !== 'stdio') throw new Error('仅支持 headers 和 stdio');
  // plan_wait 可能长时间等待，同一连接的状态查询和取消请求应能及时到达。
  const active = new Set();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    if (active.size >= 16) await Promise.race(active);
    const pending = forward(line, port, readToken).then(reply => {
      if (reply) output.write(JSON.stringify(reply) + '\n');
    }).finally(() => active.delete(pending));
    active.add(pending);
  }
  await Promise.all(active);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    relaunchInHostRuntime();
    const home = clientHome(process.platform, fileURLToPath(import.meta.url), process.env.DSH_HOME);
    const { port } = await readBridgeConfig(home);
    await serveClient({
      mode: process.argv[2], port, readToken: () => readLocalToken(home), input: process.stdin, output: process.stdout,
      serverUrl: process.env.CLAUDE_CODE_MCP_SERVER_URL,
    });
  } catch {
    console.error('DSH 本机接入失败，请核对桌面应用、项目配置、端口与本机凭据。请勿在终端打印鉴权头。');
    process.exitCode = 1;
  }
}
