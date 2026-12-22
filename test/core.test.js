// Unit tests — run with `npm test` (node:test, no dependencies).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { Readable, Writable, pipeline } from 'node:stream';
import { readFileSync } from 'node:fs';

process.env.RAPIG_MASTER_KEY ??= randomBytes(32).toString('hex');
process.env.RAPIG_JWT_SECRET ??= randomBytes(32).toString('hex');
process.env.RAPIG_INTERNAL_TOKEN ??= randomBytes(32).toString('hex');

const { TokenBucketThrottle, readBodyLimited, PayloadTooLargeError } = await import('../gateway/middlewares/bandwidthLimit.js');
const { SlidingWindowLimiter } = await import('../gateway/middlewares/rateLimiter.js');
const { checkOperatingHours, upstreamDeadline } = await import('../gateway/middlewares/timeControl.js');
const { ipAllowed, normalizeIp } = await import('../gateway/middlewares/security.js');
const { signJwt, verifyJwt } = await import('../shared/jwt.js');
const { encrypt, decrypt, blindIndex } = await import('../clusters/cryptoVault.js');
const { validatePolicies, upgradePolicies } = await import('../shared/policies.js');
const { hashPassword, verifyPassword } = await import('../shared/passwords.js');

test('token bucket enforces bytes/sec precisely', async () => {
  const rate = 50_000;
  const payload = Buffer.alloc(40_000, 1);
  const t0 = performance.now();
  let received = 0;
  await new Promise((resolve, reject) => pipeline(
    Readable.from([payload.subarray(0, 20_000), payload.subarray(20_000)]),
    new TokenBucketThrottle(rate),
    new Writable({ write(c, _e, cb) { received += c.length; cb(); } }),
    (err) => (err ? reject(err) : resolve()),
  ));
  const elapsed = (performance.now() - t0) / 1000;
  assert.equal(received, payload.length);
  // ideal = (40000 - first 5000-byte slice) / 50000 = 0.7 s
  assert.ok(elapsed >= 0.65 && elapsed < 1.0, `elapsed ${elapsed.toFixed(3)}s`);
});

test('token bucket rate 0 = unlimited', async () => {
  const t0 = performance.now();
  const chunks = [];
  await new Promise((resolve, reject) => pipeline(Readable.from([Buffer.alloc(5_000_000)]), new TokenBucketThrottle(0),
    new Writable({ write(c, _e, cb) { chunks.push(c.length); cb(); } }), (e) => (e ? reject(e) : resolve())));
  assert.equal(chunks.reduce((a, b) => a + b, 0), 5_000_000);
  assert.ok(performance.now() - t0 < 500);
});

test('ingress limit rejects oversized bodies (declared and streamed)', async () => {
  const declared = Object.assign(Readable.from([]), { headers: { 'content-length': '2000' } });
  await assert.rejects(readBodyLimited(declared, { maxBytes: 1000 }), PayloadTooLargeError);
  const chunked = Object.assign(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), { headers: {} });
  await assert.rejects(readBodyLimited(chunked, { maxBytes: 1000 }), PayloadTooLargeError);
  const ok = Object.assign(Readable.from([Buffer.from('{"a":1}')]), { headers: {} });
  assert.equal((await readBodyLimited(ok, { maxBytes: 1000 })).toString(), '{"a":1}');
});

test('sliding window limiter', () => {
  const l = new SlidingWindowLimiter();
  const rule = { windowMs: 1000, max: 3 };
  const t = 10_000;
  assert.ok(l.hit('k', rule, t).allowed);
  assert.ok(l.hit('k', rule, t + 1).allowed);
  assert.ok(l.hit('k', rule, t + 2).allowed);
  const denied = l.hit('k', rule, t + 3);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs > 0);
  // half-way through the next window, previous window counts ~50% -> 1.5 used, one more allowed
  assert.ok(l.hit('k', rule, t + 1500).allowed);
  assert.ok(l.hit('other', rule, t + 3).allowed, 'keys are independent');
  l.stop();
});

test('operating hours in Asia/Jakarta incl. windows across midnight', () => {
  const p = (start, end) => ({ operatingHours: { enabled: true, start, end } });
  const at = (iso) => new Date(iso);
  // 07:59 WIB = 00:59Z ; 08:00 WIB = 01:00Z ; 20:59 WIB = 13:59Z ; 21:00 WIB = 14:00Z
  assert.equal(checkOperatingHours(p('08:00', '21:00'), 'Asia/Jakarta', at('2026-01-01T00:59:00Z')).allowed, false);
  assert.equal(checkOperatingHours(p('08:00', '21:00'), 'Asia/Jakarta', at('2026-01-01T01:00:00Z')).allowed, true);
  assert.equal(checkOperatingHours(p('08:00', '21:00'), 'Asia/Jakarta', at('2026-01-01T13:59:00Z')).allowed, true);
  assert.equal(checkOperatingHours(p('08:00', '21:00'), 'Asia/Jakarta', at('2026-01-01T14:00:00Z')).allowed, false);
  assert.equal(checkOperatingHours(p('22:00', '06:00'), 'Asia/Jakarta', at('2026-01-01T16:00:00Z')).allowed, true); // 23:00
  assert.equal(checkOperatingHours({ operatingHours: { enabled: false, start: '08:00', end: '09:00' } }, 'Asia/Jakarta').allowed, true);
});

