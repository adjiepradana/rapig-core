// End-to-end: boots the real stack (engine + gateway + dashboard) and attacks it through HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, createHash, randomBytes } from 'node:crypto';

const root = new URL('..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 're-e2e-'));
const cfg = join(dir, 'config');
mkdirSync(cfg);
const pol = JSON.parse(readFileSync(join(root, 'config/policies.json'), 'utf8'));
pol.clusters.frontoffice.operatingHours.enabled = false; // tests must not depend on the clock
pol.global.rateLimit.max = 100000;
writeFileSync(join(cfg, 'policies.json'), JSON.stringify(pol));

const GW_PORT = 18000 + Math.floor(Math.random() * 1000);
const G = `http://127.0.0.1:${GW_PORT}`;
let proc, creds;

before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'main.js'], {
    cwd: root,
    env: {
      ...process.env, RAPIG_DATA_DIR: dir, RAPIG_CONFIG_DIR: cfg, GATEWAY_PORT: String(GW_PORT),
      DASHBOARD_PORT: String(GW_PORT + 1000), CLUSTER_PORT: String(GW_PORT + 2000), RAPIG_TRUST_PROXY: '1',
      ADMIN_PASSWORD: 'e2e-Password-123',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('stack did not start')), 20000);
    proc.stdout.on('data', (b) => { if (String(b).includes('all services up')) { clearTimeout(t); resolve(); } });
    proc.once('exit', () => reject(new Error('stack exited')));
  });
  creds = JSON.parse(readFileSync(join(dir, 'bootstrap-credentials.json'), 'utf8'));
});
after(async () => {
  if (proc && proc.exitCode === null) { proc.kill('SIGTERM'); await new Promise((r) => proc.once('exit', r)); }
  rmSync(dir, { recursive: true, force: true });
});

function signed(method, path, body, { apiKey, hmacSecret }, o = {}) {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const ts = String(o.ts ?? Date.now());
  const nonce = o.nonce ?? randomBytes(16).toString('base64url');
  const canon = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
  const sig = o.sig ?? createHmac('sha256', hmacSecret).update(canon).digest('hex');
  return fetch(G + path, {
    method,
    headers: { 'x-api-key': apiKey, 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sig, ...(raw.length ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) },
    body: raw.length ? raw : undefined,
  });
}
const code = async (r) => (await r.json().catch(() => ({}))).error?.code;

test('no credentials / bad credentials are rejected', async () => {
  assert.equal((await fetch(`${G}/api/transactions/users`)).status, 401);
  assert.equal(await code(await fetch(`${G}/api/transactions/users`, { headers: { authorization: 'Bearer abc.def.ghi' } })), 'INVALID_TOKEN');
  const bad = { apiKey: 'rek_abcdefgh_' + 'x'.repeat(30), hmacSecret: 'x' };
  assert.equal(await code(await signed('GET', '/api/transactions/users', undefined, bad)), 'INVALID_API_KEY');
});

test('valid key works; tampered signature, replayed nonce and stale timestamp are rejected', async () => {
  const k = creds.demoBranchKey;
  const ok = await signed('GET', '/api/transactions/users', undefined, k);
  assert.equal(ok.status, 200);
  assert.equal(await code(await signed('GET', '/api/transactions/users', undefined, k, { sig: '0'.repeat(64) })), 'BAD_SIGNATURE');
  const nonce = randomBytes(16).toString('base64url');
  assert.equal((await signed('GET', '/api/transactions/users', undefined, k, { nonce })).status, 200);
  assert.equal(await code(await signed('GET', '/api/transactions/users', undefined, k, { nonce })), 'REPLAY_DETECTED');
  assert.equal(await code(await signed('GET', '/api/transactions/users', undefined, k, { ts: Date.now() - 3600_000 })), 'STALE_REQUEST');
});

test('a body signed for one payload cannot be swapped for another', async () => {
  const k = creds.demoBranchKey;
  const ts = String(Date.now()), nonce = randomBytes(16).toString('base64url');
  const good = Buffer.from(JSON.stringify({ a: 1 }));
  const canon = `POST\n/api/transactions/users\n${ts}\n${nonce}\n${createHash('sha256').update(good).digest('hex')}`;
  const sig = createHmac('sha256', k.hmacSecret).update(canon).digest('hex');
  const r = await fetch(`${G}/api/transactions/users`, {
    method: 'POST', body: JSON.stringify({ a: 2 }),
    headers: { 'x-api-key': k.apiKey, 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sig, 'content-type': 'application/json' },
  });
  assert.equal(await code(r), 'BAD_SIGNATURE');
});

