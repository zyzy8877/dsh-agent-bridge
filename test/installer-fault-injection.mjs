import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, cp, readdir, rm, access } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { appExecutable } from '../scripts/host-location.mjs';

const execute = promisify(execFile);
const source = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'dsh-installer-fault-'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const scenarios = [];
// 在未改动的安装器进程中替换外部环境边界：测试 home、虚拟进程清单、禁止真正启动包管理器。
const bootstrap = `import os from 'node:os';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
const original = promisify(cp.execFile);
os.homedir = () => process.env.DSH_INSTALL_FAULT_HOME;
const trace = event => appendFileSync(process.env.DSH_INSTALL_FAULT_TRACE, JSON.stringify(event)+'\\n');
const intercepted = () => { throw new Error('测试入口必须使用promisify调用'); };
const fault = process.env.DSH_INSTALL_FAULT_CASE;
const profile = join(os.homedir(), '.dsh/profiles/desktop');
const manifestPath = join(profile, 'package.json');
let checks = 0;
if (fault === 'after-detach-lock-edit') {
  // 安装器摘除插件登记后会等 1.5 秒再继续；在这段时间里模拟别的程序改了锁文件。
  const watching = setInterval(() => {
    if (JSON.parse(readFileSync(manifestPath)).dsh.profile.bundles.includes('dsh-codex-bridge')) return;
    clearInterval(watching);
    writeFileSync(join(profile, 'pnpm-lock.yaml'), 'other-plugin: user-change');
  }, 20);
  watching.unref();
}
intercepted[promisify.custom] = async (file, args, options) => {
  if(file === '/bin/ps') {
    if (++checks === 2 && fault === 'before-cli-edit') {
      const changed = JSON.parse(readFileSync(manifestPath));
      changed.dsh.profile.custom = 'user-change';
      writeFileSync(manifestPath, JSON.stringify(changed));
    }
    trace({kind:'simulated-host-stopped'}); return {stdout:'',stderr:''};
  }
  if(file.endsWith('/runtime/cli/bin/dsh')) {
    trace({kind:'package-manager-reached'});
    if (fault.startsWith('cli-success')) {
      cpSync(join(dirname(process.argv[1]), '../dist'), join(profile, 'node_modules/dsh-codex-bridge/dist'), { recursive: true });
      const installed = JSON.parse(readFileSync(manifestPath));
      installed.dependencies['dsh-codex-bridge'] = 'file:' + args.at(-1);
      installed.dsh.profile.bundles.unshift('dsh-codex-bridge');
      if (fault === 'cli-success-profile-change') installed.dsh.profile.bundles.push('another');
      if (fault === 'cli-success-lock-change') writeFileSync(join(profile,'pnpm-lock.yaml'),'other-plugin: user-change');
      writeFileSync(manifestPath, JSON.stringify(installed));
      return {stdout:'',stderr:''};
    }
    if(process.env.DSH_INSTALL_FAULT_CASE === 'partial-package') {
      writeFileSync(join(profile,'node_modules/dsh-codex-bridge/dist/index.js'),'PARTIALLY_REPLACED_PACKAGE');
    }
    if(process.env.DSH_INSTALL_FAULT_CASE === 'concurrent-lock') {
      writeFileSync(join(profile,'pnpm-lock.yaml'),'other-plugin: user-change');
    }
    throw new Error('INJECTION_CONTROL_PACKAGE_MANAGER_BLOCKED');
  }
  if(file === ${JSON.stringify(appExecutable)}) {
    trace(args.length === 1 ? {kind:'native-policy-check'} : {kind:'isolated-phase',phase:args.at(-1)}); return original(file,args,options);
  }
  throw new Error('测试禁止未声明外部进程:'+file);
};
cp.execFile = intercepted; syncBuiltinESMExports();
`;

async function treeSnapshot(directory) {
  const entries = {};
  async function visit(path, prefix) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) { entries[relative + '/'] = 'directory'; await visit(join(path, entry.name), relative + '/'); }
      else entries[relative] = digest(await readFile(join(path, entry.name)));
    }
  }
  await visit(directory, ''); return entries;
}

