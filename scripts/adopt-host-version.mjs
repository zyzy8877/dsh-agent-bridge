// 在当前安装的宿主上实测桥接：把 package.json 的依赖声明改成已安装宿主里各包的实际版本，并跑完全部验证；任一步失败即还原。
// peerDependencies 记录实测过的宿主版本；宿主是否加载插件由 engines.dsh 的范围决定，范围内的新宿主不必重新适配。
// 宿主换了版本时，范围的下限随之改成它，上限是下一个小版本。
// 插件版本号跟随实测的宿主版本：宿主换了版本就改成它；同一宿主下再发布时由人工追加 -1、-2（如 0.2.2-rc.5-1），本脚本不改。
// 只改本仓库的 package.json 与 dist；不安装、不提交、不改宿主配置。在仓库根目录运行：
//   node scripts/adopt-host-version.mjs
import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readBridgeConfig, readUpgradeNotes, relaunchInHostRuntime } from './host-runtime.mjs';
import { appExecutable, hostRequire, hostRuntimeEnv } from './host-location.mjs';

const run = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const nativeTests = ['native-compatibility', 'native-policy', 'native-model-route', 'native-workspace-recovery', 'host-preflight'];
const hostPackage = '@deepseek-ai/dsh';

// 按文本替换以保留原格式与键顺序；声明不唯一时拒绝，避免改错位置。
function replaceDeclaration(text, key, from, to) {
  const declaration = JSON.stringify(key) + ': ' + JSON.stringify(from);
  if (text.split(declaration).length !== 2) throw new Error('无法唯一定位声明：' + key);
  return text.replace(declaration, JSON.stringify(key) + ': ' + JSON.stringify(to));
}

// 宿主准入范围：从实测版本起，到下一个小版本之前。
// 上限必须带 -0：宿主准入把预发布版算进范围，写成 <0.4.0 会放行 0.4.0-alpha。
function admissionRangeFrom(testedVersion) {
  const [major, minor] = testedVersion.split('.').map(Number);
  return '>=' + testedVersion + ' <' + major + '.' + (minor + 1) + '.0-0';
}

// peerDependencies 每一项都钉成宿主里该包的实际版本；宿主版本变了时，插件版本号和 engines.dsh 的范围随之改写。
// installedVersions：包名 → 宿主实际版本；宿主里没有的包为 undefined。
export function pinHostVersions(manifestText, installedVersions) {
  const manifest = JSON.parse(manifestText);
  const peers = Object.entries(manifest.peerDependencies ?? {});
  if (!peers.length) throw new Error('package.json 中没有 peerDependencies');
  const declaredRange = manifest.engines?.dsh;
  if (typeof declaredRange !== 'string') throw new Error('package.json 中没有 engines.dsh');
  const missing = peers.filter(([name]) => !installedVersions[name]).map(([name]) => name);
  if (missing.length) throw new Error('宿主中找不到这些依赖包：' + missing.join(', '));
  let text = manifestText;
  const changes = [];
  for (const [name, declared] of peers) {
    const installed = installedVersions[name];
    if (!/^\d+\.\d+\.\d+(?:-[0-9a-z.]+)?$/i.test(installed)) throw new Error(name + ' 的宿主版本格式无法识别：' + installed);
    if (declared === installed) continue;
    text = replaceDeclaration(text, name, declared, installed);
    changes.push({ name, from: declared, to: installed });
  }
  // 只在宿主换版本时改：同一宿主下的 -1、-2 后缀是人工发布序号，重跑适配不能把它抹掉。
  const hostChange = changes.find(change => change.name === hostPackage);
  if (hostChange) {
    text = replaceDeclaration(text, 'version', manifest.version, hostChange.to);
    changes.push({ name: '插件版本号', from: manifest.version, to: hostChange.to });
    const range = admissionRangeFrom(hostChange.to);
    text = replaceDeclaration(text, 'dsh', declaredRange, range);
    changes.push({ name: '宿主准入范围', from: declaredRange, to: range });
  }
  return { text, changes };
}

// runStep 抛错即停止；登记过新版本时还原清单原文后再抛出。
export async function adoptHostVersion({ manifestPath, installedVersions, steps, runStep }) {
  const original = await readFile(manifestPath, 'utf8');
  const { text, changes } = pinHostVersions(original, installedVersions);
  if (changes.length) await writeFile(manifestPath, text);
  try {
    for (const step of steps) await runStep(step);
  } catch (fault) {
    if (changes.length) await writeFile(manifestPath, original);
    fault.restored = changes.length > 0;
    throw fault;
  }
  return { changes };
}

