// 通过官方 CLI 引导真实宿主。web profile 无需图形会话，桌面安装验收另行执行。
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import manifest from '../package.json' with { type: 'json' };
import { sourceFingerprint } from '../src/package-fingerprint.mjs';
import { pluginBuild } from '../scripts/plugin-build.mjs';
import { localModel } from './local-model.mjs';
import { nativeSuites as requiredSuites } from '../scripts/ci-evidence.mjs';
import { connectBridge, runTask, verifyRestart } from './dsh-mcp.mjs';

const version = manifest.peerDependencies['@deepseek-ai/dsh'];
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const fingerprint = sourceFingerprint('.');
const archive = join(process.cwd(), 'dist', 'dsh-codex-bridge.tgz');
const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
assert.equal((await readFile('dist/SHA256SUMS', 'utf8')).trim(), digest + '  dsh-codex-bridge.tgz');
const root = await mkdtemp(join(await realpath(tmpdir()), 'bridge-dsh-'));
const cleanup = directory => rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function prepareHost() {
  let runtime = process.env.DSH_TEST_RUNTIME;
  if (!runtime) {
    runtime = join(root, 'runtime');
    await mkdir(runtime);
    const pkg = { private: true, name: 'bridge-test-runtime', dependencies: { '@deepseek-ai/dsh': version } };
    await writeFile(join(runtime, 'package.json'), JSON.stringify(pkg));
    // 只在隔离环境安装已声明的宿主版本，不改变插件的依赖、锁文件和用户的全局安装。
    execSync('pnpm install --prod --ignore-scripts --no-frozen-lockfile --lockfile=false', { cwd: runtime, timeout: 300000, stdio: 'inherit' });
  }
  assert(isAbsolute(runtime), 'DSH_TEST_RUNTIME 需要包含 node_modules 的绝对目录');
  const path = await realpath(join(runtime, 'node_modules/@deepseek-ai/dsh/package.json'));
  const host = await readJson(path);
  assert.equal(host.name, '@deepseek-ai/dsh');
  assert.equal(host.version, version);
  const binary = join(dirname(path), host.bin.dsh);
  const credentials = createRequire(binary)('@deepseek-ai/dsh-credentials-local');
  return { binary, credentials };
}

async function reservePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  const closed = once(listener, 'close');
  listener.close();
  await closed;
  return port;
}

function isolatedEnvironment(directory, home, model) {
  // 不继承开发者的 API key、登录状态、Git 凭据、客户端配置或 NODE_OPTIONS。
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG', 'LC_ALL', 'ProgramFiles', 'ProgramFiles(x86)', 'SystemDrive']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env, HOME: directory, USERPROFILE: directory, APPDATA: join(directory, 'roaming'), LOCALAPPDATA: join(directory, 'local'),
    TMP: directory, TEMP: directory, TMPDIR: directory, DSH_HOME: home, CI: '1', DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_BASE_URL: model.url, DEEPSEEK_API_KEY: model.key,
  };
}

async function stop(child, closed) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  let forced = false;
  const timeout = setTimeout(() => { forced = true; child.kill('SIGKILL'); }, 8000);
  try { await closed; }
  finally { clearTimeout(timeout); }
  assert(!forced, '宿主未能按时关闭');
}

// 这五个入口最初从 macOS 的 Electron 目录查找宿主。仅为这些独立进程重定向模块位置。
// 真正的 DSH Web 进程不接收预加载器，插件由 dsh plugin 命令登记并由宿主自行加载。
async function nativeChecks({ binary }, installed, environment, directory) {
  const env = { ...environment, BRIDGE_NATIVE_ANCHOR: join(dirname(binary), '../package.json') };
  for (const suite of requiredSuites) {
    const entry = join(process.cwd(), 'test', suite + '.mjs');
    const args = ['--import', new URL('./cli-anchor.mjs', import.meta.url).href, entry];
    if (suite === 'host-preflight') args.push(join(installed, 'dist/index.js'));
    try {
      execFileSync(process.execPath, args, { env, cwd: directory, timeout: 60000, stdio: 'pipe' });
      console.log('原生检查通过 ' + suite);
    } catch (fault) {
      const code = String(fault.stderr).match(/\b(?:ERR_[A-Z_]+|ENOENT|EADDRINUSE|EACCES)\b/)?.[0];
      throw new Error('原生检查失败 ' + suite + ' ' + (code ?? fault.status ?? 'timeout'));
    }
  }
  return requiredSuites;
}

