// Branch isolation and session revocation.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import { createTestDatabase } from './pg.js';

const database = await createTestDatabase();
process.env.DATABASE_URL = database.url;
const dir = mkdtempSync(join(tmpdir(), 're-sec-'));
process.env.RAPIG_DATA_DIR = dir;
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const tx = await import('../clusters/handlers/transactionRepo.js');
const nasabah = await import('../clusters/handlers/nasabahRepo.js');
const { createUser, setUserDisabled, setPassword } = await import('../shared/controlStore.js');
const { sessionAlive, revokeSession } = await import('../shared/sessions.js');
const { issueToken, authenticate, identify, clientIp } = await import('../gateway/middlewares/security.js');
const { all, initDb, closeDb } = await import('../clusters/dbManager.js');
await initDb();
after(async () => { await closeDb(); await database.drop(); rmSync(dir, { recursive: true, force: true }); });

const key = (cabang) => ({ id: `key:${cabang}`, type: 'apikey', role: 'branch_app', cabang });
const call = (repo, actor, method, path, body, query = '') => repo.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });

test('a branch key cannot see or change another branch', async () => {
  const A = key('A'), B = key('B');
  const profile = { nama_user: 'Milik A', no_telepon: '081300000001', provinsi: 'P', kota_kabupaten: 'K', kecamatan: 'C', cabang_toko: 'B' };
  const { id, cabang_toko } = (await call(tx, A, 'POST', 'users', profile)).body.data;
  assert.equal(cabang_toko, 'A', 'a bound key cannot assign another branch');
  const rec = (await call(tx, A, 'POST', 'records', { user_id: id, jenis_aktivitas: 'BELI_EMAS', gramasi: 1, nominal: 5 })).body.data;

  for (const [method, path, body] of [
    ['GET', `users/${id}`], ['PATCH', `users/${id}`, { no_telepon: '081399999999' }], ['GET', `users/${id}/transactions`],
    ['GET', `records/${rec.id}`], ['POST', 'records', { user_id: id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 1, nominal: 5 }],
  ]) await assert.rejects(call(tx, B, method, path, body), { status: 404 }, `${method} ${path}`);

  assert.equal((await call(tx, B, 'GET', 'users')).total, 0);
  assert.equal((await call(tx, B, 'GET', 'records')).total, 0);
  assert.deepEqual((await call(tx, B, 'GET', 'stats')).byAktivitas, []);
  assert.equal((await call(nasabah, B, 'GET', 'nasabah', undefined, 'cabang=A')).total, 0);
  assert.deepEqual((await call(nasabah, B, 'GET', 'nasabah/cluster')).data, []);
  const imported = await call(nasabah, B, 'POST', 'nasabah/import', { commit: true, data: [{ nama: 'x', no_telepon: '081300000001', kota: 'K', kecamatan: 'C', status_transaksi: 'ya' }] });
  assert.deepEqual([imported.updated, imported.failed], [0, 1]);

  assert.equal((await call(tx, A, 'GET', 'records')).total, 2);
  assert.equal((await call(tx, key(null), 'GET', 'users')).total, 1, 'central keys still see everything');
  await assert.rejects(call(tx, A, 'PATCH', `users/${id}`, { cabang_toko: 'B' }), { status: 403 });
});

test('disable, password change and logout end sessions', async () => {
  const { id } = await createUser({ username: 'budi', password: 'password-panjang-1', role: 'admin' });
  const login = async () => (await issueToken('budi', 'password-panjang-1')).access_token;
  const use = (token) => authenticate({ headers: { authorization: `Bearer ${token}` } });
  const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));

  let token = await login();
  assert.equal((await use(token)).id, 'user:budi');
  await setUserDisabled(id, true);
  await assert.rejects(use(token), { code: 'SESSION_REVOKED' });
  await setUserDisabled(id, false);
  await assert.rejects(use(token), { code: 'SESSION_REVOKED' }, 're-enabling does not revive old sessions');

  token = await login();
  const other = await login();
  await revokeSession(claims(token));
  assert.equal(await sessionAlive(claims(token)), false);
  assert.equal(await sessionAlive(claims(other)), true, 'logout only ends that session');

  await setPassword('budi', 'password-panjang-2');
  assert.equal(await sessionAlive(claims(other)), false);
  await assert.rejects(login);
});

