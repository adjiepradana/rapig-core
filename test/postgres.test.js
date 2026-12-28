// What is specific to the PostgreSQL storage: moving old data in, concurrent writers, bulk chunks, backups.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createTestDatabase } from './pg.js';

const database = await createTestDatabase();
process.env.DATABASE_URL = database.url;
const dir = mkdtempSync(join(tmpdir(), 're-pg-'));
process.env.RAPIG_DATA_DIR = dir;
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { all, get, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { hasOldDatabases, migrateOldDatabases } = await import('../clusters/sqliteStore.js');
const { advanceSequences } = await import('../clusters/firstRun.js');
const { listBackups, restoreBackup } = await import('../clusters/backup.js');
const { clearData } = await import('../clusters/clear.js');
const { runImport } = await import('../clusters/import/importer.js');
const tx = await import('../clusters/handlers/transactionRepo.js');
const kr = await import('../clusters/handlers/karyawanRepo.js');
const { consumeNonce } = await import('../gateway/middlewares/security.js');
await Promise.all([initDb(), initDb()]); // services may start at the same time
after(async () => { await closeDb(); await database.drop(); rmSync(dir, { recursive: true, force: true }); });

const actor = { id: 'test', type: 'dashboard', role: 'admin', cabang: null };
const call = (repo, method, path, body, query = '') => repo.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });
const count = async (table) => (await get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const user = (no_telepon) => ({ nama_user: 'U', no_telepon, provinsi: 'P', kota_kabupaten: 'K', kecamatan: 'C' });

test('old SQLite databases are moved over and their employees merged; a failure leaves nothing behind', async () => {
  const sqlite = (name, sql) => { const d = new DatabaseSync(join(dir, `${name}.db`)); d.exec(sql); d.close(); };
  assert.equal(hasOldDatabases(dir), false);
  // an early version: no session_version, perusahaan, sub_divisi, ...
  sqlite('control', `CREATE TABLE admin_users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, role TEXT, scopes TEXT, disabled INTEGER, created_at TEXT, last_login_at TEXT);
    INSERT INTO admin_users VALUES (4, 'Lama', 'x', 'admin', '["frontoffice","backoffice","transactions"]', 0, '2026-01-01T00:00:00.000Z', NULL),
      (5, 'Staf', 'x', 'backoffice', '["backoffice"]', 0, '2026-01-02T00:00:00.000Z', NULL);
    CREATE TABLE used_nonces (nonce_key TEXT PRIMARY KEY, expires_at INTEGER) WITHOUT ROWID; INSERT INTO used_nonces VALUES ('a:b', 5);`);
  sqlite('frontoffice', `CREATE TABLE frontoffice_employees (id INTEGER PRIMARY KEY, nip TEXT, nama_lengkap TEXT, jenis_pekerjaan TEXT, cabang_toko TEXT, sub_divisi TEXT,
      provinsi TEXT, kota TEXT, kecamatan TEXT, status_aktif INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO frontoffice_employees VALUES (7, 'N1', 'Ani', 'Kasir', 'Toko', '', 'P', 'K', 'C', 0, 't1', 't2'),
      (9, 'N3', 'Dodi', 'Kasir', 'Toko', '', 'P', 'K', 'C', 1, 't1', 't2'), (10, 'N4', 'Eva', 'Kasir', 'Toko', '', 'P', 'K', 'C', 0, 't1', 't2');`);
  sqlite('backoffice', `CREATE TABLE backoffice_employees (id INTEGER PRIMARY KEY, nip TEXT, nama_lengkap TEXT, divisi TEXT, asal_kota_kabupaten TEXT, data_sensitif_enc TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO backoffice_employees VALUES (7, 'N1', 'Budi', 'IT', 'Depok', 'enc', 't1', 't2'),
      (8, 'N3', ' DODI', 'Gudang', 'Garut', 'enc2', 't0', 't3'), (9, 'N4', 'Eva', 'HRD', 'Garut', NULL, 't0', 't3'), (11, NULL, 'Tanpa NIP', 'IT', 'Depok', NULL, 't1', 't2');`);
  await assert.rejects(migrateOldDatabases(dir, advanceSequences), /null value in column "nip"/);
  assert.deepEqual([await count('admin_users'), await count('karyawan')], [0, 0]);

  sqlite('backoffice', 'DELETE FROM backoffice_employees WHERE id = 11');
  const report = await migrateOldDatabases(dir, advanceSequences);
  assert.deepEqual([report.admin_users, report.frontoffice_employees, report.backoffice_employees, report.used_nonces], [2, 3, 3, 1]);
  assert.deepEqual([report.karyawan, report.orang_sama_digabung, report.nip_kembar_diberi_akhiran_BO], [4, 2, 1]);
  const rows = await all('SELECT id, nip, nama_lengkap, divisi, jabatan, cabang_toko, kota, status_aktif, data_sensitif_enc, updated_at FROM karyawan ORDER BY id');
  assert.deepEqual(rows.map(Object.values), [
    [7, 'N1', 'Ani', null, 'Kasir', 'Toko', 'K', 0, null, 't2'],
    [9, 'N3', 'Dodi', 'Gudang', 'Kasir', 'Toko', 'K', 1, 'enc2', 't3'],      // same person, works at the branch
    [10, 'N4', 'Eva', 'HRD', 'Kasir', null, 'Garut', 1, null, 't3'],         // same person, left the branch for head office
    [17, 'N1-BO7', 'Budi', 'IT', null, null, 'Depok', 1, 'enc', 't2'],       // another person with the same NIP
  ]);
  assert.deepEqual((await all('SELECT role, scopes, session_version FROM admin_users ORDER BY id')).map(Object.values),
    [['admin', '["karyawan","transactions"]', 1], ['karyawan', '["karyawan"]', 1]]);
  // new rows continue after the moved ids
  const added = await call(kr, 'POST', 'employees', { nip: 'N2', nama_lengkap: 'Cici', divisi: 'IT' });
  assert.equal(added.body.data.id, 18);
  await assert.rejects(call(kr, 'POST', 'employees', { nip: 'N2', nama_lengkap: 'X', divisi: 'IT' }), { status: 409 });
});

test('the four schemas of the first PostgreSQL release are moved over; ambiguous sources need a choice', async () => {
  const { moveEarlierData } = await import('../clusters/firstRun.js');
  const reset = () => run('TRUNCATE admin_users, used_nonces, karyawan');
  const admins = async () => (await all('SELECT id, username, created_at FROM admin_users')).map((r) => ({ ...r }));
  await moveEarlierData(dir); // not a first run: nothing happens
  assert.equal((await admins())[0].username, 'Lama');

  await reset();
  await run('CREATE SCHEMA control');
  await run('CREATE TABLE control.admin_users (id BIGINT, username TEXT, password_hash TEXT, role TEXT, scopes TEXT, disabled SMALLINT, session_version INTEGER, created_at TIMESTAMPTZ, last_login_at TIMESTAMPTZ)');
  await run("INSERT INTO control.admin_users VALUES (3, 'Skema', 'x', 'admin', '[]', 0, 2, '2026-12-18 09:17:01.25+07', NULL)");
  await run('CREATE SCHEMA frontoffice');
  await run(`CREATE TABLE frontoffice.frontoffice_employees (id BIGINT, nip TEXT, nama_lengkap TEXT, jenis_pekerjaan TEXT, cabang_toko TEXT, perusahaan TEXT, sub_divisi TEXT,
    kategori_jabatan TEXT, provinsi TEXT, kota TEXT, kecamatan TEXT, status_aktif SMALLINT, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)`);
  // the schemas hold accounts only, the SQLite files hold employees
  await assert.rejects(moveEarlierData(dir), /RAPIG_PINDAH_DARI/);
  process.env.RAPIG_PINDAH_DARI = 'postgres';
  try { await moveEarlierData(dir); } finally { delete process.env.RAPIG_PINDAH_DARI; }
  assert.deepEqual(await admins(), [{ id: 3, username: 'Skema', created_at: '2026-12-18T02:17:01.250Z' }]);
  assert.equal(await count('karyawan'), 0);

  await reset();
  await run("INSERT INTO frontoffice.frontoffice_employees VALUES (9, 'S1', 'Sri', 'Kasir', 'Toko', '', 'Frontliner', NULL, 'P', 'K', 'C', 1, now(), now())");
  await moveEarlierData(dir);
  const s = (await call(kr, 'GET', 'employees/9')).data;
  assert.deepEqual([s.jabatan, s.divisi, s.perusahaan, s.status_aktif], ['Kasir', 'Frontliner', null, 1]);
  assert.equal((await call(kr, 'GET', 'employees')).total, 1, 'the SQLite files are not mixed in');

  await reset();
  await run('DROP SCHEMA control, frontoffice CASCADE');
  await moveEarlierData(dir);
  assert.deepEqual([(await admins())[0].username, await count('karyawan')], ['Lama', 4]);
});

test('simultaneous writes keep the audit chain whole and register a phone number once', async () => {
  const same = await Promise.allSettled(Array.from({ length: 8 }, () => call(tx, 'POST', 'users', user('081200000001'))));
  assert.equal(same.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(same.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'DUPLICATE_PHONE'));
  const { id } = await get('SELECT id FROM transaction_users');
  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2
    ? call(tx, 'POST', 'records', { user_id: id, jenis_aktivitas: 'BELI_EMAS', gramasi: 0.1, nominal: 10 })
    : call(tx, 'POST', 'users', user(`0813000000${String(i).padStart(2, '0')}`)))));
  const check = await tx.verifyAuditChain();
  assert.deepEqual([check.valid, check.checked], [true, 2 + 20 + 40]);
  const beli = (await call(tx, 'GET', 'stats')).byAktivitas.find((r) => r.key === 'BELI_EMAS');
  assert.deepEqual([beli.count, beli.gramasi, beli.nominal], [20, 2, 200]);
});

