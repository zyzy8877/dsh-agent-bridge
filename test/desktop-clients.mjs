import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { checkCodex } from './codex-client.mjs';
import { checkClaude } from './claude-client.mjs';

export async function checkClients({ root, plugin, port, planId, env, readToken }) {
  const windows = process.platform === 'win32';
  const helper = join(plugin, 'scripts', windows ? 'mcp-client.cmd' : 'mcp-client.sh');
  const headersHelper = windows ? 'cmd.exe /d /s /c ""' + helper + '" headers"' : '/bin/sh "' + helper + '" headers';
  const runs = [];
  const clients = [
    ['codex', process.env.BRIDGE_TEST_CODEX, checkCodex],
    ['claude', process.env.BRIDGE_TEST_CLAUDE, checkClaude],
  ];
  for (const [name, executable, check] of clients) {
    assert(executable && isAbsolute(executable), '需要客户端程序的绝对路径 ' + name);
    for (const auth of ['auto', 'manual']) {
      console.log('DSH Desktop / ' + name + ' / ' + auth);
      const home = await mkdtemp(join(root, name + '-'));
      const cwd = join(home, 'empty');
      const clientEnv = {
        ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'),
        CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
        NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
        DISABLE_TELEMETRY: '1', GIT_CONFIG_NOSYSTEM: '1',
      };
      // Windows 默认安装器将程序放在 LocalAppData/Programs。只在一次性运行器保留其程序位置。
      if (windows && process.env.RUNNER_ENVIRONMENT === 'github-hosted') clientEnv.LOCALAPPDATA = process.env.LOCALAPPDATA;
      // 强制通过已安装脚本定位临时配置，避免继承父进程的路径和模型凭据造成假阳性。
      for (const key of ['DSH_HOME', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY']) delete clientEnv[key];
      for (const folder of [cwd, clientEnv.APPDATA, clientEnv.CODEX_HOME, clientEnv.CLAUDE_CONFIG_DIR]) await mkdir(folder);
      const entry = { type: 'http', url: 'http://127.0.0.1:' + port + '/mcp' };
      if (auth === 'auto') entry.headersHelper = headersHelper;
      else entry.headers = { Authorization: 'Bearer ' + await readToken() };
      const observed = await check({ executable, env: clientEnv, cwd, entry, port, planId });
      runs.push({ name, auth, ...observed });
    }
  }
  return runs;
}
