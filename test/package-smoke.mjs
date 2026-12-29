// 在临时消费项目中安装本地 Git 提交或原始 tgz。仅替代 DSH 提供的模块，
// 其余模块、SQLite、回环 HTTP 服务和鉴权均来自实际装入的插件。
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { npmPackage } from '../src/bridge-config.mjs';
import manifest from '../package.json' with { type: 'json' };
import { sourceFingerprint } from '../src/package-fingerprint.mjs';

async function provideHostModules(root) {
  const scope = join(root, 'node_modules', '@deepseek-ai');
  const schema = `
    const field = () => ({ min() { return this }, max() { return this }, required() { return this }, default(value) { return value } });
    export default { natural: field, string: field, array: field, object: fields => fields };
  `;
  for (const [name, source] of Object.entries({
    dsh: '',
    schemastery: schema,
    'dsh-credentials': 'export const credentialKey = (plugin, key) => plugin + "/" + key;',
    'dsh-home-paths': 'export const resolveDshHome = () => ' + JSON.stringify(root) + ';',
  })) {
    const dir = join(scope, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/' + name, version: manifest.peerDependencies['@deepseek-ai/' + name], main: 'index.mjs',
    }));
    await writeFile(join(dir, 'index.mjs'), source);
  }
}

async function boot({ plugin, expected, distribution, serveClient }) {
  let credential, port, shutdown;
  const ctx = {
    credentials: {
      async modifyRecord(key, change) { credential = change(credential); },
      async readRecord() { return credential; },
    },
    logger: {
      info(line) { port = Number(/listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1]); },
      warn: console.warn, error: console.error,
    },
    get() { return undefined; },
    on() { return () => {}; },
    effect(setup) { shutdown = setup(); },
    // 不接入真实会话服务，核对宿主尚未挂接时可用的只读接口。
    inject() {},
  };
  try {
    assert.equal(plugin.Config.listenHost, '127.0.0.1');
    assert.deepEqual(plugin.Config.allowedRoots, []);
    await plugin.apply(ctx, { ...plugin.Config, port: 0 });
    assert(port > 0);
    const base = 'http://127.0.0.1:' + port;
    const headers = { authorization: 'Bearer ' + credential.payload.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const request = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(5000), ...options });
    assert.equal((await request('/health')).status, 401);
    assert.equal((await request('/mcp', { method: 'POST' })).status, 401);
    const health = await (await request('/health', { headers })).json();
    assert.equal(health.version, manifest.version);
    assert.equal(health.buildFingerprint, expected);
    async function call(id, method, params) {
      const response = await request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      assert.equal(response.status, 200);
      const reply = await response.json();
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    const handshake = await call(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-smoke', version: '1' } });
    headers['MCP-Protocol-Version'] = handshake.protocolVersion;
    const list = await call(2, 'tools/list', {});
    assert(list.tools.some(tool => tool.name === 'plan_submit'));
    const plans = await call(3, 'tools/call', { name: 'plan_list', arguments: {} });
    assert(!plans.isError);
    const status = await call(4, 'tools/call', { name: 'harness_status', arguments: {} });
    assert(!status.isError);
    const bridge = JSON.parse(status.content.find(item => item.type === 'text').text);
    assert.equal(bridge.distribution, distribution);
    assert.equal(bridge.buildFingerprint, expected);
    assert.equal(bridge.compatible, false, '替身没有挂接会话服务，不得误报真实宿主已就绪');

    // 使用包内实际适配脚本和本次启动生成的临时凭据，不读取用户的 DSH 目录。
    const replies = [];
    const client = { port, readToken: () => credential.payload.token, output: { write: line => replies.push(JSON.parse(line)) } };
    await serveClient({ ...client, mode: 'headers', serverUrl: base + '/mcp' });
    assert(replies.pop().Authorization === headers.authorization);
    const requestLine = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'plan_list', arguments: {} } });
    await serveClient({ ...client, mode: 'stdio', input: Readable.from([requestLine + '\n']) });
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].result, plans);
  } finally {
    await shutdown?.();
  }
}

