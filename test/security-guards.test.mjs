import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClientAddressResolver } from '../server/client-address.mjs';
import { checkPassword, encodePassword } from '../server/password.mjs';
import { createObservability } from '../server/observability.mjs';

function request(remoteAddress, forwardedFor) {
  return {
    socket: { remoteAddress },
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
  };
}

test('X-Forwarded-For 只在 TCP 对端是受信代理时才采信，并取最右侧不可信跳', () => {
  const off = createClientAddressResolver({ trustProxy: false });
  assert.equal(off.resolve(request('203.0.113.5', '1.2.3.4')), '203.0.113.5');

  // Default deployment: the proxy is on the same host, so loopback is trusted.
  const loopback = createClientAddressResolver({ trustProxy: true });
  assert.equal(loopback.resolve(request('127.0.0.1', '198.51.100.7')), '198.51.100.7');
  assert.equal(loopback.resolve(request('::ffff:127.0.0.1', '198.51.100.7')), '198.51.100.7');
  // A client that prepends a fake hop cannot change the answer: the proxy appended the
  // address it actually saw, which is the right-most untrusted entry.
  assert.equal(loopback.resolve(request('127.0.0.1', '1.2.3.4, 198.51.100.7')), '198.51.100.7');
  // ...which is exactly what made the old unconditional read a throttle bypass.
  const first = loopback.resolve(request('127.0.0.1', '1.2.3.4'));
  const second = loopback.resolve(request('127.0.0.1', '5.6.7.8'));
  assert.notEqual(first, second, 'a rotating header still yields a different address');
  assert.equal(
    loopback.resolve(request('127.0.0.1', '1.2.3.4, 198.51.100.7')),
    loopback.resolve(request('127.0.0.1', '198.51.100.7')),
    'the spoofed prefix is ignored',
  );

  // An untrusted peer means the header is ignored entirely.
  const untrustedPeer = createClientAddressResolver({ trustProxy: true });
  assert.equal(untrustedPeer.resolve(request('198.51.100.9', '1.2.3.4')), '198.51.100.9');

  // An explicit list replaces the loopback default.
  const explicit = createClientAddressResolver({
    trustProxy: true,
    trustedProxies: ['10.0.0.0/8', '192.168.1.5'],
  });
  assert.equal(explicit.resolve(request('10.1.2.3', '198.51.100.7')), '198.51.100.7');
  assert.equal(explicit.resolve(request('192.168.1.5', '198.51.100.7')), '198.51.100.7');
  assert.equal(explicit.resolve(request('127.0.0.1', '198.51.100.7')), '127.0.0.1');
  assert.equal(explicit.resolve(request('192.168.1.6', '198.51.100.7')), '192.168.1.6');
});

test('TRUST_PROXY 未配置代理列表时会在启动时给出提示', () => {
  const warnings = [];
  createClientAddressResolver({ trustProxy: true, warn: (message) => warnings.push(message) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /TRUSTED_PROXY_ADDRESSES/);
  // No warning when the deployment names its proxies.
  const quiet = [];
  createClientAddressResolver({
    trustProxy: true,
    trustedProxies: ['10.0.0.1'],
    warn: (message) => quiet.push(message),
  });
  assert.deepEqual(quiet, []);
});

test('畸形或历史格式的密码哈希按密码错误处理，不再抛出 500', async () => {
  const valid = await encodePassword('correct-password');
  assert.equal(await checkPassword('correct-password', valid), true);
  assert.equal(await checkPassword('wrong-password', valid), false);

  // These used to throw ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH / ERR_INVALID_ARG_TYPE, which
  // surfaced as "服务暂不可用" and locked an account out permanently.
  for (const broken of [
    'scrypt:abc:deadbeef',
    'plaintext-legacy-hash',
    'scrypt::',
    'scrypt:00000000000000000000000000000000:',
    'scrypt:' + '0'.repeat(32) + ':' + '0'.repeat(126),
    'md5:' + 'a'.repeat(32) + ':' + 'b'.repeat(32),
    '',
    null,
    undefined,
    12345,
  ]) {
    let result;
    await assert.doesNotReject(
      async () => {
        result = await checkPassword('whatever', broken);
      },
      `checkPassword must not throw for ${JSON.stringify(broken)}`,
    );
    assert.equal(result, false, `checkPassword should reject ${JSON.stringify(broken)}`);
  }

  // The dummy hash used for unknown accounts is in-check by construction.
  assert.equal(await checkPassword('x', 'scrypt:' + '0'.repeat(32) + ':' + '0'.repeat(128)), false);
});

test('客户端中断的请求不会让 inflight 永久累加，也不会污染平均耗时', () => {
  const observability = createObservability({});
  function resource(statusCode = 200) {
    return {
      statusCode,
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      once(event, listener) {
        (this._listeners ||= {})[event] = listener;
      },
      emit(event) {
        this._listeners?.[event]?.();
      },
    };
  }
  const fakeRequest = { headers: {}, method: 'GET', url: '/api/assistant/chat' };

  const finished = resource();
  observability.begin(fakeRequest, finished);
  finished.emit('finish');
  // Node always emits 'close' after a completed response; it must not double-count.
  finished.emit('close');

  const aborted = resource();
  observability.begin(fakeRequest, aborted);
  aborted.emit('close');

  const secondAbort = resource();
  observability.begin(fakeRequest, secondAbort);
  secondAbort.emit('close');

  const snapshot = observability.snapshot();
  assert.equal(snapshot.requests, 3);
  assert.equal(snapshot.completed, 1, 'only the finished response counts as completed');
  assert.equal(snapshot.aborted, 2);
  assert.equal(snapshot.inflight, 0, 'inflight must return to zero when clients disconnect');
  assert.ok(snapshot.averageDurationMs >= 0);
});
