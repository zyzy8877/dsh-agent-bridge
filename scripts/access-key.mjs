// 远程访问密钥管理：只由人在本机运行，不提供 MCP 工具，避免代理给自己签发远程访问权限。
// 用法：node scripts/access-key.mjs <add|list|remove> [名称] [--file 路径] [--port 端口]
import { networkInterfaces, hostname } from 'node:os';
import { resolve } from 'node:path';
import { addAccessKey, listAccessKeys, removeAccessKey } from '../src/access-keys.mjs';
import { bridgeStoragePaths } from '../src/storage-paths.mjs';
import { dshHome } from './host-location.mjs';

const argv = process.argv.slice(2);
const option = name => { const index = argv.indexOf(name); return index >= 0 ? argv.splice(index, 2)[1] : undefined; };
const file = resolve(option('--file') ?? bridgeStoragePaths(dshHome).accessKeyPath);
const port = Number(option('--port') ?? 21986);
const [command, name] = argv;

// 优先 Tailscale 地址（100.64.0.0/10）：经隧道传输时密钥不以明文经过局域网。
function reachableAddress() {
  const addresses = Object.values(networkInterfaces()).flat().filter(entry => entry && !entry.internal && entry.family === 'IPv4').map(entry => entry.address);
  const tailnet = addresses.find(address => { const [first, second] = address.split('.').map(Number); return first === 100 && second >= 64 && second <= 127; });
  return tailnet ?? addresses[0] ?? hostname();
}

if (command === 'add' && name) {
  const created = addAccessKey(file, name);
  const url = 'http://' + reachableAddress() + ':' + port + '/mcp';
  console.log(`已生成远程访问密钥 "${created.name}"，写入 ${file}（无需重启 Harness）。

访问地址：${url}
请求头：Authorization: Bearer ${created.token}

Codex 客户端配置（粘贴到远程设备的 ~/.codex/config.toml）：

[mcp_servers.harness_desktop]
url = "${url}"

[mcp_servers.harness_desktop.http_headers]
Authorization = "Bearer ${created.token}"
`);
} else if (command === 'list') {
  const keys = listAccessKeys(file);
  if (!keys.length) console.log('没有远程访问密钥：' + file);
  for (const key of keys) console.log(key.name + '\t' + (key.createdAt ?? '-'));
} else if (command === 'remove' && name) {
  console.log(removeAccessKey(file, name) ? '已吊销 "' + name + '"，下一次远程请求即生效。' : '没有名为 "' + name + '" 的密钥。');
} else {
  console.error('用法：node scripts/access-key.mjs <add <名称>|list|remove <名称>> [--file 路径] [--port 端口]');
  process.exitCode = 2;
}
