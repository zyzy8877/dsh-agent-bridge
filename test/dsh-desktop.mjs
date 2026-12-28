// 真正的桌面安装、重启、任务与客户端验收。临时目录与日常 DSH 完全分开。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { appExecutable, installedPluginDirectory, profileDirectory, profilePatchPath } from '../scripts/host-location.mjs';
import { verifyInstalledBuild } from '../scripts/plugin-build.mjs';
import { localModel } from './local-model.mjs';
import { isolatedEnvironment, reservePort, stop } from './dsh-environment.mjs';
import { connectBridge, runTask, verifyRestart } from './dsh-mcp.mjs';
import { installFromDesktop } from './desktop-ui.mjs';
import { checkClients } from './desktop-clients.mjs';

const app = process.env.DSH_BRIDGE_EXECUTABLE ?? appExecutable;
assert(isAbsolute(app));
await access(app);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const root = await mkdtemp(join(await realpath(tmpdir()), 'bridge-desktop-'));
const home = join(root, 'dsh');
const profile = join(root, 'profile');
const plugin = installedPluginDirectory(home);
const project = join(root, '验证 含空格');
const port = await reservePort();
const model = await localModel();
const env = isolatedEnvironment(root, home, model);
const version = manifest.peerDependencies['@deepseek-ai/dsh'];
const summary = { platform: process.platform, architecture: process.arch, commit, version };

async function configure(allowedRoots) {
  await writeFile(profilePatchPath(home), JSON.stringify([
    { id: 'dsh-agent-bridge', config: { port, listenHost: '127.0.0.1', allowedRoots } },
    { id: 'llm-deepseek', config: { baseURL: model.url } },
  ]));
}

async function checkSource() {
  const lock = await readFile(join(profileDirectory(home), 'pnpm-lock.yaml'), 'utf8');
  assert(lock.includes('https://codeload.github.com/zyzy8877/dsh-agent-bridge/tar.gz/' + commit),
    '安装的远端提交与工作流不一致，检查 main 是否已更新');
  await assert.rejects(access(join(plugin, 'dist')), { code: 'ENOENT' });
  const installed = await verifyInstalledBuild('.', plugin);
  assert.equal(installed.distribution, 'source');
  return installed.sourceFingerprint;
}

async function readToken() {
  try { await access(join(home, '.credentials.yaml')); }
  catch (fault) { if (fault.code === 'ENOENT') return; throw fault; }
  // 只在内存中解析本次安装生成的凭据。Electron 的 stderr 不能和 headers 混用。
  const raw = execFileSync(app, [join(plugin, 'scripts/mcp-client.mjs'), 'headers'], {
    cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000,
  });
  const auth = JSON.parse(raw).Authorization;
  assert(auth?.startsWith('Bearer '));
  return auth.slice(7);
}

let saved;
async function desktop(phase) {
  console.log('DSH Desktop / ' + phase);
  const args = ['--user-data-dir=' + profile, '--lang=en-US'];
  if (phase === '安装') args.push('--remote-debugging-port=0');
  const child = spawn(app, args, { cwd: root, env, stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    if (phase === '安装') {
      summary.install = await installFromDesktop(profile, child);
      summary.fingerprint = await checkSource();
    }
    const call = await connectBridge({ port, readToken, child, version, distribution: 'source', fingerprint: summary.fingerprint });
    const state = await call('harness_status');
    assert.equal(state.access.listenHost, '127.0.0.1');
    assert.equal(state.access.port, port);
    if (phase === '安装') {
      assert.deepEqual(state.allowedRoots, []);
      await assert.rejects(call('session_create_and_bind', {
        codexThreadId: randomUUID(), requestId: randomUUID(), cwd: project, codexChatTitle: '拒绝未授权目录',
        projectName: 'bridge-ci', authorization: { kind: 'explicit-user-request', quote: '仅在临时测试目录检查访问控制' },
      }), /BINDING_WORKSPACE_DENIED/);
      summary.deniedBeforeGrant = true;
    } else if (phase === '授权后重启') {
      assert.deepEqual(state.allowedRoots, [project]);
      saved = await runTask(call, project, model);
      summary.completed = true;
    } else {
      await verifyRestart(call, saved, model);
      assert.equal(model.counts.matched, 1);
      assert.equal(model.counts.rejected, 0);
      summary.restored = true;
      if (process.argv[2] === 'clients') {
        summary.clients = await checkClients({ root, plugin, port, planId: saved.planId, env, readToken });
      }
    }
  } finally {
    await stop(child, closed);
  }
}

try {
  for (const folder of [profileDirectory(home), profile, project, env.APPDATA, env.LOCALAPPDATA]) {
    await mkdir(folder, { recursive: true });
  }
  await configure([]);
  await desktop('安装');
  await configure([project]);
  await desktop('授权后重启');
  await desktop('复核终审记录');
  await mkdir('reports', { recursive: true });
  await writeFile('reports/desktop-' + process.platform + '.json', JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary));
} finally {
  await model.close();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 450 });
}