test('a nonce sent twice at the same moment is accepted once', async () => {
  const req = { headers: { 'x-timestamp': String(Date.now()), 'x-nonce': 'n'.repeat(20) } };
  const out = await Promise.allSettled(Array.from({ length: 10 }, () => consumeNonce('key:x', req, 60_000)));
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
});

test('ledger and audit trail refuse changes', async () => {
  for (const t of ['gold_transactions', 'audit_trail']) {
    await assert.rejects(run(`DELETE FROM ${t}`), /append-only/);
    await assert.rejects(run(`UPDATE ${t} SET id = id`), /append-only/);
    await assert.rejects(run(`TRUNCATE ${t} CASCADE`), /append-only/);
  }
});

test('import: one customer spread over a chunk and over several chunks', async () => {
  const before = await count('transaction_users');
  const line = (phone, more) => ({ nama: 'Z', no_telepon: phone, kota: 'Kota Z', kecamatan: 'Z', ...more });
  const beli = { jenis_transaksi: 'beli', gram: 1, nominal: 100, tanggal: '2026-01-02' };
  const rows = [line('081400000001', beli), line('081400000001', { hobi: 'renang' }), line('081400000001')];
  for (let i = 0; i < 1500; i++) rows.push(line(`08150000${String(i).padStart(4, '0')}`));
  rows.push(line('081400000001', { ...beli, jenis_transaksi: 'jual' }), line('081400000001', { warna: 'biru' }), line('081400000001'));
  const file = Buffer.from(JSON.stringify(rows));
  const preview = await runImport(file, { actor });
  assert.equal(await count('transaction_users'), before);
  const done = await runImport(file, { actor, commit: true });
  assert.deepEqual(preview.clusters, done.clusters);
  const { inserted, updated, skipped, failed } = done.clusters.transactions;
  assert.deepEqual([inserted, updated, skipped, failed], [1502, 2, 2, 0]);

  const [z] = (await call(tx, 'GET', 'users', undefined, 'no_telepon=081400000001')).data;
  assert.deepEqual([z.status_jual, z.status_beli, z.data_tambahan], [1, 1, { hobi: 'renang', warna: 'biru' }]);
  assert.equal((await call(tx, 'GET', `users/${z.id}/transactions`)).total, 3);
  assert.ok((await tx.verifyAuditChain()).valid);

  const again = (await runImport(file, { actor, commit: true })).clusters.transactions;
  assert.deepEqual([again.inserted, again.updated, again.skipped], [0, 0, rows.length]);
});

