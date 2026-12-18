// Branch isolation and session revocation (DB tests run when TEST_DATABASE_URL or DATABASE_URL is set).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 're-sec-'));
const prefix = `test_sec_${randomBytes(4).toString('hex')}_`;
process.env.RAPIG_DATA_DIR = dir;
process.env.RAPIG_PG_SCHEMA_PREFIX = prefix;
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const tx = await import('../clusters/handlers/transactionRepo.js');
const nasabah = await import('../clusters/handlers/nasabahRepo.js');
const { createUser, setUserDisabled, setPassword } = await import('../shared/controlStore.js');
const { sessionAlive, revokeSession } = await import('../shared/sessions.js');
const { issueToken, authenticate, identify, clientIp } = await import('../gateway/middlewares/security.js');
const { initAll, getDb, getPool, closeAll, schemaOf, DB_NAMES } = await import('../clusters/dbManager.js');

const hasPg = Boolean(process.env.DATABASE_URL);
before(async () => {
  if (!hasPg) return;
  await initAll();
});
after(async () => {
  if (hasPg) {
    for (const s of DB_NAMES) await getPool().query(`DROP SCHEMA IF EXISTS "${schemaOf(s)}" CASCADE`).catch(() => {});
  }
  await closeAll();
  rmSync(dir, { recursive: true, force: true });
});

const skipIfNoPg = () => (!hasPg ? 'set TEST_DATABASE_URL or DATABASE_URL to run PostgreSQL tests' : false);
const key = (cabang) => ({ id: `key:${cabang}`, type: 'apikey', role: 'branch_app', cabang });
const call = (repo, actor, method, path, body, query = '') => repo.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });

test('a branch key cannot see or change another branch', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const A = key('A'), B = key('B');
  const profile = { nama_user: 'Milik A', no_telepon: '081300000001', provinsi: 'P', kota_kabupaten: 'K', kecamatan: 'C', cabang_toko: 'B' };
  const { id, cabang_toko } = (await call(tx, A, 'POST', 'users', profile)).body.data;
  assert.equal(cabang_toko, 'A');
  const rec = (await call(tx, A, 'POST', 'records', { user_id: id, jenis_aktivitas: 'BELI_EMAS', gramasi: 1, nominal: 5 })).body.data;

  for (const [method, path, body] of [
    ['GET', `users/${id}`], ['PATCH', `users/${id}`, { no_telepon: '081399999999' }], ['GET', `users/${id}/transactions`],
    ['GET', `records/${rec.id}`], ['POST', 'records', { user_id: id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 1, nominal: 5 }],
  ]) await assert.rejects(() => call(tx, B, method, path, body), { status: 404 }, `${method} ${path}`);

  assert.equal((await call(tx, B, 'GET', 'users')).total, 0);
  assert.equal((await call(tx, B, 'GET', 'records')).total, 0);
  assert.deepEqual((await call(tx, B, 'GET', 'stats')).byAktivitas, []);
  assert.equal((await call(nasabah, B, 'GET', 'nasabah', undefined, 'cabang=A')).total, 0);
  assert.deepEqual((await call(nasabah, B, 'GET', 'nasabah/cluster')).data, []);
  const imported = await call(nasabah, B, 'POST', 'nasabah/import', { commit: true, data: [{ nama: 'x', no_telepon: '081300000001', kota: 'K', kecamatan: 'C', status_transaksi: 'ya' }] });
  assert.deepEqual([imported.updated, imported.failed], [0, 1]);

  assert.equal((await call(tx, A, 'GET', 'records')).total, 2);
  assert.equal((await call(tx, key(null), 'GET', 'users')).total, 1);
  await assert.rejects(() => call(tx, A, 'PATCH', `users/${id}`, { cabang_toko: 'B' }), { status: 403 });
});