try {
  for (const fault of ['missing-bundle', 'wrong-digest', 'restart-assertion',
    'successful-gate-control', 'partial-package', 'concurrent-lock', 'cli-success', 'cli-success-profile-change', 'cli-success-lock-change', 'before-cli-edit', 'after-detach-lock-edit']) {
    const fixture = join(root, fault); const testHome = join(fixture, 'home'); const target = join(fixture, 'candidate');
    await mkdir(target, { recursive: true });
    for (const filename of ['scripts', 'dist', 'package.json', 'src/bridge-config.mjs', 'src/storage-paths.mjs', 'src/package-fingerprint.mjs']) {
      await cp(join(source, filename), join(target, filename), { recursive: true });
    }
    const threadId = randomUUID(); const sessionId = randomUUID(); const cwd = join(testHome, 'project');
    const profile = join(testHome, '.dsh/profiles/desktop');
    const put = async (path, text) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
    await mkdir(cwd, { recursive: true });
    await put(join(profile, 'package.json'), JSON.stringify({ private: true, dependencies: { 'dsh-codex-bridge': 'file:old.tgz', other: '1.0.0' }, dsh: { profile: { bundles: ['other', 'dsh-codex-bridge'] } } }));
    await put(join(profile, 'cordis.patch.yml'), '# BEGIN CODEX HARNESS BRIDGE\n- id: codex-bridge\n  name: dsh-codex-bridge\n  config:\n    allowedRoots: '+JSON.stringify([cwd])+'\n    sessionBindings: '+JSON.stringify([{codexThreadId:threadId,sessionId,cwd}])+'\n- id: other\n  name: other\n  config: {preserve: true}\n# END CODEX HARNESS BRIDGE\n');
    await put(join(profile, 'pnpm-lock.yaml'), '# 原锁文件\n');
    await put(join(profile, 'node_modules/dsh-codex-bridge/dist/index.js'), '// 旧插件：不得替换\n');
    await put(join(profile, 'node_modules/dsh-codex-bridge/package.json'), '{"name":"dsh-codex-bridge"}');
    await put(join(profile, 'node_modules/dsh-codex-bridge/dist/build-info.json'), '{"rollbackCompatibility":1}');
    await put(join(testHome, '.codex/config.toml'), '# 用户设置\n[mcp_servers.harness_desktop]\nurl="http://127.0.0.1:21986/mcp"\n');
    await put(join(testHome, '.dsh/storages/workspace.json'), JSON.stringify({ workspace: { title: 'codex-pos', path: cwd, sessionIds: [sessionId] } }));
    await put(join(testHome, '.dsh/storages/codex_bridge_bindings.json'), JSON.stringify({ version: 1, registrations: [{codexThreadId:threadId,sessionId,cwd,state:'ready',createdAt:'2026-01-01T00:00:00Z'}] }));
    await put(join(testHome, '.dsh/storages/codex_bridge.json'), JSON.stringify({ plans: ['original-plan'] }));
    await put(join(testHome, '.dsh/storages/codex_bridge.sqlite'), 'SQLite format 3\u0000 fixture state');
    await put(join(testHome, '.dsh/storages/codex_bridge_workspaces.json'), JSON.stringify({ version:1,knownPaths:[cwd] }));
    if (fault === 'cli-success') {
      const configPath = join(profile, 'cordis.patch.yml');
      const custom = { stateDatabasePath: join(testHome, 'custom/tasks.db'), bindingRegistryPath: join(testHome, 'custom/bound.json'),
        workspaceRegistrationPath: join(testHome, 'custom/paths.json') };
      const lines = Object.entries(custom).map(([key, path]) => '    ' + key + ': ' + JSON.stringify(path)).join('\n');
      await put(configPath, (await readFile(configPath, 'utf8')).replace('    allowedRoots:', lines + '\n    allowedRoots:'));
      for (const [key, path] of Object.entries(custom)) await put(path, key);
      await put(custom.stateDatabasePath + '-wal', 'custom-wal');
      await put(custom.stateDatabasePath + '-shm', 'custom-shm');
    }
    await put(join(testHome, '.dsh/sessions/original/session.json'), JSON.stringify({ id:sessionId,title:'pos app update',cwd }));
    const archive = join(fixture, 'candidate.tgz'); await writeFile(archive, '未到达安装阶段，不得读取为安装包');
    const entry = join(target, 'dist/isolated-first-binding.mjs');
    if (fault === 'missing-bundle') await rm(entry);
    if (fault === 'wrong-digest') await writeFile(entry, '// 内容被破坏\n');
    if (fault === 'restart-assertion') {
      // 同步测试夹具指纹使其通过完整性检查，验证真正的回归断言失败能阻止安装。
      const injected = "if (process.argv.at(-1) === 'restart') throw new Error('INJECTED_RESTART_ASSERTION_FAILURE');\n";
      await writeFile(entry, injected + await readFile(entry, 'utf8'));
      const buildPath = join(target, 'dist/build-info.json'); const build = JSON.parse(await readFile(buildPath, 'utf8'));
      build.regressionBundleSha256 = digest(await readFile(entry)); await writeFile(buildPath, JSON.stringify(build));
    }
    const installerEntry = 'install-checked-package.mjs';
    const bootstrapPath = join(fixture, 'bootstrap.mjs'); await writeFile(bootstrapPath, bootstrap);
    const tracePath = join(fixture, 'trace.jsonl'); await writeFile(tracePath, '');
    const before = await treeSnapshot(testHome);
    let failure;
    try {
      await execute(appExecutable, ['--import', bootstrapPath,
        join(target, 'scripts', installerEntry), archive, cwd], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE:'1', DSH_HOME:join(testHome,'.dsh'), CODEX_HOME:join(testHome,'.codex'),
          DSH_INSTALL_FAULT_HOME:testHome, DSH_INSTALL_FAULT_TRACE:tracePath, DSH_INSTALL_FAULT_CASE:fault },
        timeout:60000, maxBuffer:1024*1024,
      });
    } catch (faultError) { failure = faultError; }
    const expected = { 'missing-bundle':/ENOENT/, 'wrong-digest':/隔离测试构建指纹不匹配/,
      'restart-assertion':/INJECTED_RESTART_ASSERTION_FAILURE/,
      'successful-gate-control':/已核实恢复安装前状态/, 'partial-package':/已核实恢复安装前状态/, 'concurrent-lock':/锁文件含其他变化/,
      'cli-success-profile-change':/UPGRADE_REGISTRATION_CHANGED/, 'cli-success-lock-change':/锁文件含其他变化/,
      'before-cli-edit':/UPGRADE_CONFIG_CHANGED/, 'after-detach-lock-edit':/UPGRADE_CONFIG_CHANGED[\s\S]*已写回/ }[fault];
    if (fault === 'cli-success') assert.ifError(failure);
    else {
      assert.ok(Number.isInteger(failure?.code) && failure.code !== 0, fault + ' 安装器必须非零退出');
      assert.match(failure.stderr, expected);
      assert.doesNotMatch(failure.stdout, /READY_TO_START_HARNESS/);
    }
    const trace = (await readFile(tracePath,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const packageCalls = trace.filter(event=>event.kind==='package-manager-reached').length;
    if (fault.startsWith('cli-success') || fault === 'before-cli-edit') {
      const manifest = JSON.parse(await readFile(join(profile, 'package.json')));
      assert.equal(packageCalls, fault === 'before-cli-edit' ? 0 : 1);
      if (fault === 'before-cli-edit') assert.equal(manifest.dsh.profile.custom, 'user-change');
      if (fault === 'cli-success-profile-change') assert.ok(manifest.dsh.profile.bundles.includes('another'));
      if (fault === 'cli-success-lock-change') assert.equal(await readFile(join(profile,'pnpm-lock.yaml'),'utf8'), 'other-plugin: user-change');
      if (fault === 'cli-success') {
        assert.deepEqual(manifest.dsh.profile.bundles, ['other','dsh-codex-bridge']);
        assert.equal(manifest.dependencies.other, '1.0.0');
        assert.match(manifest.dependencies['dsh-codex-bridge'], /[a-f0-9]{64}\.tgz$/);
        const backups = join(testHome, 'Documents/backup/dsh-codex-bridge');
        const [snapshot] = await readdir(backups);
        for (const [label, text] of [['state.sqlite','stateDatabasePath'],['state.sqlite-wal','custom-wal'],['state.sqlite-shm','custom-shm'],
          ['bindings.json','bindingRegistryPath'],['workspaces.json','workspaceRegistrationPath']]) {
          assert.equal(await readFile(join(backups, snapshot, 'codex-bridge-' + label), 'utf8'), text);
        }
      }
    } else if (fault === 'after-detach-lock-edit') {
      // 安装器自己摘掉的登记必须写回；别人改的锁文件留着；其余文件不动。
      assert.equal(packageCalls, 0);
      const actual = await treeSnapshot(testHome);
      for (const key of Object.keys(before).filter(key => !key.endsWith('/'))) {
        if (key === '.dsh/profiles/desktop/pnpm-lock.yaml') assert.equal(actual[key], digest('other-plugin: user-change'));
        else assert.equal(actual[key], before[key], '不得留下安装器的改动：' + key);
      }
      assert.deepEqual((await readdir(profile)).filter(name => name.includes('.codex-bridge-')).filter(name => name !== '.codex-bridge-packages'), []);
    } else if (['successful-gate-control', 'partial-package', 'concurrent-lock'].includes(fault)) {
      assert.equal(packageCalls, 1); assert.deepEqual(trace.filter(event=>event.kind==='isolated-phase').map(event=>event.phase),['create','restart','restart-again']);
      const actual = await treeSnapshot(testHome);
      const profileEntries = Object.keys(before).filter(key => !key.endsWith('/'));
      for (const key of profileEntries) {
        if (fault === 'concurrent-lock' && key === '.dsh/profiles/desktop/pnpm-lock.yaml') {
          assert.equal(actual[key], digest('other-plugin: user-change'));
        } else if (!(fault === 'concurrent-lock' && key === '.dsh/profiles/desktop/package.json')) {
          assert.equal(actual[key], before[key], '不得覆盖原数据：' + key);
        }
      }
    } else {
      assert.equal(packageCalls, 0); assert.deepEqual(await treeSnapshot(testHome), before, '故障后整个模拟home的文件、插件、名称、绑定及目录集合必须完全不变');
      await assert.rejects(access(join(testHome,'Documents/backup')), /ENOENT/);
      if(fault==='restart-assertion') assert.deepEqual(trace.filter(event=>event.kind==='isolated-phase').map(event=>event.phase),['create','restart']);
    }
    scenarios.push({fault,installerEntry,passed:true,installerExitCode:failure?.code ?? 0,packageManagerReached:packageCalls,
      isolatedPhases:trace.filter(event=>event.kind==='isolated-phase').map(event=>event.phase),
      unchangedFixtureEntries:packageCalls || ['before-cli-edit', 'after-detach-lock-edit'].includes(fault) ? null : Object.keys(before).length,
      realPackageManagerCalls:0,realHarnessSessionOperations:0});
  }
  const report = { passed:true,version:JSON.parse(await readFile(join(source,'package.json'),'utf8')).version,
    scenarios, realHarnessRestarted:false,realHarnessSessionOperations:0,realPackageManagerCalls:0,
    isolationBoundary:'Actual unchanged installer and regression runner; only homedir(), process-list response, and package-manager boundary are replaced in a disposable child process. HOME/CODEX_THREAD_ID and real desktop are untouched.' };
  if (process.argv[2]) await writeFile(process.argv[2],JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
} finally { await rm(root,{recursive:true}); }
