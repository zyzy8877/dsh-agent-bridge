import { createHash, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

// 访问守卫：校验 API key，并对猜测密钥的来源限速、封禁。只做判定，不碰网络与日志，便于用注入时钟测试。

const failureWindowMs = 10 * 60 * 1000;
const failureLimit = 5;
const baseBlockMs = 60 * 1000;
const maximumBlockMs = 60 * 60 * 1000;
const trackedSourceLimit = 2048;
const rejectionLogBudgetPerMinute = 120;
export const remoteFailureDelayMs = 1000;

const digest = value => createHash('sha256').update(value).digest();

export function normalizePeer(address) {
  const text = String(address ?? '');
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(text) ? text.slice(7) : text;
}

export function isLoopback(address) {
  return address === '::1' || (isIPv4(address) && address.startsWith('127.'));
}

// 非回环来源的连接数单独设上限：监听所有网卡时，局域网上的空连接占不满服务器的总连接数，本机的 Codex 始终连得上。
// 返回的函数接在服务器的 connection 事件上，超出上限的连接直接断开。
export function remoteConnectionCap(limit) {
  let open = 0;
  return socket => {
    if (isLoopback(normalizePeer(socket.remoteAddress))) return;
    if (open >= limit) { socket.destroy(); return; }
    open++;
    socket.once('close', () => { open--; });
  };
}

// IPv6 按 /64 归并：同一网段换地址不能绕过封禁。
export function sourceOf(address) {
  if (!isIPv6(address)) return address;
  const [head, tail = ''] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return groups.slice(0, 4).map(group => group.padStart(4, '0')).join(':') + '::/64';
}

export function createAccessGuard({ localToken, remoteKeys = () => [], clock = Date.now }) {
  const localDigest = digest('Bearer ' + localToken);
  const sources = new Map();
  let suppressedLogs = 0;
  let budget = { since: 0, used: 0 };

  function matchKey(authorization, loopback) {
    const supplied = digest(String(authorization ?? ''));
    // 本机令牌只在回环来源有效；所有候选逐一比较，不因命中位置提前返回。
    const candidates = [...(loopback ? [{ name: 'local', digest: localDigest }] : []),
      ...remoteKeys().map(key => ({ name: key.name, digest: digest('Bearer ' + key.token) }))];
    let matched = null;
    for (const candidate of candidates) if (timingSafeEqual(supplied, candidate.digest) && !matched) matched = candidate.name;
    return matched;
  }

  function track(source, now) {
    let entry = sources.get(source);
    if (entry) return entry;
    if (sources.size >= trackedSourceLimit) {
      let evicted = null;
      for (const [key, value] of sources) { if (value.blockedUntil <= now) { evicted = key; break; } }
      sources.delete(evicted ?? sources.keys().next().value);
    }
    entry = { failures: [], strikes: 0, blockedUntil: 0 };
    sources.set(source, entry);
    return entry;
  }

  function withinLogBudget(now) {
    if (now - budget.since >= 60000) budget = { since: now, used: 0 };
    if (budget.used >= rejectionLogBudgetPerMinute) { suppressedLogs++; return false; }
    budget.used++;
    return true;
  }

  return {
    admit({ peerAddress, authorization }) {
      const now = clock();
      const peer = normalizePeer(peerAddress);
      const loopback = isLoopback(peer);
      const source = sourceOf(peer);
      const entry = loopback ? null : sources.get(source);
      // 封禁期内不校验密钥，正确的 key 也不放行，避免继续提供猜测反馈。
      if (entry && entry.blockedUntil > now) {
        return { allowed: false, httpStatus: 429, retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000), delayMs: 0, record: null };
      }
      const accessKey = matchKey(authorization, loopback);
      if (accessKey) {
        if (entry) entry.failures = [];
        return { allowed: true, accessKey };
      }
      // 回环来源不封禁：本机进程本就能读凭据文件，封禁 127.0.0.1 只会让本机 Codex 断线。
      if (loopback) return { allowed: false, httpStatus: 401, delayMs: 0, record: { level: 'INFO', event: 'mcp.request.rejected', fields: { http_status: 401, reason: 'authentication', peer } } };
      const tracked = track(source, now);
      tracked.failures = tracked.failures.filter(time => now - time < failureWindowMs);
      tracked.failures.push(now);
      if (tracked.failures.length >= failureLimit) {
        tracked.strikes++;
        const duration = Math.min(baseBlockMs * 2 ** (tracked.strikes - 1), maximumBlockMs);
        tracked.blockedUntil = now + duration;
        const failureCount = tracked.failures.length;
        tracked.failures = [];
        return { allowed: false, httpStatus: 401, delayMs: remoteFailureDelayMs,
          record: { level: 'WARN', event: 'access.blocked', fields: { peer, failure_count: failureCount, duration_ms: duration } } };
      }
      const record = withinLogBudget(now) ? { level: 'INFO', event: 'mcp.request.rejected', fields: { http_status: 401, reason: 'authentication', peer } } : null;
      return { allowed: false, httpStatus: 401, delayMs: remoteFailureDelayMs, record };
    },
    state() {
      const now = clock();
      let blockedSources = 0; let recentFailures = 0;
      for (const entry of sources.values()) {
        if (entry.blockedUntil > now) blockedSources++;
        recentFailures += entry.failures.filter(time => now - time < failureWindowMs).length;
      }
      return { trackedSources: sources.size, blockedSources, recentFailures, suppressedLogs };
    },
  };
}