test('disable, password change and logout end sessions', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const { id } = await createUser({ username: 'budi', password: 'password-panjang-1', role: 'admin' });
  const login = async () => (await issueToken('budi', 'password-panjang-1')).access_token;
  const use = (token) => authenticate({ headers: { authorization: `Bearer ${token}` } });
  const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));

  let token = await login();
  assert.equal((await use(token)).id, 'user:budi');
  await setUserDisabled(id, true);
  await assert.rejects(() => use(token), { code: 'SESSION_REVOKED' });
  await setUserDisabled(id, false);
  await assert.rejects(() => use(token), { code: 'SESSION_REVOKED' });

  token = await login();
  const other = await login();
  await revokeSession(claims(token));
  assert.equal(await sessionAlive(claims(token)), false);
  assert.equal(await sessionAlive(claims(other)), true);

  await setPassword('budi', 'password-panjang-2');
  assert.equal(await sessionAlive(claims(other)), false);
  await assert.rejects(login);
});

test('rollup totals always equal a recount of the ledger', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const admin = { id: 'a', type: 'jwt', role: 'admin', cabang: null };
  const user = (await call(tx, admin, 'POST', 'users', { nama_user: 'R', no_telepon: '081300000077', provinsi: 'Banten', kota_kabupaten: 'K', kecamatan: 'C', cabang_toko: 'A' })).body.data;
  await call(tx, admin, 'POST', 'records', { user_id: user.id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 2.5, nominal: 700 });
  const d = getDb('transactions');
  const txS = schemaOf('transactions');
  const check = async () => {
    const stored = await d.all(`SELECT cabang, provinsi, jenis, n, ROUND(gramasi::numeric, 4) AS g, nominal FROM "${txS}".rollup_ledger WHERE n <> 0 ORDER BY 1, 2, 3`);
    const recount = await d.all(`SELECT COALESCE(u.cabang_toko, '') AS cabang, u.provinsi, t.jenis_aktivitas AS jenis, COUNT(*) AS n,
      ROUND(SUM(t.gramasi)::numeric, 4) AS g, SUM(t.nominal) AS nominal FROM "${txS}".gold_transactions t JOIN "${txS}".transaction_users u ON u.id = t.user_id
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    assert.deepEqual(stored, recount);
    assert.deepEqual(
      await d.all(`SELECT cabang, provinsi, users AS n FROM "${txS}".rollup_users WHERE users <> 0 ORDER BY 1, 2`),
      await d.all(`SELECT COALESCE(cabang_toko, '') AS cabang, provinsi, COUNT(*) AS n FROM "${txS}".transaction_users GROUP BY 1, 2 ORDER BY 1, 2`),
    );
  };
  await check();
  await call(tx, admin, 'PATCH', `users/${user.id}`, { provinsi: 'Bali', cabang_toko: 'B' });
  await check();
  await call(nasabah, admin, 'POST', 'nasabah/import', { commit: false, data: [{ nama: 'p', no_telepon: '081300000078', kota: 'K', kecamatan: 'C', provinsi: 'Bali' }] });
  await check();
  assert.equal((await call(tx, admin, 'GET', 'records', undefined, 'provinsi=Bali&jenis_aktivitas=jual_emas')).total, 1);
  assert.equal((await call(tx, key('B'), 'GET', 'records')).total, (await call(tx, key('B'), 'GET', 'records', undefined, 'from=2000-01-01')).total);
});

test('X-Forwarded-For: only the proxy-appended (last) entry is trusted', () => {
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 10.0.0.9' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientIp(req, true), '10.0.0.9');
  assert.equal(clientIp(req, false), '10.0.0.1');
});

test('credentials are rejected before any body is read', async (t) => {
  const none = { headers: {}, method: 'POST', url: '/x' };
  await assert.rejects(() => identify(none), { code: 'UNAUTHENTICATED' });
  await assert.rejects(() => identify({ ...none, headers: { authorization: 'Bearer garbage' } }), { status: 401 });
  if (skipIfNoPg()) return;
  await assert.rejects(() => identify({ ...none, headers: { 'x-api-key': 'rek_abcdefgh_' + 'x'.repeat(30) } }), { code: 'INVALID_API_KEY' });
});
