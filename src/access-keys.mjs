import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

// 远程访问密钥文件：由人用 scripts/access-key.mjs 管理，插件只读。只用 Node 内置模块，命令行脚本无需宿主依赖。

const namePattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
const reservedNames = new Set(['local']);
const minimumTokenLength = 32;

export function validateAccessKeyName(name) {
  if (typeof name !== 'string' || !namePattern.test(name)) throw new Error('ACCESS_KEY_NAME_INVALID: 名称须匹配 ' + namePattern);
  if (reservedNames.has(name)) throw new Error('ACCESS_KEY_NAME_RESERVED: ' + name + ' 已保留给本机令牌');
}

function parseKeyFile(text) {
  const document = JSON.parse(text);
  if (document?.version !== 1 || !Array.isArray(document.keys)) throw new Error('ACCESS_KEY_FILE_INVALID: 需要 {"version":1,"keys":[...]}');
  const seen = new Set();
  for (const entry of document.keys) {
    validateAccessKeyName(entry?.name);
    if (seen.has(entry.name)) throw new Error('ACCESS_KEY_NAME_DUPLICATE: ' + entry.name);
    seen.add(entry.name);
    if (typeof entry.token !== 'string' || entry.token.length < minimumTokenLength) throw new Error('ACCESS_KEY_TOKEN_INVALID: ' + entry.name + ' 的 token 不少于 ' + minimumTokenLength + ' 个字符');
  }
  return document.keys.map(({ name, token, createdAt }) => ({ name, token, ...(typeof createdAt === 'string' ? { createdAt } : {}) }));
}

// 文件不存在等同于没有远程密钥；格式错误直接抛出，由调用方决定如何处置。
export function readAccessKeyFile(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (fault) { if (fault.code === 'ENOENT') return []; throw fault; }
  return parseKeyFile(text);
}

function writeAccessKeyFile(path, keys) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), '.codex_bridge_access.' + randomBytes(8).toString('hex') + '.tmp');
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    writeSync(descriptor, JSON.stringify({ version: 1, keys }, null, 2) + '\n');
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
  // 原子替换：插件读取时只会看到完整的旧文件或新文件。
  renameSync(temporary, path);
}

function requireAbsolute(path) {
  if (!isAbsolute(path)) throw new Error('ACCESS_KEY_PATH_INVALID: 密钥文件路径须为绝对路径');
}

export function addAccessKey(path, name) {
  requireAbsolute(path);
  validateAccessKeyName(name);
  const keys = readAccessKeyFile(path);
  if (keys.some(entry => entry.name === name)) throw new Error('ACCESS_KEY_NAME_DUPLICATE: ' + name + ' 已存在，先 remove 再 add');
  const created = { name, token: randomBytes(32).toString('hex'), createdAt: new Date().toISOString() };
  writeAccessKeyFile(path, [...keys, created]);
  return created;
}

export function removeAccessKey(path, name) {
  requireAbsolute(path);
  const keys = readAccessKeyFile(path);
  if (!keys.some(entry => entry.name === name)) return false;
  writeAccessKeyFile(path, keys.filter(entry => entry.name !== name));
  return true;
}

export function listAccessKeys(path) {
  requireAbsolute(path);
  return readAccessKeyFile(path).map(({ name, createdAt }) => ({ name, createdAt: createdAt ?? null }));
}

// 插件侧：每次远程请求时按文件身份（inode、大小、修改时间）判断是否需要重读，命令行改动无需重启即生效。
// 文件不合法时远程密钥全部失效，不退回到“无需密钥”。
export function watchAccessKeys(path, onInvalid = () => {}) {
  requireAbsolute(path);
  let identity = null;
  let snapshot = { valid: true, keys: [], issue: null };
  return {
    path,
    current() {
      let stamp;
      try {
        const info = statSync(path);
        stamp = info.ino + ':' + info.size + ':' + info.mtimeMs;
      } catch (fault) {
        stamp = fault.code === 'ENOENT' ? 'absent' : 'error:' + fault.code;
      }
      if (stamp === identity) return snapshot;
      identity = stamp;
      try { snapshot = { valid: true, keys: readAccessKeyFile(path), issue: null }; }
      catch (fault) {
        snapshot = { valid: false, keys: [], issue: String(fault.message).split(':')[0] };
        onInvalid(fault);
      }
      return snapshot;
    },
  };
}
