import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { clientHome, desktopLayout } from '../scripts/host-location.mjs';
import { resolveBridgeConfig } from '../scripts/host-runtime.mjs';
import { serveClient } from '../scripts/mcp-client.mjs';

test('客户端过滤环境变量时仅从 desktop 安装布局推导主目录，显式配置优先', () => {
  const installed = '/tmp/测试 路径/profiles/desktop/node_modules/dsh-codex-bridge/scripts/mcp-client.mjs';
  assert.equal(clientHome('darwin', installed), '/tmp/测试 路径');
  assert.equal(clientHome('win32', 'D:\\测试 目录\\profiles\\desktop\\node_modules\\dsh-codex-bridge\\scripts\\mcp-client.mjs'), 'D:\\测试 目录');
  assert.equal(clientHome('darwin', installed, '/tmp/other'), '/tmp/other');
  assert.throws(() => clientHome('win32', installed, 'relative'), /绝对路径/);
  for (const path of [installed.replace('/desktop/', '/web/'), installed.replace('dsh-codex-bridge', 'other'), '/tmp/scripts/mcp-client.mjs']) {
    assert.equal(clientHome('darwin', path), undefined);
  }
});

function client(options) {
  const lines = [];
  const output = { write(text) { lines.push(JSON.parse(text)); } };
  const input = Readable.from(options.requests?.map(item => JSON.stringify(item) + '\n') ?? []);
  return { lines, run: () => serveClient({ port: 21986, input, output, ...options }) };
}

async function listen(t, reply) {
  const server = createServer(reply);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('按应用本身推导资源目录，支持 Windows 盘符、空格和中文', () => {
  assert.equal(desktopLayout('darwin', '/应用/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness').resources,
    '/应用/DeepSeek Harness.app/Contents/Resources');
  assert.equal(desktopLayout('win32', 'D:/程序/DeepSeek Harness/DeepSeek Harness.exe').resources,
    'D:\\程序\\DeepSeek Harness\\resources');
  assert.throws(() => desktopLayout('win32', 'app.exe'), /绝对路径/);
  const plugin = { id: 'codex-bridge', config: {} };
  assert.throws(() => resolveBridgeConfig(process.cwd(), [plugin, { insert: [plugin] }], []), /重复/);
});

test('自动请求头只传给客户端，拒绝终端、外站、错误端口及换行符', async () => {
  const token = randomBytes(32).toString('hex');
  const options = { mode: 'headers', readToken: async () => token };
  const headers = client({ ...options, serverUrl: 'http://127.0.0.1:21986/mcp' });
  await headers.run();
  assert.equal(headers.lines.length, 1);
  assert(headers.lines[0].Authorization === 'Bearer ' + token);
  for (const changes of [
    { output: { isTTY: true } },
    { serverUrl: 'https://example.invalid/mcp' },
    { port: 80 }, { serverUrl: 'http://127.0.0.1:21987/mcp' },
    { readToken: async () => undefined }, { readToken: async () => token + '\r\nX: x' },
  ]) {
    const rejected = client({ ...options, ...changes });
    await assert.rejects(rejected.run);
    assert.equal(rejected.lines.length, 0);
  }
});

test('stdio 从本机读取轮换凭据，握手与通知使用固定端点，通知不产生回执', async t => {
  const tokens = Array.from({ length: 3 }, () => randomBytes(32).toString('hex'));
  const observed = [];
  const port = await listen(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const request = JSON.parse(body);
    observed.push({ method: request.method, route: req.url, tokenIndex: tokens.findIndex(token => req.headers.authorization === 'Bearer ' + token) });
    if (request.id === undefined) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }));
  });
  let reads = 0;
  const proxy = client({ mode: 'stdio', port, readToken: async () => tokens[reads++], requests: [
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ] });
  await proxy.run();
  assert.deepEqual(observed.map(entry => entry.tokenIndex).sort(), [0, 1, 2]);
  assert(observed.every(entry => entry.route === '/mcp'));
  assert.deepEqual(proxy.lines.map(line => line.id).sort(), [1, 2]);
  assert(proxy.lines.every(line => line.result));
});

test('拒绝重定向、错配回执和无效凭据，不泄漏令牌或重试操作', async t => {
  const secret = randomBytes(32).toString('hex');
  let calls = 0;
  const port = await listen(t, (req, res) => {
    calls++;
    if (calls === 1) res.writeHead(307, { location: '/other' }).end();
    else res.end(JSON.stringify({ jsonrpc: '2.0', id: 'wrong', result: secret }));
  });
  const requests = [{ jsonrpc: '2.0', id: 'first', method: 'tools/call' }];
  for (const readToken of [async () => secret, async () => secret, async () => { throw new Error(secret); }]) {
    const proxy = client({ mode: 'stdio', port, readToken, requests });
    await proxy.run();
    assert.equal(proxy.lines.length, 1);
    assert.equal(proxy.lines[0].error.code, -32000);
    assert(!JSON.stringify(proxy.lines).includes(secret));
  }
  assert.equal(calls, 2);
});
