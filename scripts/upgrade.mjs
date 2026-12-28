// 一条命令把当前代码装进 Harness：确认空闲 → 构建打包 → 让 Harness 正常退出 → 运行安装器 → 重新打开 → 核验。
// 在仓库根目录用普通 node 运行：
//   node scripts/upgrade.mjs
// 不能整体运行在宿主运行时里：安装器把任何以应用可执行文件启动的进程都视为“Harness 仍在运行”。
// 需要读应用包内模块的部分（配置、令牌、运行状态）以 probe 参数在宿主运行时里另起进程完成。
import { spawnSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readBridgeConfig, readLocalToken } from './host-runtime.mjs';
import { appBundle, appExecutable, hostRuntimeEnv } from './host-location.mjs';
import { assertHarnessStopped, installRestoredExitCode } from './profile-backup.mjs';
import { executingStates } from '../src/stage-states.mjs';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// 清单里仍在执行的阶段。0.2.2-rc.5 及更早的桥接返回全部计划的数组，之后返回带 unfinished 的对象。
// 升级脚本总比运行中的桥接新，两种都要认：否则从旧版升上来的那一次会被当成桥接无响应而拒绝退出。
export function executingStagesIn(planListReply) {
  const plans = Array.isArray(planListReply) ? planListReply : planListReply.unfinished;
  return plans.flatMap(plan => plan.stages.filter(stage => executingStates.includes(stage.executionState))
    .map(stage => ({ title: plan.title, executionState: stage.executionState })));
}

// 在宿主运行时里执行：读配置，并向运行中的桥接询问活动情况。只读，输出一行 JSON，不含令牌。
async function probe() {
  const config = await readBridgeConfig();
  const report = { port: config.port, allowedRoots: config.allowedRoots, bridge: 'unreachable' };
  const token = await readLocalToken().catch(() => undefined);
  const call = async name => {
    const response = await fetch('http://127.0.0.1:' + config.port + '/mcp', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
    });
    const result = (await response.json()).result;
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  if (token) {
    try {
      let status = await call('harness_status');
      // 子任务检查可能只持续一个事件循环。构建前和退出前都给宿主一次复核机会。
      if (status.activity?.boundSessions?.some(session => session.state === 'busy')) {
        await sleep(500);
        status = await call('harness_status');
      }
      const executing = executingStagesIn(await call('plan_list'));
      Object.assign(report, { bridge: 'reachable', version: status.pluginVersion, buildFingerprint: status.buildFingerprint,
        compatible: status.compatible, startupFailure: status.startupFailure ?? null, activity: status.activity, executing });
    } catch { /* 连不上或返回异常都按无响应处理：无法确认空闲。 */ }
  }
  console.log(JSON.stringify(report));
}

// Harness 正在运行时，哪些情况不允许退出它。返回原因列表，空表示可以退出。
export function upgradeBlockers(report) {
  if (report.bridge !== 'reachable') return ['桥接无响应，无法确认 Harness 是否空闲'];
  const blockers = [];
  if (!report.activity?.verified) blockers.push('宿主的会话与作业活动无法核实');
  if (report.activity?.runningSessions?.length) blockers.push(report.activity.runningSessions.length + ' 个会话正在运行');
  if (report.activity?.activeJobs?.length) blockers.push(report.activity.activeJobs.length + ' 个后台作业正在运行');
  for (const session of report.activity?.boundSessions ?? []) {
    if (session.state === 'busy') blockers.push('绑定会话仍忙碌（' + (session.busyReasons?.join('、') || 'busy') + '）');
    // 绑定的会话已被删除时没有工作可打断；其余看不清的状态（观察失败、有看不到的子任务）不能当作空闲。
    if (session.state === 'unknown' && session.busyReasons?.join() !== 'session-missing') {
      blockers.push('绑定会话的状态无法确认（' + (session.busyReasons?.join('、') || 'unknown') + '）');
    }
  }
  for (const stage of report.executing ?? []) blockers.push('计划「' + stage.title + '」有阶段正在执行（' + stage.executionState + '）');
  return blockers;
}

function runProbe() {
  const outcome = spawnSync(appExecutable, [scriptPath, 'probe'], { env: hostRuntimeEnv, encoding: 'utf8' });
  if (outcome.status !== 0) throw new Error('读取桥接配置或状态失败：' + (outcome.stderr || outcome.error?.message || '').trim().split('\n').at(-1));
  return JSON.parse(outcome.stdout.trim().split('\n').at(-1));
}

const harnessRunning = () => assertHarnessStopped().then(() => false, () => true);

