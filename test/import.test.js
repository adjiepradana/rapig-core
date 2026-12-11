// Bulk import against throw-away databases.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const dir = mkdtempSync(join(tmpdir(), 're-test-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.RAPIG_MASTER_KEY ??= randomBytes(32).toString('hex');
process.env.RAPIG_JWT_SECRET ??= randomBytes(32).toString('hex');
process.env.RAPIG_INTERNAL_TOKEN ??= randomBytes(32).toString('hex');

const { runImport } = await import('../clusters/import/importer.js');
const { parseCsv } = await import('../clusters/import/parsers.js');
const { parseRupiah, parseWaktu } = await import('../clusters/import/classify.js');
const { getDb, closeAll } = await import('../clusters/dbManager.js');
const { verifyAuditChain } = await import('../clusters/handlers/transactionRepo.js');
after(() => { closeAll(); rmSync(dir, { recursive: true, force: true }); });

const actor = { id: 'test', type: 'dashboard', role: 'admin', cabang: null };
const count = (db, table) => getDb(db).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

const CSV = `NIP;Nama;Jabatan;Cabang;Provinsi;Kota;Kecamatan;Asal Kota;NIK;No HP;Jenis Transaksi;Gram;Nominal;Tanggal
F1;"Budi; S";Kepala Toko;Toko A;Bali;Kota Denpasar;Denpasar Selatan;;;;;;;
B1;Citra;Keuangan;;;;;Kota Depok;3201000000000001;;;;;
;Dewi;;;Bali;Kota Denpasar;Denpasar Selatan;;;081234567890;beli;2,5;Rp 6.000.000;05/01/2026
;Dewi;;;Bali;Kota Denpasar;Denpasar Selatan;;;+6281234567890;jual;1;2.300.000;2026-02-01
;Eko;;;Bali;Kota Denpasar;Denpasar Selatan;;;081299999999;beli;1;2000000;
X;Tanpa Kategori;;;;;;;;;;;;
`;