async function checkDistribution(distribution) {
  const root = await mkdtemp(join(tmpdir(), 'bridge 安装 '));
  try {
    let reference;
    if (distribution === 'source') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      reference = 'git+' + pathToFileURL(process.cwd()).href + '#' + commit;
    } else {
      const file = 'dsh-agent-bridge.tgz';
      await copyFile(join('dist', file), join(root, file));
      const checksum = createHash('sha256').update(await readFile(join(root, file))).digest('hex');
      assert.equal((await readFile('dist/SHA256SUMS', 'utf8')).trim(), checksum + '  ' + file);
      reference = 'file:./' + file;
    }
    const name = distribution === 'source' ? manifest.name : npmPackage;
    const consumer = { name: 'bridge-consumer', private: true, dependencies: { [name]: reference } };
    await writeFile(join(root, 'package.json'), JSON.stringify(consumer));
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\nautoInstallPeers: false\n');
    const install = distribution === 'release'
      ? 'pnpm install --prod --ignore-scripts --offline'
      : 'pnpm install --prod --ignore-scripts';
    execSync(install, { cwd: root, stdio: 'inherit', timeout: 120000 });
    const installed = await realpath(join(root, 'node_modules', name));
    const installedManifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    const entry = distribution === 'source' ? 'src/index.mjs' : 'dist/index.js';
    assert.equal(installedManifest.name, name);
    assert.equal(installedManifest.main, entry);
    assert.equal(installedManifest.exports['.'], './' + entry);
    assert.equal(installedManifest.version, manifest.version);
    assert.deepEqual(installedManifest.dsh, manifest.dsh);
    for (const language of ['zh', 'en']) {
      const locale = 'locale/' + language + '.json';
      const { meta } = JSON.parse(await readFile(join(installed, locale), 'utf8'));
      assert.equal(meta.title, 'DSH Agent Bridge');
      assert.equal(await readFile(join(installed, meta.detail), 'utf8'), await readFile(meta.detail, 'utf8'));
    }
    assert.deepEqual(installedManifest.peerDependencies, manifest.peerDependencies);
    assert.deepEqual(installedManifest.engines, manifest.engines);
    assert.equal(existsSync(join(installed, 'dist')), distribution === 'release');
    assert.equal(existsSync(join(installed, 'src/index.mjs')), distribution === 'source');
    const fromPlugin = createRequire(join(installed, 'package.json'));
    assert.throws(() => fromPlugin.resolve('esbuild'), { code: 'MODULE_NOT_FOUND' });
    if (distribution === 'release') {
      assert.throws(() => fromPlugin.resolve('zod'), { code: 'MODULE_NOT_FOUND' });
      assert.throws(() => fromPlugin.resolve('@modelcontextprotocol/sdk/types.js'), { code: 'MODULE_NOT_FOUND' });
    }
    const expected = sourceFingerprint('.');
    const { pluginBuild } = await import(pathToFileURL(join(installed, 'scripts/plugin-build.mjs')));
    const build = await pluginBuild(installed);
    assert.equal(build.distribution, distribution);
    assert.equal(build.sourceFingerprint, expected, '测试前先确认源码已提交，安装包由该版本生成');
    for (const file of ['mcp-client.cmd', 'mcp-client.sh', 'mcp-client.mjs']) {
      assert(existsSync(join(installed, 'scripts', file)), '缺少客户端入口 ' + file);
    }
    const { serveClient } = await import(pathToFileURL(join(installed, 'scripts/mcp-client.mjs')));
    assert.equal(typeof serveClient, 'function');
    await provideHostModules(root);
    const plugin = await import(pathToFileURL(join(installed, entry)));
    assert.equal(plugin.name, 'dsh-agent-bridge');
    const fixture = { plugin, expected, distribution, serveClient };
    await boot(fixture);
    await boot(fixture);
    console.log(JSON.stringify({ distribution, entry, sourceFingerprint: expected, simulatedHost: true, restarts: 1 }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const targets = process.argv.slice(2);
for (const distribution of targets.length ? targets : ['source', 'release']) {
  assert(['source', 'release'].includes(distribution), '只接受 source 或 release');
  await checkDistribution(distribution);
}