test('upstream deadline (AbortSignal.timeout) aborts slow upstream but not slow downloads', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return setTimeout(() => res.end('late'), 500);
    res.writeHead(200);
    res.write('a');
    setTimeout(() => res.end('b'), 300); // headers fast, body slow
  }).listen(0);
  const port = server.address().port;
  const call = (path, ms) => new Promise((resolve) => {
    const d = upstreamDeadline(ms);
    const req = http.get({ port, path, signal: d.signal }, (res) => {
      d.settle();
      let body = '';
      res.on('data', (c) => (body += c)).on('end', () => resolve({ body, timedOut: d.timedOut }));
    });
    req.on('error', () => resolve({ error: true, timedOut: d.timedOut }));
  });
  const slow = await call('/slow', 100);
  assert.deepEqual(slow, { error: true, timedOut: true });
  const stream = await call('/stream', 100);
  assert.equal(stream.body, 'ab');
  server.close();
});

test('IP whitelist with CIDR + IPv4-mapped IPv6', () => {
  const wl = ['127.0.0.1/32', '10.0.0.0/8', '::1'];
  assert.ok(ipAllowed('10.20.30.40', wl));
  assert.ok(ipAllowed(normalizeIp('::ffff:127.0.0.1'), wl));
  assert.ok(ipAllowed('::1', wl));
  assert.ok(!ipAllowed('192.168.1.10', wl));
  assert.ok(!ipAllowed('garbage', wl));
  assert.ok(ipAllowed('8.8.8.8', []), 'empty whitelist allows all');
});

test('JWT sign/verify, tamper and expiry', () => {
  const secret = 'k'.repeat(32);
  const tok = signJwt({ sub: 'admin', iss: 'x' }, secret);
  assert.equal(verifyJwt(tok, secret, { issuer: 'x' }).sub, 'admin');
  assert.throws(() => verifyJwt(tok, secret, { issuer: 'y' }), /issuer/);
  const [h, p, s] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), sub: 'root' })).toString('base64url');
  assert.throws(() => verifyJwt(`${h}.${forged}.${s}`, secret), /signature/);
  assert.throws(() => verifyJwt(signJwt({ sub: 'a' }, secret, { expiresInSec: -10 }), secret), /expired/);
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${p}.`;
  assert.throws(() => verifyJwt(none, secret), /alg/);
});

test('AES-256-GCM vault: roundtrip, purpose binding, tamper detection', () => {
  const c = encrypt('0812345678', 'p1');
  assert.equal(decrypt(c, 'p1'), '0812345678');
  assert.notEqual(encrypt('0812345678', 'p1'), c, 'random IV');
  assert.throws(() => decrypt(c, 'p2'));
  const raw = Buffer.from(c.slice(3), 'base64url');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => decrypt(`v1.${raw.toString('base64url')}`, 'p1'));
  assert.equal(blindIndex('x', 'p1'), blindIndex('x', 'p1'));
  assert.notEqual(blindIndex('x', 'p1'), blindIndex('x', 'p2'));
});

test('password hashing', () => {
  const h = hashPassword('correct horse battery');
  assert.ok(verifyPassword('correct horse battery', h));
  assert.ok(!verifyPassword('wrong', h));
  assert.ok(!verifyPassword('anything', undefined));
});

test('policy validation', () => {
  const base = JSON.parse(readFileSync(new URL('../config/policies.json', import.meta.url)));
  assert.ok(validatePolicies(base).ok, validatePolicies(base).errors.join());
  const bad = structuredClone(base);
  bad.clusters.karyawan.timeoutMs = 5;
  bad.clusters.karyawan.ipWhitelistJwt = ['999.1.1.1'];
  bad.clusters.transactions.auth = ['basic'];
  bad.global.timezone = 'Mars/Olympus';
  const r = validatePolicies(bad);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 4, r.errors.join('\n'));
});

test('a policies.json with frontoffice and backoffice becomes one karyawan policy without loosening head office access', () => {
  const now = JSON.parse(readFileSync(new URL('../config/policies.json', import.meta.url)));
  const { ipWhitelistJwt, ...common } = now.clusters.karyawan;
  const old = { ...now, clusters: {
    frontoffice: { ...common, timeoutMs: 2500, rateLimit: { windowMs: 60000, max: 7 } },
    backoffice: { ...common, timeoutMs: 9000, auth: ['jwt'], ipWhitelist: ['10.0.0.0/8'], requireNonce: false },
    transactions: now.clusters.transactions,
  } };
  const { ok, errors, value } = validatePolicies(upgradePolicies(old));
  assert.ok(ok, errors.join());
  assert.deepEqual(Object.keys(value.clusters), ['karyawan', 'transactions', 'outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
  const k = value.clusters.karyawan;
  assert.deepEqual([k.timeoutMs, k.rateLimit.max, k.ipWhitelist, k.ipWhitelistJwt, k.auth, k.requireNonce],
    [9000, 7, [], ['10.0.0.0/8'], ['apikey', 'jwt'], true]);
  assert.equal(upgradePolicies(now), now);
});
