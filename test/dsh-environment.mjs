import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';

export async function reservePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  const closed = once(listener, 'close');
  listener.close();
  await closed;
  return port;
}

export function isolatedEnvironment(directory, home, model) {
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

export async function stop(child, closed) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  let forced = false;
  const timeout = setTimeout(() => { forced = true; child.kill('SIGKILL'); }, 8000);
  try { await closed; }
  finally { clearTimeout(timeout); }
  assert(!forced, '宿主未能按时关闭');
}