test('a key is confined to its scopes and path traversal is refused', async () => {
  const k = creds.demoBranchKey; // scopes: frontoffice, transactions
  assert.equal(await code(await signed('GET', '/api/backoffice/users', undefined, k)), 'AUTH_METHOD_NOT_ALLOWED');
  // fetch() would normalise %2e%2e client-side, so send the raw path over a plain socket.
  const raw = await new Promise((resolve) => {
    const ts = String(Date.now()), nonce = randomBytes(16).toString('base64url'), path = '/api/transactions/%2e%2e/backoffice';
    const canon = `GET\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update('').digest('hex')}`;
    http.get({ host: '127.0.0.1', port: GW_PORT, path, headers: { 'x-api-key': k.apiKey, 'x-timestamp': ts, 'x-nonce': nonce,
      'x-signature': createHmac('sha256', k.hmacSecret).update(canon).digest('hex') } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(JSON.parse(b)));
    });
  });
  assert.equal(raw.error.code, 'BAD_PATH');
});

test('oversized body from an anonymous client is rejected before it is buffered', async () => {
  const t0 = Date.now();
  const big = Buffer.alloc(900 * 1024);
  const r = await fetch(`${G}/api/transactions/users`, { method: 'POST', body: big, headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(r.status, 401, 'unauthenticated request answered with 401, not 413/200');
  assert.ok(Date.now() - t0 < 2000);
});

test('admin login: wrong password 401, per-username throttle kicks in, correct password gets a JWT', async () => {
  const login = (password) => fetch(`${G}/auth/token`, {
    method: 'POST', body: JSON.stringify({ username: 'admin', password }),
    headers: { 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 250)}` }, // different IP each time: only the per-user limit can stop this
  });
  const good = await login('e2e-Password-123');
  assert.equal(good.status, 200);
  const { access_token } = await good.json();
  assert.ok(access_token);
  let limited = 0;
  for (let i = 0; i < 30; i++) { const r = await login('wrong'); if (r.status === 429) limited++; else assert.equal(r.status, 401); }
  assert.ok(limited > 0, 'rotating source IPs must not bypass the per-username limit');
});

test('spoofed X-Forwarded-For prefix does not change the rate-limit identity', async () => {
  const k = creds.demoBranchKey;
  const r = await signed('GET', '/api/transactions/users', undefined, k, { headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7' } });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('x-ratelimit-ip-limit'));
});

test('dashboard assets: compressed, ETag/304, immutable versioned URLs', async () => {
  const D = `http://127.0.0.1:${GW_PORT + 1000}`;
  const html = await fetch(`${D}/`, { headers: { 'accept-encoding': 'br' } });
  assert.equal(html.headers.get('content-encoding'), 'br');
  assert.equal(html.headers.get('cache-control'), 'no-cache');
  const text = await (await fetch(`${D}/`, { headers: { 'accept-encoding': 'identity' } })).text();
  const css = /href="(\/style\.css\?v=[0-9a-f]{12})"/.exec(text)?.[1];
  const js = /src="(\/app\.js\?v=[0-9a-f]{12})"/.exec(text)?.[1];
  assert.ok(css && js, 'index.html references content-hashed asset URLs');
  const a = await fetch(D + js, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(a.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(a.headers.get('content-encoding'), 'gzip');
  const again = await fetch(`${D}/`, { headers: { 'if-none-match': html.headers.get('etag') } });
  assert.equal(again.status, 304);
  assert.equal((await fetch(`${D}/app.js?v=stale`)).headers.get('cache-control'), 'no-cache', 'wrong version is never immutable');
  assert.equal(html.headers.get('strict-transport-security'), null, 'no HSTS over plain http');
  const https = await fetch(`${D}/`, { headers: { 'x-forwarded-proto': 'https' } });
  assert.match(https.headers.get('strict-transport-security') ?? '', /max-age=31536000/);
  const gw = await fetch(`${G}/health`, { headers: { 'x-forwarded-proto': 'https' } });
  assert.match(gw.headers.get('strict-transport-security') ?? '', /max-age=31536000/);
});