test('cleared data can be restored from its backup, but not on top of other data', async () => {
  const tables = ['karyawan', 'transaction_users', 'gold_transactions', 'rollup_users', 'rollup_ledger'];
  const snapshot = () => Promise.all(tables.map((t) => all(`SELECT * FROM ${t} ORDER BY 1, 2, 3`)));
  const before = await snapshot();
  const out = await clearData('semua', { actor, requestId: 'r' });
  assert.deepEqual(await Promise.all(tables.map(count)), [0, 0, 0, 0, 0]);
  assert.equal(out.deleted.karyawan, 4);
  await assert.rejects(run('DELETE FROM gold_transactions'), /append-only/);

  assert.deepEqual(await listBackups(), [out.backup]);
  await assert.rejects(restoreBackup('cadangan_20200101_000000000', () => {}), /tidak ditemukan/);
  await call(tx, 'POST', 'users', user('081999999999'));
  await assert.rejects(restoreBackup(out.backup, () => {}), /sudah berisi/);
  assert.equal(await count('karyawan'), 0, 'a refused restore leaves nothing behind');
  await clearData('nasabah', { actor, backup: false });

  await restoreBackup(out.backup, () => {});
  assert.deepEqual(await snapshot(), before);
  assert.ok((await tx.verifyAuditChain()).valid);
});