function step(label, file, args, options = {}) {
  console.log('\n▶ ' + label);
  const outcome = spawnSync(file, args, { cwd: repositoryRoot, stdio: 'inherit', ...options });
  return outcome.status === 0;
}

async function main() {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const archive = manifest.name + '-' + manifest.version + '.tgz';
  const wasRunning = await harnessRunning();
  const before = runProbe();
  if (!before.allowedRoots.length) throw new Error('桥接配置里没有 allowedRoots；首次安装请按 README 手工执行');
  if (wasRunning) {
    const blockers = upgradeBlockers(before);
    if (blockers.length) {
      console.error('Harness 正在使用中，不退出它：\n' + blockers.map(reason => '  - ' + reason).join('\n') + '\n等空闲后重试；或自行退出 Harness 后再运行本命令。');
      process.exitCode = 1; return;
    }
    console.log('已确认空闲：没有运行中的会话、后台作业或执行中的阶段。当前运行 ' + before.version + '。');
  } else console.log('Harness 没有在运行，直接安装。');

  // 构建与打包放在退出之前：失败时 Harness 不受影响。
  if (!step('构建', 'pnpm', ['run', 'build']) || !step('打包 ' + archive, 'pnpm', ['pack'])) {
    console.error('\n构建或打包失败，Harness 未受影响。'); process.exitCode = 1; return;
  }
  const expected = JSON.parse(await readFile(new URL('../dist/build-info.json', import.meta.url), 'utf8'));

  if (wasRunning) {
    const blockers = upgradeBlockers(runProbe());
    if (blockers.length) throw new Error('退出前发现新活动：' + blockers.join('、'));
    console.log('\n▶ 让 Harness 正常退出');
    const quit = spawnSync('/usr/bin/osascript', ['-e', 'quit app "DeepSeek Harness"'], { encoding: 'utf8' });
    if (quit.status !== 0) {
      console.error('无法让 Harness 退出（' + (quit.stderr || '').trim() + '）。若系统询问是否允许控制 Harness，请允许后重试；或手动退出后再运行本命令。');
      process.exitCode = 1; return;
    }
    // 实际使用中 Harness 常常收到退出请求后不退出；提示手动退出，脚本等到它退出后继续安装，不必重跑。
    console.log('如果 Harness 没有自动退出，请手动退出（留意确认框），脚本会继续。最多等 5 分钟。');
    let stopped = false;
    for (let attempt = 0; attempt < 300 && !stopped; attempt++) { await sleep(1000); stopped = !await harnessRunning(); }
    // 不强杀：Harness 可能在等用户确认，或仍在收尾。
    if (!stopped) { console.error('等了 5 分钟 Harness 仍未退出，已停止，没有安装。请查看 Harness 是否有待确认的提示。'); process.exitCode = 1; return; }
  }

  const install = spawnSync(appExecutable, ['scripts/install.mjs', archive, ...before.allowedRoots],
    { cwd: repositoryRoot, env: hostRuntimeEnv, stdio: 'inherit' });
  const installed = install.status === 0;
  if (!installed) process.exitCode = 1;
  if (!installed && install.status !== installRestoredExitCode) {
    console.error('安装失败。恢复状态未确认，保持 Harness 停止以便核查。');
    return;
  }
  if (!wasRunning) return;
  if (spawnSync('/usr/bin/open', ['-a', appBundle]).status !== 0) {
    console.error('无法打开 Harness，请手动打开。'); process.exitCode = 1; return;
  }
  if (!installed) return;

  console.log('等待桥接就绪…');
  let after;
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(2000);
    after = runProbe();
    if (after.bridge === 'reachable' && (after.compatible || after.startupFailure)) break;
  }
  if (after?.bridge !== 'reachable' || !after.compatible || after.buildFingerprint !== expected.sourceFingerprint) {
    console.error('Harness 已打开，但桥接没有以新构建就绪' + (after?.startupFailure ? '：' + after.startupFailure.message : '') + '。运行 node scripts/doctor.mjs 查看原因。');
    process.exitCode = 1; return;
  }
  const verified = step('安装核验', appExecutable, ['scripts/verify-install.mjs'], { env: hostRuntimeEnv, stdio: ['ignore', 'ignore', 'inherit'] });
  const healthy = step('诊断', process.execPath, ['scripts/doctor.mjs']);
  if (!verified || !healthy) { process.exitCode = 1; return; }
  console.log('\n升级完成：运行中 ' + after.version + '，构建指纹 ' + expected.sourceFingerprint.slice(0, 12) + '。');
}

if (process.argv[1] && await realpath(process.argv[1]) === scriptPath) {
  if (process.argv[2] === 'probe') await probe();
  else await main().catch(fault => { console.error(fault.message); process.exitCode = 1; });
}
