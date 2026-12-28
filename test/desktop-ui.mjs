// 仅连接本次子进程、独立 user-data-dir 的 DevTools 页面，不连接用户的浏览器或日常 DSH。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const repository = 'https://github.com/zyzy8877/dsh-agent-bridge.git';

async function desktopTarget(profile) {
  let port;
  try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
  catch (fault) { if (fault.code === 'ENOENT') return; throw fault; }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
  const origin = '127.0.0.1:' + port;
  const response = await fetch('http://' + origin + '/json/list', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const target = (await response.json()).find(item => item.type === 'page' && item.url.startsWith('dsh-app://app/'));
  if (!target) return;
  assert(target.webSocketDebuggerUrl.startsWith('ws://' + origin + '/devtools/page/'));
  return target.webSocketDebuggerUrl;
}

async function until(label, check, child, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assert(child.exitCode === null && child.signalCode === null, 'DSH 意外退出 ' + label);
    const ready = await check();
    if (ready) return ready;
    await sleep(300);
  }
  throw new Error('等待超时 ' + label);
}

export async function installFromDesktop(profile, child) {
  const endpoint = await until('桌面窗口', () => desktopTarget(profile), child);
  const socket = new WebSocket(endpoint);
  await once(socket, 'open', { signal: AbortSignal.timeout(12000) });
  let id = 0;
  async function send(method, params) {
    const request = ++id;
    const signal = AbortSignal.timeout(12000);
    socket.send(JSON.stringify({ id: request, method, params }));
    for (;;) {
      const [event] = await once(socket, 'message', { signal });
      const reply = JSON.parse(event.data);
      if (reply.id !== request) continue;
      assert(!reply.error && !reply.result.exceptionDetails, '桌面交互失败 ' + method);
      return reply.result.result?.value;
    }
  }
  // 表达式只使用固定选择器。安装地址通过真实控件输入，不直接调用 DSH 插件管理服务。
  const inspect = expression => send('Runtime.evaluate', { expression, returnByValue: true });
  const waitFor = (label, expression, timeout) => until(label, () => inspect(expression), child, timeout);
  async function click(label, timeout) {
    console.log('DSH Desktop / ' + label);
    const match = JSON.stringify(label);
    await waitFor(label, 'Array.from(document.querySelectorAll("button")).some(b => {' +
      'if (!b.disabled && b.getClientRects().length && (b.ariaLabel === ' + match + ' || b.innerText.trim() === ' + match + ')) {' +
      ' b.click(); return true } return false })', timeout);
  }
  try {
    await send('Page.bringToFront', {});
    await click('Plugins');
    await click('Add plugin');
    const field = "document.querySelector('input[aria-label=\"Package name or address\"]')";
    await waitFor('地址输入框', '!!' + field);
    await inspect(field + '.focus()');
    await inspect(field + '.addEventListener("paste", e => { if(e.isTrusted) e.target.dataset.pasted = "yes" }, {once:true})');
    // 只在专用托管运行器使用工作流预置的剪贴板，本机复现时不覆盖用户剪贴板。
    const paste = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
    if (paste) {
      const mac = process.platform === 'darwin';
      const key = { key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: mac ? 4 : 2 };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, ...(mac ? { commands: ['paste'] } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      await waitFor('真实粘贴事件', field + '.dataset.pasted === "yes"', 8000);
    } else {
      await send('Input.insertText', { text: repository });
    }
    assert(await inspect(field + '.value === ' + JSON.stringify(repository)), '安装地址不符');
    await click('Install');
    await waitFor('识别 Git 仓库', 'document.body.innerText.includes("Git repository")');
    await click('Enable now', 240000);
    await waitFor('组件运行', 'document.querySelector(\'[aria-label="Enable component DSH Agent Bridge"]\')?.getAttribute("aria-checked") === "true" && document.body.innerText.includes("Running")');
    await waitFor('打开概述', 'Array.from(document.querySelectorAll(\'[role="tab"]\')).some(tab => {' +
      'if (tab.innerText.trim() !== "Overview") return false; tab.click(); return true })');
    await waitFor('读取独立概述', 'document.body.innerText.includes("Export all") && !document.body.innerText.includes("GitHub Actions")');
    return { repository, paste };
  } finally {
    socket.close();
  }
}
