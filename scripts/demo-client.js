// Reference client + smoke test for the gateway.
//   node scripts/demo-client.js            (uses data/bootstrap-credentials.json)
// Shows how a branch app signs requests (API key + HMAC + nonce) and how an admin
// obtains a JWT, then exercises the security rules (403 RBAC, 409 replay, 413, ...).
import { createHmac, createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../shared/secrets.js';

const GATEWAY = process.env.GATEWAY_URL || 'http://127.0.0.1:8080';
const creds = JSON.parse(readFileSync(join(DATA_DIR, 'bootstrap-credentials.json'), 'utf8'));

/** Signs and sends a request the way a branch (cabang) app must. */
export async function signedRequest(method, path, body, { apiKey, hmacSecret }, overrides = {}) {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const timestamp = String(Date.now());
  const nonce = overrides.nonce ?? randomBytes(16).toString('base64url');
  const canonical = `${method}\n${path}\n${timestamp}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
  const signature = createHmac('sha256', hmacSecret).update(canonical).digest('hex');
  const res = await fetch(GATEWAY + path, {
    method,
    headers: {
      'x-api-key': apiKey, 'x-timestamp': timestamp, 'x-nonce': nonce, 'x-signature': signature,
      ...(raw.length ? { 'content-type': 'application/json' } : {}),
    },
    body: raw.length ? raw : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
}

async function jwtRequest(method, path, token, body) {
  const res = await fetch(GATEWAY + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`, 'x-timestamp': String(Date.now()), 'x-nonce': randomBytes(16).toString('base64url'),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
}

const show = (label, r, expect) => {
  const ok = expect === undefined || (Array.isArray(expect) ? expect.includes(r.status) : r.status === expect);
  console.log(`${ok ? '✔' : '✘'} ${label.padEnd(58)} -> ${r.status}${r.json?.error ? `  (${r.json.error.code})` : ''}`);
  if (!ok) process.exitCode = 1;
  return r;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const key = creds.demoBranchKey;

  const list = show('branch key: GET /api/karyawan/employees (own cabang)', await signedRequest('GET', '/api/karyawan/employees?limit=5', undefined, key), [200, 403]);
  if (list.status === 403) console.log('   (karyawan is outside operating hours 08:00-21:00 WIB — expected outside the window)');
  else console.log(`   ${list.json.total} employees visible, all from: ${[...new Set(list.json.data.map((e) => e.cabang_toko))].join(', ')}`);

  show('branch key: include_sensitive=1 (RBAC)', await signedRequest('GET', '/api/karyawan/employees?include_sensitive=1', undefined, key), 403);
  show('old address /api/backoffice/employees', await signedRequest('GET', '/api/backoffice/employees', undefined, key), 410);

  const phone = `0813${String(Date.now()).slice(-8)}`;
  const reg = show('branch key: POST /api/transactions/users (register)', await signedRequest('POST', '/api/transactions/users',
    { nama_user: 'Nasabah Demo', no_telepon: phone, provinsi: 'DKI Jakarta', kota_kabupaten: 'Jakarta Selatan', kecamatan: 'Kebayoran Baru' }, key), 201);
  if (reg.json?.data) {
    show('branch key: POST /api/transactions/records (BELI_EMAS)', await signedRequest('POST', '/api/transactions/records',
      { user_id: reg.json.data.id, jenis_aktivitas: 'BELI_EMAS', gramasi: 2, nominal: 4_900_000 }, key), 201);
  }

  const nonce = randomBytes(16).toString('base64url');
  show('replay #1 with fixed nonce', await signedRequest('GET', '/api/transactions/stats', undefined, key, { nonce }), 200);
  show('replay #2 with the same nonce (anti-replay)', await signedRequest('GET', '/api/transactions/stats', undefined, key, { nonce }), 409);

  show('tampered signature', await signedRequest('GET', '/api/transactions/stats', undefined, { ...key, hmacSecret: 'wrong' }), 401);
  // fetch() would normalize %2e%2e client-side, so send the raw path with node:http.
  const rawStatus = await new Promise((resolve, reject) => {
    const u = new URL(GATEWAY);
    http.get({ host: u.hostname, port: u.port, path: '/api/karyawan/%2e%2e/transactions/users', headers: { 'x-api-key': key.apiKey } },
      (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  show('encoded traversal /api/karyawan/%2e%2e/transactions/...', { status: rawStatus }, 400);

  const big = { nama_user: 'x'.repeat(1_100_000) };
  show('upload > 1 MB to transactions (ingress limit)', await signedRequest('POST', '/api/transactions/users', big, key), 413);

  const tok = await fetch(`${GATEWAY}/auth/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: creds.dashboard.username, password: creds.dashboard.password }),
  }).then((r) => r.json());
  if (!tok.access_token) { console.log('✘ could not obtain JWT', tok); process.exit(1); }
  console.log('✔ admin JWT issued via POST /auth/token');

  const kr = show('JWT admin: GET /api/karyawan/employees', await jwtRequest('GET', '/api/karyawan/employees?limit=3', tok.access_token), [200, 403]);
  if (kr.json?.data) console.log(`   ${kr.json.total} employees of all divisions; sample: ${kr.json.data[0]?.nama_lengkap} (${kr.json.data[0]?.divisi})`);
  show('JWT admin: GET /api/karyawan/stats?group_by=divisi', await jwtRequest('GET', '/api/karyawan/stats?group_by=divisi', tok.access_token), [200, 403]);
  show('JWT admin: GET /api/transactions/audit/verify (hash chain)', await jwtRequest('GET', '/api/transactions/audit/verify', tok.access_token), 200)
    .json && console.log('  ', JSON.stringify((await jwtRequest('GET', '/api/transactions/audit/verify', tok.access_token)).json));
  show('no credentials', { status: (await fetch(`${GATEWAY}/api/transactions/stats`)).status }, 401);
}