test('rollup totals always equal a recount of the ledger', async () => {
  const admin = { id: 'a', type: 'jwt', role: 'admin', cabang: null };
  const user = (await call(tx, admin, 'POST', 'users', { nama_user: 'R', no_telepon: '081300000077', provinsi: 'Banten', kota_kabupaten: 'K', kecamatan: 'C', cabang_toko: 'A' })).body.data;
  await call(tx, admin, 'POST', 'records', { user_id: user.id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 2.5, nominal: 700 });
  const check = async () => {
    const stored = await all('SELECT cabang, provinsi, jenis, n, ROUND(gramasi, 4) AS g, nominal FROM rollup_ledger WHERE n <> 0 ORDER BY 1, 2, 3');
    const recount = await all(`SELECT COALESCE(u.cabang_toko, '') AS cabang, u.provinsi, t.jenis_aktivitas AS jenis, COUNT(*) AS n,
      ROUND(SUM(t.gramasi), 4) AS g, SUM(t.nominal) AS nominal FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    assert.deepEqual(stored, recount);
    assert.deepEqual(await all('SELECT cabang, provinsi, users AS n FROM rollup_users WHERE users <> 0 ORDER BY 1, 2'),
      await all("SELECT COALESCE(cabang_toko, '') AS cabang, provinsi, COUNT(*) AS n FROM transaction_users GROUP BY 1, 2 ORDER BY 1, 2"));
  };
  await check();
  await call(tx, admin, 'PATCH', `users/${user.id}`, { provinsi: 'Bali', cabang_toko: 'B' }); // totals follow the customer
  await check();
  // A previewed (rolled back) import must not leave totals behind.
  await call(nasabah, admin, 'POST', 'nasabah/import', { commit: false, data: [{ nama: 'p', no_telepon: '081300000078', kota: 'K', kecamatan: 'C', provinsi: 'Bali' }] });
  await check();
  assert.equal((await call(tx, admin, 'GET', 'records', undefined, 'provinsi=Bali&jenis_aktivitas=jual_emas')).total, 1);
  assert.equal((await call(tx, key('B'), 'GET', 'records')).total, (await call(tx, key('B'), 'GET', 'records', undefined, 'from=2000-01-01')).total);
});

test('X-Forwarded-For: only the proxy-appended (last) entry is trusted', async () => {
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 10.0.0.9' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientIp(req, true), '10.0.0.9', 'a client-supplied first entry must not win');
  assert.equal(clientIp(req, false), '10.0.0.1', 'header ignored when no proxy is trusted');
});

test('credentials are rejected before any body is read', async () => {
  const none = { headers: {}, method: 'POST', url: '/x' };
  await assert.rejects(identify(none), { code: 'UNAUTHENTICATED' });
  await assert.rejects(identify({ ...none, headers: { 'x-api-key': 'rek_abcdefgh_' + 'x'.repeat(30) } }), { code: 'INVALID_API_KEY' });
  await assert.rejects(identify({ ...none, headers: { authorization: 'Bearer garbage' } }), { status: 401 });
});

test('API key cache avoids repeated DB queries and clears on invalidation', async () => {
  const { createApiKey, revokeApiKey } = await import('../shared/controlStore.js');
  const { invalidateApiKeyCache } = await import('../gateway/middlewares/security.js');
  const pg = (await import('pg')).default;
  const created = await createApiKey({ label: 'cache-test', scopes: ['karyawan'] });
  const req = { headers: { 'x-api-key': created.apiKey }, method: 'GET', url: '/api/karyawan' };

  let selects = 0;
  const origQuery = pg.Client.prototype.query;
  pg.Client.prototype.query = function (q, ...rest) {
    if (String(q?.text ?? q).includes('FROM api_keys')) selects++;
    return origQuery.call(this, q, ...rest);
  };
  try {
    invalidateApiKeyCache();
    await identify(req);
    assert.equal(selects, 1, 'first call loads key from DB');
    await identify(req);
    await identify(req);
    assert.equal(selects, 1, 'subsequent calls hit 30s in-memory cache');

    await revokeApiKey(created.id);
    invalidateApiKeyCache(created.keyId);
    await assert.rejects(identify(req), { code: 'INVALID_API_KEY' });
    assert.equal(selects, 2, 'invalidation forces fresh lookup after revoke');
  } finally {
    pg.Client.prototype.query = origQuery;
  }
});

test('PostgreSQL pool enforces default statement_timeout and idle_in_transaction_session_timeout', async () => {
  const [st] = await all('SHOW statement_timeout');
  const [it] = await all('SHOW idle_in_transaction_session_timeout');
  assert.equal(st.statement_timeout, '30s');
  assert.equal(it.idle_in_transaction_session_timeout, '1min');
});