async function checkDistribution({ binary, credentials }, distribution) {
  const directory = join(root, distribution);
  const home = join(directory, 'dsh-home');
  const cwd = join(directory, '项目 有空格');
  const workspace = join(directory, 'launcher');
  await Promise.all([cwd, home, workspace].map(path => mkdir(path, { recursive: true })));
  const model = await localModel();
  const env = isolatedEnvironment(directory, home, model);
  const port = await reservePort();
  let phase = '预备';
  try {
    console.log('DSH ' + version + ' / ' + distribution + ' / ' + process.platform);
    phase = '初始化临时配置';
    // DSH 自己创建默认 profile、解析 Git 和 tgz，并把插件登记到组合包列表。
    const cli = args => execFileSync(process.execPath, [binary, ...args],
      { cwd: workspace, env, timeout: 180000, maxBuffer: 2 * 1024 * 1024, stdio: 'pipe' });
    cli(['web', '--help']);
    phase = '插件安装';
    const reference = distribution === 'source' ? 'git+' + pathToFileURL(process.cwd()).href + '#' + commit : archive;
    cli(['plugin', '--profile', 'web', 'add', '--ignore-scripts', '--save-exact', reference]);
    const profile = join(home, 'profiles/web');
    const registration = await readJson(join(profile, 'package.json'));
    assert(registration.dsh.profile.bundles.includes(manifest.name));
    const plugin = join(profile, 'node_modules', manifest.name);
    const installed = await pluginBuild(plugin);
    assert.equal(installed.version, manifest.version);
    assert.equal(installed.distribution, distribution);
    assert.equal(installed.sourceFingerprint, fingerprint);
    const patch = [
      { id: 'codex-bridge', config: { port, listenHost: '127.0.0.1', allowedRoots: [cwd] } },
      { id: 'llm-deepseek', config: { baseURL: model.url } },
    ];
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify(patch));
    let saved, previousRequests;
    // 允许安装时获取运行依赖。启动后的模型地址固定为回环，禁用外部 HTTP 代理回退。
    const runtimeEnv = { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
    for (const operation of ['启动', '重启']) {
      phase = operation;
      const child = spawn(process.execPath, [binary, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
        { env: runtimeEnv, cwd: workspace, stdio: 'ignore', windowsHide: true });
      const closed = once(child, 'close');
      try {
        await once(child, 'spawn');
        const call = await connectBridge({ home, port, credentials, child, version, distribution, fingerprint });
        if (!saved) {
          phase = '模型请求与终审';
          saved = await runTask(call, cwd, model);
          previousRequests = model.counts.matched;
        } else {
          phase = '重启恢复';
          await verifyRestart(call, saved, model);
          assert.equal(model.counts.matched, previousRequests, '重启后重复派发');
        }
      } finally {
        await stop(child, closed);
      }
    }
    assert.equal(model.counts.rejected, 0);
    assert.equal(model.counts.matched, 1, '重复提交或重启触发额外模型请求');
    phase = '宿主原生检查';
    const nativeSuites = distribution === 'release' ? await nativeChecks({ binary }, plugin, runtimeEnv, workspace) : undefined;
    return { distribution, modelRequests: model.counts.matched, completed: true, restored: true, nativeSuites };
  } catch (fault) {
    // 原始 CLI 异常可能携带凭据文件内容。只保留受控错误码及阶段，不输出环境和子进程正文。
    const detail = fault.stderr ? 'CLI exit ' + fault.status : String(fault.message).replaceAll(model.key, '[redacted]').slice(0, 180);
    throw new Error(distribution + ' ' + phase + '失败 ' + detail);
  } finally {
    await model.close();
  }
}

try {
  const host = await prepareHost();
  const cases = [];
  for (const distribution of ['source', 'release']) cases.push(await checkDistribution(host, distribution));
  const report = { platform: process.platform, architecture: process.arch, node: process.version, host: version, profile: 'web',
    model: 'loopback', commit, sourceFingerprint: fingerprint, archiveSha256: digest, cases };
  await mkdir('reports', { recursive: true });
  await writeFile('reports/dsh-' + process.platform + '.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await cleanup(root);
}
