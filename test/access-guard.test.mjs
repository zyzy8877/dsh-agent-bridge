import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAccessGuard, remoteConnectionCap, sourceOf, normalizePeer } from '../src/access-guard.mjs';

const local = 'l'.repeat(64);
const remote = { name: 'laptop', token: 'r'.repeat(64) };
const bearer = token => 'Bearer ' + token;

function guard(keys = [remote]) {
  let now = 1_000_000;
  const instance = createAccessGuard({ localToken: local, remoteKeys: () => keys, clock: () => now });
  return { instance, advance: ms => { now += ms; } };
}

test('本机令牌只在回环有效，远程密钥任何来源可用', () => {
  const { instance } = guard();
  assert.deepEqual(instance.admit({ peerAddress: '127.0.0.1', authorization: bearer(local) }), { allowed: true, accessKey: 'local' });
  assert.equal(instance.admit({ peerAddress: '::ffff:127.0.0.1', authorization: bearer(local) }).accessKey, 'local');
  assert.equal(instance.admit({ peerAddress: '100.91.1.2', authorization: bearer(local) }).allowed, false);
  assert.equal(instance.admit({ peerAddress: '192.168.1.5', authorization: bearer(remote.token) }).accessKey, 'laptop');
  assert.equal(instance.admit({ peerAddress: '127.0.0.1', authorization: bearer(remote.token) }).accessKey, 'laptop');
  assert.equal(instance.admit({ peerAddress: '100.91.1.2', authorization: undefined }).httpStatus, 401);
});

test('远程来源连续失败后封禁，封禁期内正确密钥也被拒，到期恢复且再犯翻倍', () => {
  const { instance, advance } = guard();
  const peer = '100.91.1.2';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const verdict = instance.admit({ peerAddress: peer, authorization: bearer('wrong') });
    assert.equal(verdict.httpStatus, 401); assert.equal(verdict.delayMs, 1000);
  }
  const fifth = instance.admit({ peerAddress: peer, authorization: bearer('wrong') });
  assert.equal(fifth.record.event, 'access.blocked'); assert.equal(fifth.record.fields.duration_ms, 60000);
  const blocked = instance.admit({ peerAddress: peer, authorization: bearer(remote.token) });
  assert.equal(blocked.httpStatus, 429); assert.equal(blocked.retryAfterSeconds, 60); assert.equal(blocked.record, null);
  assert.equal(instance.state().blockedSources, 1);
  advance(60001);
  assert.equal(instance.admit({ peerAddress: peer, authorization: bearer(remote.token) }).allowed, true);
  for (let attempt = 0; attempt < 5; attempt++) instance.admit({ peerAddress: peer, authorization: bearer('wrong') });
  assert.equal(instance.admit({ peerAddress: peer, authorization: bearer(remote.token) }).retryAfterSeconds, 120);
  for (let strike = 0; strike < 10; strike++) { advance(3_600_001); for (let attempt = 0; attempt < 5; attempt++) instance.admit({ peerAddress: peer, authorization: bearer('wrong') }); }
  assert.equal(instance.admit({ peerAddress: peer, authorization: bearer(remote.token) }).retryAfterSeconds, 3600, '封禁时长封顶 60 分钟');
});

test('失败计数只在 10 分钟窗口内累计，其他来源不受影响', () => {
  const { instance, advance } = guard();
  for (let attempt = 0; attempt < 4; attempt++) instance.admit({ peerAddress: '10.0.0.8', authorization: bearer('wrong') });
  advance(10 * 60 * 1000 + 1);
  assert.equal(instance.admit({ peerAddress: '10.0.0.8', authorization: bearer('wrong') }).record.event, 'mcp.request.rejected');
  assert.equal(instance.admit({ peerAddress: '10.0.0.9', authorization: bearer(remote.token) }).allowed, true);
});

test('回环失败不封禁也不延迟，IPv6 同一 /64 归并', () => {
  const { instance } = guard();
  for (let attempt = 0; attempt < 20; attempt++) {
    const verdict = instance.admit({ peerAddress: '::1', authorization: bearer('wrong') });
    assert.equal(verdict.httpStatus, 401); assert.equal(verdict.delayMs, 0);
  }
  assert.equal(instance.admit({ peerAddress: '127.0.0.1', authorization: bearer(local) }).allowed, true);
  assert.equal(sourceOf('fd7a:115c:a1e0::1'), sourceOf('fd7a:115c:a1e0:0:ffff::2'));
  assert.equal(sourceOf('2001:db8:1:2:3:4:5:6'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizePeer('::ffff:10.1.2.3'), '10.1.2.3');
  for (let attempt = 0; attempt < 5; attempt++) instance.admit({ peerAddress: `2001:db8:1:2::${attempt + 1}`, authorization: bearer('wrong') });
  assert.equal(instance.admit({ peerAddress: '2001:db8:1:2::99', authorization: bearer(remote.token) }).httpStatus, 429);
});

test('被移除的远程密钥立即失效；来源表与拒绝日志都有上限', () => {
  const keys = [remote];
  const { instance } = guard(keys);
  keys.length = 0;
  assert.equal(instance.admit({ peerAddress: '10.0.0.1', authorization: bearer(remote.token) }).allowed, false);
  let logged = 0;
  for (let index = 0; index < 3000; index++) {
    const verdict = instance.admit({ peerAddress: `10.${index >> 8 & 255}.${index & 255}.7`, authorization: bearer('wrong') });
    if (verdict.record) logged++;
  }
  assert.ok(instance.state().trackedSources <= 2048);
  assert.ok(logged <= 120); assert.ok(instance.state().suppressedLogs > 0);
});

test('非回环来源的连接数单独设上限：占满后新的远程连接被断开，本机连接不受影响，断开后名额释放', () => {
  const admit = remoteConnectionCap(2);
  const connect = address => { const socket = Object.assign(new EventEmitter(), { remoteAddress: address, destroyed: false, destroy() { this.destroyed = true; } }); admit(socket); return socket; };
  const [first, second, third] = ['192.168.1.5', '192.168.1.6', '100.64.0.9'].map(connect);
  assert.deepEqual([first.destroyed, second.destroyed, third.destroyed], [false, false, true]);
  assert.equal(connect('127.0.0.1').destroyed, false);
  assert.equal(connect('::ffff:127.0.0.1').destroyed, false);
  first.emit('close');
  assert.equal(connect('192.168.1.7').destroyed, false);
  assert.equal(connect('192.168.1.8').destroyed, true);
  // 被断开的连接不占名额，它关闭时也不多退。
  third.emit('close');
  assert.equal(connect('192.168.1.9').destroyed, true);
});