test('csv / number / date parsing', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x ""y""",2\n'), [['a', 'b'], ['x "y"', '2']]);
  assert.equal(parseRupiah('Rp 2.450.000'), 2450000);
  assert.equal(parseRupiah('2,450,000'), 2450000);
  assert.equal(parseWaktu('05/01/2026'), '2026-01-04T17:00:00.000Z');
  assert.equal(parseWaktu('31/02/2026'), null);
});

test('preview writes nothing; commit clusters rows; re-upload adds nothing', () => {
  const preview = runImport(Buffer.from(CSV), { actor });
  assert.equal(count('frontoffice', 'frontoffice_employees'), 0);
  assert.equal(count('transactions', 'gold_transactions'), 0);

  const done = runImport(Buffer.from(CSV), { actor, commit: true });
  for (const r of [preview, done]) {
    assert.deepEqual(Object.values(r.clusters).map((c) => c.inserted), [1, 1, 2]);
    assert.equal(r.unclassified, 2); // missing date, unknown category
  }
  assert.equal(count('transactions', 'transaction_users'), 1);
  assert.equal(count('transactions', 'gold_transactions'), 3); // HANYA_DAFTAR + beli + jual
  assert.ok(!getDb('backoffice').prepare('SELECT data_sensitif_enc AS e FROM backoffice_employees').get().e.includes('3201'));
  assert.ok(verifyAuditChain().valid);

  const again = runImport(Buffer.from(CSV), { actor, commit: true });
  assert.deepEqual(Object.values(again.clusters).map((c) => c.inserted), [0, 0, 0]);
  assert.equal(count('transactions', 'gold_transactions'), 3);
});

test('json and sqlite sources; invalid row is rolled back alone', () => {
  const json = { karyawan: [{ nip: 'F2', nama: 'A', jabatan: 'kasir' }], nasabah: [{ nama: 'B', no_telepon: '081211112222', provinsi: 'Bali', kota: 'Kota Denpasar', kecamatan: 'X', jenis_transaksi: 'beli', gram: -1, nominal: 5, tanggal: '2026-01-01' }] };
  const r = runImport(Buffer.from(JSON.stringify(json)), { actor, commit: true });
  assert.equal(r.clusters.frontoffice.failed, 1);
  assert.equal(r.clusters.transactions.failed, 1);
  assert.equal(count('transactions', 'transaction_users'), 1, 'registration rolled back with its bad record');

  const file = join(dir, 'raw.db');
  const raw = new DatabaseSync(file);
  raw.exec("CREATE TABLE pegawai (nip TEXT, nama TEXT, divisi TEXT, asal_kota TEXT); INSERT INTO pegawai VALUES ('B2', 'Fajar', 'IT', 'Kota Medan')");
  raw.close();
  const s = runImport(readFileSync(file), { actor, commit: true });
  assert.equal(s.format, 'sqlite');
  assert.equal(s.clusters.backoffice.inserted, 1);
});

test('cached transaction stats are refreshed by every write', async () => {
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const call = (method, segments, body) => tx.handle({ method, segments, body, actor, query: new URLSearchParams() });
  const beli = () => call('GET', ['stats']).byAktivitas.find((r) => r.key === 'BELI_EMAS')?.count ?? 0;
  const before = beli();
  assert.equal(beli(), before);
  const user_id = getDb('transactions').prepare('SELECT id FROM transaction_users LIMIT 1').get().id;
  call('POST', ['records'], { user_id, jenis_aktivitas: 'BELI_EMAS', gramasi: 1, nominal: 100 });
  assert.equal(beli(), before + 1);
});

test('nasabah migration and clustering by kota, kecamatan and transaction status', async () => {
  const nasabah = await import('../clusters/handlers/nasabahRepo.js');
  const call = (method, path, body, query = '') => nasabah.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });
  const data = [
    { nama: 'N1', no_telepon: '81300000001', kota: 'Kota Uji', kecamatan: 'Satu', status_transaksi: 'sudah' },
    { nama: 'N2', no_telepon: '081300000002', kota: 'kota uji', kecamatan: 'Satu', status_transaksi: 'belum' },
    { nama: 'N3', no_telepon: '081300000003', kota: 'Kota Uji', kecamatan: 'Dua', jenis_transaksi: 'beli', gram: 5, nominal: 9 },
    { nama: 'N4', no_telepon: '081300000004', kota: 'Kota Uji', kecamatan: 'Dua', status_transaksi: 'mungkin' },
  ];
  const ledger = count('transactions', 'gold_transactions');
  assert.equal(call('POST', 'nasabah/import', { data }).inserted, 3);
  assert.equal(call('GET', 'nasabah', undefined, 'kota=KOTA UJI').total, 0, 'preview writes nothing');
  const done = call('POST', 'nasabah/import', { data, commit: true });
  assert.deepEqual([done.inserted, done.failed], [3, 1]);
  assert.equal(count('transactions', 'gold_transactions'), ledger + 3, 'only HANYA_DAFTAR entries; no ledger trades');

  const [kota] = call('GET', 'nasabah/cluster', undefined, 'kota=kota uji').data;
  assert.deepEqual([kota.total, kota.transaksi, kota.belum_transaksi], [3, 1, 2]);
  assert.equal(call('GET', 'nasabah/cluster', undefined, 'kota=Kota Uji&group_by=kecamatan').data.length, 2);
  const list = call('GET', 'nasabah', undefined, 'kota=Kota Uji&transaksi=ya');
  assert.equal(list.total, 1);
  assert.ok(list.data[0].no_telepon.includes('*'));

  const again = call('POST', 'nasabah/import', { commit: true, data: [{ ...data[1], status_transaksi: 'ya' }] });
  assert.deepEqual([again.inserted, again.updated], [0, 1]);
  assert.ok(verifyAuditChain().valid);
});

test('export round-trips: re-import adds nothing, and masked export hides private data', async () => {
  const { exportData } = await import('../clusters/import/exporter.js');
  const { toCsv } = await import('../shared/csv.js');
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const user_id = getDb('transactions').prepare('SELECT id FROM transaction_users LIMIT 1').get().id;
  tx.createRecord({ user_id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 3, nominal: 7 }, actor, null, { waktu: '2026-03-01T01:02:03.456Z' });

  const tables = ['transaction_users', 'gold_transactions'];
  const before = tables.map((t) => count('transactions', t));
  const full = exportData('semua', { sensitive: true });
  for (const file of [JSON.stringify(full), ...Object.values(full).map(toCsv)]) {
    const r = runImport(Buffer.from(file), { actor, commit: true });
    assert.deepEqual(Object.values(r.clusters).map((c) => c.inserted + c.failed), [0, 0, 0], JSON.stringify(r.errors));
    assert.equal(r.unclassified, 0);
  }
  assert.deepEqual(tables.map((t) => count('transactions', t)), before);

  const masked = JSON.stringify(exportData('semua'));
  assert.ok(!masked.includes('081234567890') && !masked.includes('3201000000000001'));
  assert.equal(toCsv([{ a: '=1+1', b: 'x,y' }]), '﻿a,b\r\n\'=1+1,"x,y"\r\n');
});

test('free customer columns are kept, encrypted, editable and round-trip through export', async () => {
  const nasabah = await import('../clusters/handlers/nasabahRepo.js');
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const { exportData } = await import('../clusters/import/exporter.js');
  const call = (method, path, body, query = '', as = actor) => nasabah.handle({ method, segments: path.split('/'), body, actor: as, query: new URLSearchParams(query) });
  const row = { nama: 'Bebas', no_telepon: '081377700001', kota: 'Kota Bebas', kecamatan: 'Satu', 'Hobi Favorit': 'memancing', NIK: '3200000000000099', __proto_x: '1' };

  call('POST', 'nasabah/import', { commit: true, data: [row] });
  const [{ id, data_tambahan }] = call('GET', 'nasabah', undefined, 'kota=Kota Bebas').data;
  assert.deepEqual(data_tambahan, { hobi_favorit: 'memancing', proto_x: '1' });
  assert.equal(call('GET', `nasabah/${id}`, undefined, 'include_sensitive=1').data.data_tambahan.nik, '3200000000000099');
  assert.ok(!getDb('transactions').prepare('SELECT data_tambahan_enc AS e FROM transaction_users WHERE id = ?').get(id).e.includes('memancing'));

  // Re-import adds new columns only; it never overwrites.
  const again = call('POST', 'nasabah/import', { commit: true, data: [{ ...row, 'Hobi Favorit': 'lain', sumber: 'pameran' }] });
  assert.equal(again.updated, 1);

  const patch = (body) => tx.handle({ method: 'PATCH', segments: ['users', String(id)], body, actor, query: new URLSearchParams() }).data.data_tambahan;
  assert.deepEqual(patch({ data_tambahan: { proto_x: null, catatan: 'VIP' } }), { hobi_favorit: 'memancing', sumber: 'pameran', catatan: 'VIP' });
  assert.throws(() => patch({ data_tambahan: { nama: 'x' } }), /validation failed/);
  assert.throws(() => patch({ data_tambahan: { catatan: 'x'.repeat(501) } }), /validation failed/);

  const find = (sensitive) => exportData('nasabah', { sensitive }).nasabah.find((r) => r.nama === 'Bebas');
  assert.equal(find(false).hobi_favorit, 'memancing');
  assert.equal(find(false).nik, undefined);
  assert.equal(find(true).nik, '3200000000000099');

  const file = runImport(Buffer.from('nama,no_telepon,kota,kecamatan,Warna\nKedua,081377700002,Kota Bebas,Satu,biru\n'), { actor });
  assert.deepEqual([file.extraColumns, file.ignoredColumns], [['warna'], []]);
  assert.ok(verifyAuditChain().valid);
});
