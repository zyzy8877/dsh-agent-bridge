import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readBridgeConfig, readLocalToken } from './host-runtime.mjs';
import { installedPluginDirectory } from './host-location.mjs';

// 端口按桥接配置读取，配置改过端口时核验仍指向实际监听的地址。
const { port } = await readBridgeConfig();
const expected = JSON.parse(await readFile(new URL('../dist/build-info.json', import.meta.url), 'utf8'));
const localToken = await readLocalToken();
if (!localToken) throw new Error('桥接凭据尚未生成，请启动 Harness');
const headers = { authorization: 'Bearer ' + localToken, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
async function rpc(method, params, id) {
  const response = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers, signal: AbortSignal.timeout(10000), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const reply = await response.json();
  if (!response.ok || reply.error) throw new Error('鉴权 MCP 核验失败；未修改 Codex 配置');
  return reply.result;
}
const health = await (await fetch('http://127.0.0.1:' + port + '/health', { headers: { authorization: headers.authorization }, signal: AbortSignal.timeout(5000) })).json();
if (health.service !== 'dsh-codex-bridge' || health.version !== expected.version || health.buildFingerprint !== expected.sourceFingerprint) {
  throw new Error('运行版本或构建指纹不一致；在无活跃会话/作业时重启 Harness 后重试核验');
}
const handshake = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-verifier', version: expected.version } }, 1);
headers['MCP-Protocol-Version'] = handshake.protocolVersion;
const listed = await rpc('tools/list', {}, 2);
for (const name of ['session_binding_get', 'session_create_and_bind', 'plan_submit', 'plan_replan', 'plan_review', 'stage_review', 'plan_wait']) {
  if (!listed.tools.some(tool => tool.name === name)) throw new Error('运行中的 MCP 缺少接口：' + name);
}
const statusReply = await rpc('tools/call', { name: 'harness_status', arguments: {} }, 3);
if (statusReply.isError) throw new Error('运行状态接口返回错误');
const status = JSON.parse(statusReply.content.find(block => block.type === 'text').text);
if (!status.compatible || !status.running || status.missingServices.length || status.queueFailure) throw new Error('桥接服务未就绪');
const installedBundle = join(installedPluginDirectory(), 'dist/index.js');
if (createHash('sha256').update(await readFile(installedBundle)).digest('hex') !== expected.bundleSha256) throw new Error('安装文件与已验证构建不一致');

const installedRegression = join(installedPluginDirectory(), 'dist/isolated-first-binding.mjs');
if (createHash('sha256').update(await readFile(installedRegression)).digest('hex') !== expected.regressionBundleSha256) throw new Error('安装的固定回归文件与已验证构建不一致');

const installedNativePolicy = join(installedPluginDirectory(), 'dist/native-policy.mjs');
if (createHash('sha256').update(await readFile(installedNativePolicy)).digest('hex') !== expected.nativePolicySha256) throw new Error('安装的原生权限回归文件指纹不匹配');

// 核验入口只读；首次配置或凭据变更必须作为另行授权的操作。
console.log(JSON.stringify({ verified: true, version: expected.version, buildFingerprint: expected.sourceFingerprint,
  tools: listed.tools.length, plans: status.planCount, activity: status.activity, configurationWrites: false }, null, 2));