// 升级时安装器要求目录参数与现有配置完全一致，因此直接从配置读出，免去手工抄写。
async function printInstallCommands(manifestPath) {
  const { version } = JSON.parse(await readFile(manifestPath, 'utf8'));
  let roots;
  try { roots = (await readBridgeConfig()).allowedRoots; }
  catch (fault) { console.log('\n读取桥接配置失败（' + fault.message + '），请按 README“安装、升级与回退”手工填写目录参数。'); return; }
  const quote = value => '"' + value.replaceAll('"', '\\"') + '"';
  console.log('\n要安装到 Harness，运行：node scripts/upgrade.mjs');
  console.log('它会在确认空闲后让 Harness 退出、安装、重新打开并核验。也可以手工分步：');
  console.log('  1. pnpm pack');
  console.log('  2. 退出 Harness 后运行：');
  console.log('     ELECTRON_RUN_AS_NODE=1 ' + quote(appExecutable) + ' scripts/install.mjs dsh-codex-bridge-' + version + '.tgz ' + roots.map(quote).join(' '));
  console.log('  3. 重新打开 Harness 后运行：');
  console.log('     ELECTRON_RUN_AS_NODE=1 ' + quote(appExecutable) + ' scripts/verify-install.mjs');
}

async function main() {
  relaunchInHostRuntime();
  const host = hostRequire();
  const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const installedVersions = {};
  for (const name of Object.keys(JSON.parse(await readFile(manifestPath, 'utf8')).peerDependencies ?? {})) {
    try { installedVersions[name] = host(name + '/package.json').version; }
    catch (fault) { if (fault.code !== 'MODULE_NOT_FOUND') throw fault; }
  }
  const version = installedVersions[hostPackage];
  const unitTests = (await readdir(new URL('../test', import.meta.url))).filter(name => name.endsWith('.test.mjs')).sort().map(name => 'test/' + name);
  const steps = [
    { name: '构建', file: 'pnpm', args: ['run', 'build'] },
    ...nativeTests.map(name => ({ name: '原生测试 ' + name, file: appExecutable, args: ['test/' + name + '.mjs'], env: hostRuntimeEnv })),
    { name: '宿主运行时单元测试', file: appExecutable, args: ['--test', ...unitTests], env: hostRuntimeEnv },
    { name: '升级门禁', file: 'pnpm', args: ['run', 'test:upgrade'] },
  ];
  console.log('已安装宿主版本：' + version);
  const runStep = async step => {
    const started = Date.now();
    try {
      await run(step.file, step.args, { cwd: repositoryRoot, env: step.env ?? process.env, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 });
    } catch (fault) {
      const output = String(fault.stdout ?? '') + String(fault.stderr ?? '');
      const error = new Error('步骤失败：' + step.name + '\n' + output.trim().split('\n').slice(-40).join('\n'));
      throw error;
    }
    console.log('✓ ' + step.name + '（' + Math.round((Date.now() - started) / 1000) + ' 秒）');
  };
  try {
    const { changes } = await adoptHostVersion({ manifestPath, installedVersions, steps, runStep });
    if (!changes.length) {
      console.log('\n依赖声明已与宿主一致，验证全部通过，package.json 未改动');
    } else {
      console.log('\n已改为当前宿主的版本并通过全部验证：');
      for (const change of changes) console.log('  ' + change.name + '：' + change.from + ' → ' + change.to);
    }
    // 验证通过后记下这一版宿主的升级说明条目。下次宿主更新时，诊断脚本据此列出新增的条目，不必把全部条目重读一遍。
    const notesPath = fileURLToPath(new URL('../host-upgrade-notes.json', import.meta.url));
    await writeFile(notesPath, JSON.stringify({ hostVersion: version, entries: (await readUpgradeNotes()).map(note => note.id) }, null, 2) + '\n');
    await printInstallCommands(manifestPath);
  } catch (fault) {
    console.error('\n' + fault.message);
    if (fault.restored) {
      console.error('\n已还原 package.json；正在按原清单重新构建 dist。');
      await run('pnpm', ['run', 'build'], { cwd: repositoryRoot }).catch(() => console.error('重新构建失败，请手工运行 pnpm run build'));
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
