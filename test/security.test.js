// Branch isolation and session revocation.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 're-sec-'));
process.env.RAPIG_DATA_DIR = dir;
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const tx = await import('../clusters/handlers/transactionRepo.js');
const nasabah = await import('../clusters/handlers/nasabahRepo.js');
const { createUser, setUserDisabled, setPassword } = await import('../shared/controlStore.js');
const { sessionAlive, revokeSession } = await import('../shared/sessions.js');
const { issueToken, authenticate } = await import('../gateway/middlewares/security.js');
const { closeAll } = await import('../clusters/dbManager.js');
after(() => { closeAll(); rmSync(dir, { recursive: true, force: true }); });

const key = (cabang) => ({ id: `key:${cabang}`, type: 'apikey', role: 'branch_app', cabang });
const call = (repo, actor, method, path, body, query = '') => repo.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });

test('a branch key cannot see or change another branch', () => {
  const A = key('A'), B = key('B');
  const profile = { nama_user: 'Milik A', no_telepon: '081300000001', provinsi: 'P', kota_kabupaten: 'K', kecamatan: 'C', cabang_toko: 'B' };
  const { id, cabang_toko } = call(tx, A, 'POST', 'users', profile).body.data;
  assert.equal(cabang_toko, 'A', 'a bound key cannot assign another branch');
  const rec = call(tx, A, 'POST', 'records', { user_id: id, jenis_aktivitas: 'BELI_EMAS', gramasi: 1, nominal: 5 }).body.data;

  for (const [method, path, body] of [
    ['GET', `users/${id}`], ['PATCH', `users/${id}`, { no_telepon: '081399999999' }], ['GET', `users/${id}/transactions`],
    ['GET', `records/${rec.id}`], ['POST', 'records', { user_id: id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 1, nominal: 5 }],
  ]) assert.throws(() => call(tx, B, method, path, body), { status: 404 }, `${method} ${path}`);

  assert.equal(call(tx, B, 'GET', 'users').total, 0);
  assert.equal(call(tx, B, 'GET', 'records').total, 0);
  assert.deepEqual(call(tx, B, 'GET', 'stats').byAktivitas, []);
  assert.equal(call(nasabah, B, 'GET', 'nasabah', undefined, 'cabang=A').total, 0);
  assert.deepEqual(call(nasabah, B, 'GET', 'nasabah/cluster').data, []);
  const imported = call(nasabah, B, 'POST', 'nasabah/import', { commit: true, data: [{ nama: 'x', no_telepon: '081300000001', kota: 'K', kecamatan: 'C', status_transaksi: 'ya' }] });
  assert.deepEqual([imported.updated, imported.failed], [0, 1]);

  assert.equal(call(tx, A, 'GET', 'records').total, 2);
  assert.equal(call(tx, key(null), 'GET', 'users').total, 1, 'central keys still see everything');
  assert.throws(() => call(tx, A, 'PATCH', `users/${id}`, { cabang_toko: 'B' }), { status: 403 });
});

test('disable, password change and logout end sessions', () => {
  const { id } = createUser({ username: 'budi', password: 'password-panjang-1', role: 'admin' });
  const login = () => issueToken('budi', 'password-panjang-1').access_token;
  const use = (token) => authenticate({ headers: { authorization: `Bearer ${token}` } });
  const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));

  let token = login();
  assert.equal(use(token).id, 'user:budi');
  setUserDisabled(id, true);
  assert.throws(() => use(token), { code: 'SESSION_REVOKED' });
  setUserDisabled(id, false);
  assert.throws(() => use(token), { code: 'SESSION_REVOKED' }, 're-enabling does not revive old sessions');

  token = login();
  const other = login();
  revokeSession(claims(token));
  assert.equal(sessionAlive(claims(token)), false);
  assert.equal(sessionAlive(claims(other)), true, 'logout only ends that session');

  setPassword('budi', 'password-panjang-2');
  assert.equal(sessionAlive(claims(other)), false);
  assert.throws(login);
});