test('a filter value of the wrong type is the caller\'s mistake, and NUL characters are harmless', async () => {
  const { isBadInput } = await import('../clusters/dbManager.js');
  await assert.rejects(call(tx, 'GET', 'records', undefined, 'user_id=abc'), isBadInput);
  assert.equal((await call(tx, 'GET', 'users', undefined, 'q=%00')).total, 0);
  assert.equal((await call(tx, 'GET', 'users', undefined, "q=' OR 1=1 --")).total, 0);
});

test('a database of schema version 1 (one table, split by klaster) is upgraded in place', async () => {
  const { default: pg } = await import('pg');
  const v1 = await createTestDatabase();
  const client = new pg.Client(v1.url);
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE skema (versi INTEGER NOT NULL); INSERT INTO skema VALUES (1);
      CREATE TABLE api_keys (id BIGINT, scopes TEXT);
      INSERT INTO api_keys VALUES (1, '["frontoffice","transactions"]'), (2, '["frontoffice","backoffice"]'), (3, '["backoffice"]'), (4, '["transactions"]');
      CREATE TABLE admin_users (id BIGINT, role TEXT CHECK (role IN ('admin','backoffice')), scopes TEXT, session_version INTEGER);
      INSERT INTO admin_users VALUES (1, 'backoffice', '["backoffice"]', 0);
      CREATE SEQUENCE karyawan_frontoffice_id_seq; CREATE SEQUENCE karyawan_backoffice_id_seq;
      CREATE TABLE karyawan (klaster TEXT, id BIGINT, nip TEXT, nama_lengkap TEXT, divisi TEXT, jabatan TEXT, kategori_jabatan TEXT, cabang_toko TEXT, perusahaan TEXT,
        provinsi TEXT, kota TEXT, kecamatan TEXT, status_aktif SMALLINT, data_sensitif_enc TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (klaster, id));
      CREATE INDEX idx_kr_nama ON karyawan (lower(nama_lengkap));
      CREATE TABLE transaction_users (nama_user TEXT);
      CREATE VIEW frontoffice_employees AS SELECT * FROM karyawan WHERE klaster = 'frontoffice';
      INSERT INTO karyawan VALUES ('frontoffice', 1, 'A', 'Ani', NULL, 'Kasir', NULL, 'Toko', NULL, 'Tidak diketahui', 'K', 'C', 1, NULL, 't1', 't1'),
        ('backoffice', 1, 'B', 'Budi', 'IT', NULL, NULL, NULL, NULL, NULL, 'Depok', NULL, NULL, 'enc', 't1', 't1');`);
    const { spawnSync } = await import('node:child_process');
    const start = () => spawnSync(process.execPath, ['--input-type=module', '-e',
      "const { initDb, closeDb } = await import('./clusters/dbManager.js'); await initDb(); await closeDb();"],
    { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, DATABASE_URL: v1.url }, encoding: 'utf8' });
    const r1 = start();
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = start();
    assert.equal(r2.status, 0, `the second start finds version ${14}: ${r2.stderr}`);
    const rows = async (sql) => (await client.query({ text: sql, rowMode: 'array' })).rows;
    assert.deepEqual(await rows('SELECT id::int, nip, divisi, jabatan, provinsi, status_aktif FROM karyawan ORDER BY id'),
      [[1, 'A', null, 'Kasir', null, 1], [2, 'B', 'IT', null, null, 1]]);
    assert.deepEqual((await rows('SELECT scopes FROM api_keys ORDER BY id')).map(([s]) => JSON.parse(s)),
      [['karyawan', 'transactions'], ['karyawan'], [], ['transactions']]);
    assert.deepEqual(await rows('SELECT role, scopes FROM admin_users'), [['karyawan', '["karyawan"]']]);
    assert.deepEqual(await rows("SELECT table_name FROM information_schema.tables WHERE table_name ~ 'office|lama|gabung'"), []);
  } finally { await client.end(); await v1.drop(); }
});
