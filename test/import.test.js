// Bulk import against isolated PostgreSQL test schemas (skipped unless TEST_DATABASE_URL or DATABASE_URL is set).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const dir = mkdtempSync(join(tmpdir(), 're-test-'));
const prefix = `test_imp_${randomBytes(4).toString('hex')}_`;
process.env.RAPIG_DATA_DIR = dir;
process.env.RAPIG_PG_SCHEMA_PREFIX = prefix;
process.env.RAPIG_MASTER_KEY ??= randomBytes(32).toString('hex');
process.env.RAPIG_JWT_SECRET ??= randomBytes(32).toString('hex');
process.env.RAPIG_INTERNAL_TOKEN ??= randomBytes(32).toString('hex');
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { runImport } = await import('../clusters/import/importer.js');
const { parseCsv } = await import('../clusters/import/parsers.js');
const { parseRupiah, parseWaktu } = await import('../clusters/import/classify.js');
const { initAll, getDb, getPool, closeAll, schemaOf, DB_NAMES } = await import('../clusters/dbManager.js');
const { verifyAuditChain } = await import('../clusters/handlers/transactionRepo.js');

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
const actor = { id: 'test', type: 'dashboard', role: 'admin', cabang: null };
const tbl = (db, table) => `"${schemaOf(db)}".${table}`;
const count = async (db, table) => (await getDb(db).one(`SELECT COUNT(*) AS n FROM ${tbl(db, table)}`)).n;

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

test('preview writes nothing; commit clusters rows; re-upload adds nothing', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const preview = await runImport(Buffer.from(CSV), { actor });
  assert.equal(await count('frontoffice', 'frontoffice_employees'), 0);
  assert.equal(await count('transactions', 'gold_transactions'), 0);

  const done = await runImport(Buffer.from(CSV), { actor, commit: true });
  for (const r of [preview, done]) {
    assert.deepEqual(Object.values(r.clusters).map((c) => c.inserted), [1, 1, 2]);
    assert.equal(r.unclassified, 2);
  }
  assert.equal(await count('transactions', 'transaction_users'), 1);
  assert.equal(await count('transactions', 'gold_transactions'), 3);
  assert.ok(!(await getDb('backoffice').one(`SELECT data_sensitif_enc AS e FROM ${tbl('backoffice', 'backoffice_employees')}`)).e.includes('3201'));
  assert.ok((await verifyAuditChain()).valid);

  const again = await runImport(Buffer.from(CSV), { actor, commit: true });
  assert.deepEqual(Object.values(again.clusters).map((c) => c.inserted), [0, 0, 0]);
  assert.equal(await count('transactions', 'gold_transactions'), 3);
});

test('json and sqlite sources; invalid row is rolled back alone', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const json = { karyawan: [{ nip: 'F2', nama: 'A', jabatan: 'Staf Gudang', cabang: 'Toko A' }], nasabah: [{ nama: 'B', no_telepon: '081211112222', provinsi: 'Bali', kota: 'Kota Denpasar', kecamatan: 'X', jenis_transaksi: 'beli', gram: -1, nominal: 5, tanggal: '2026-01-01' }] };
  const r = await runImport(Buffer.from(JSON.stringify(json)), { actor, commit: true });
  assert.equal(r.clusters.frontoffice.failed, 1);
  assert.equal(r.clusters.transactions.failed, 1);
  assert.equal(await count('transactions', 'transaction_users'), 1);

  const file = join(dir, 'raw.db');
  const raw = new DatabaseSync(file);
  raw.exec("CREATE TABLE pegawai (nip TEXT, nama TEXT, divisi TEXT, asal_kota TEXT); INSERT INTO pegawai VALUES ('B2', 'Fajar', 'IT', 'Kota Medan')");
  raw.close();
  const { readFileSync } = await import('node:fs');
  const s = await runImport(readFileSync(file), { actor, commit: true });
  assert.equal(s.format, 'sqlite');
  assert.equal(s.clusters.backoffice.inserted, 1);
});

test('cached transaction stats are refreshed by every write', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const call = (method, segments, body) => tx.handle({ method, segments, body, actor, query: new URLSearchParams() });
  const beli = async () => (await call('GET', ['stats'])).byAktivitas.find((r) => r.key === 'BELI_EMAS')?.count ?? 0;
  const before = await beli();
  const user_id = (await getDb('transactions').one(`SELECT id FROM ${tbl('transactions', 'transaction_users')} LIMIT 1`)).id;
  await call('POST', ['records'], { user_id, jenis_aktivitas: 'BELI_EMAS', gramasi: 1, nominal: 100 });
  assert.equal(await beli(), before + 1);
});

test('nasabah migration and clustering by kota, kecamatan and transaction status', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const nasabah = await import('../clusters/handlers/nasabahRepo.js');
  const call = (method, path, body, query = '') => nasabah.handle({ method, segments: path.split('/'), body, actor, query: new URLSearchParams(query) });
  const data = [
    { nama: 'N1', no_telepon: '81300000001', kota: 'Kota Uji', kecamatan: 'Satu', status_transaksi: 'sudah' },
    { nama: 'N2', no_telepon: '081300000002', kota: 'kota uji', kecamatan: 'Satu', status_transaksi: 'belum' },
    { nama: 'N3', no_telepon: '081300000003', kota: 'Kota Uji', kecamatan: 'Dua', jenis_transaksi: 'beli', gram: 5, nominal: 9 },
    { nama: 'N4', no_telepon: '081300000004', kota: 'Kota Uji', kecamatan: 'Dua', status_transaksi: 'mungkin' },
  ];
  const ledger = await count('transactions', 'gold_transactions');
  assert.equal((await call('POST', 'nasabah/import', { data })).inserted, 3);
  assert.equal((await call('GET', 'nasabah', undefined, 'kota=KOTA UJI')).total, 0);
  const done = await call('POST', 'nasabah/import', { data, commit: true });
  assert.deepEqual([done.inserted, done.failed], [3, 1]);
  assert.equal(await count('transactions', 'gold_transactions'), ledger + 3);

  const [kota] = (await call('GET', 'nasabah/cluster', undefined, 'kota=kota uji')).data;
  assert.deepEqual([kota.total, kota.transaksi, kota.belum_transaksi], [3, 1, 2]);
  assert.equal((await call('GET', 'nasabah/cluster', undefined, 'kota=Kota Uji&group_by=kecamatan')).data.length, 2);
  const list = await call('GET', 'nasabah', undefined, 'kota=Kota Uji&transaksi=ya');
  assert.equal(list.total, 1);
  assert.ok(list.data[0].no_telepon.includes('*'));

  const again = await call('POST', 'nasabah/import', { commit: true, data: [{ ...data[1], status_transaksi: 'ya' }] });
  assert.deepEqual([again.inserted, again.updated], [0, 1]);
  assert.ok((await verifyAuditChain()).valid);
});

test('export round-trips: re-import adds nothing, and masked export hides private data', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const { exportData } = await import('../clusters/import/exporter.js');
  const { toCsv } = await import('../shared/csv.js');
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const user_id = (await getDb('transactions').one(`SELECT id FROM ${tbl('transactions', 'transaction_users')} LIMIT 1`)).id;
  await tx.createRecord({ user_id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 3, nominal: 7 }, actor, null, { waktu: '2026-03-01T01:02:03.456Z' });

  const tables = ['transaction_users', 'gold_transactions'];
  const before = await Promise.all(tables.map((tb) => count('transactions', tb)));
  const full = await exportData('semua', { sensitive: true });
  for (const file of [JSON.stringify(full), ...Object.values(full).map(toCsv)]) {
    const r = await runImport(Buffer.from(file), { actor, commit: true });
    assert.deepEqual(Object.values(r.clusters).map((c) => c.inserted + c.failed), [0, 0, 0], JSON.stringify(r.errors));
    assert.equal(r.unclassified, 0);
  }
  assert.deepEqual(await Promise.all(tables.map((tb) => count('transactions', tb))), before);

  const masked = JSON.stringify(await exportData('semua'));
  assert.ok(!masked.includes('081234567890') && !masked.includes('3201000000000001'));
  assert.equal(toCsv([{ a: '=1+1', b: 'x,y' }]), '﻿a,b\r\n\'=1+1,"x,y"\r\n');
});

test('free customer columns are kept, encrypted, editable and round-trip through export', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const nasabah = await import('../clusters/handlers/nasabahRepo.js');
  const tx = await import('../clusters/handlers/transactionRepo.js');
  const { exportData } = await import('../clusters/import/exporter.js');
  const call = (method, path, body, query = '', as = actor) => nasabah.handle({ method, segments: path.split('/'), body, actor: as, query: new URLSearchParams(query) });
  const row = { nama: 'Bebas', no_telepon: '081377700001', kota: 'Kota Bebas', kecamatan: 'Satu', 'Hobi Favorit': 'memancing', NIK: '3200000000000099', __proto_x: '1' };

  await call('POST', 'nasabah/import', { commit: true, data: [row] });
  const [{ id, data_tambahan }] = (await call('GET', 'nasabah', undefined, 'kota=Kota Bebas')).data;
  assert.deepEqual(data_tambahan, { hobi_favorit: 'memancing', proto_x: '1' });
  assert.equal((await call('GET', `nasabah/${id}`, undefined, 'include_sensitive=1')).data.data_tambahan.nik, '3200000000000099');
  assert.ok(!(await getDb('transactions').one(`SELECT data_tambahan_enc AS e FROM ${tbl('transactions', 'transaction_users')} WHERE id = $1`, [id])).e.includes('memancing'));

  const again = await call('POST', 'nasabah/import', { commit: true, data: [{ ...row, 'Hobi Favorit': 'lain', sumber: 'pameran' }] });
  assert.equal(again.updated, 1);

  const patch = async (body) => (await tx.handle({ method: 'PATCH', segments: ['users', String(id)], body, actor, query: new URLSearchParams() })).data.data_tambahan;
  assert.deepEqual(await patch({ data_tambahan: { proto_x: null, catatan: 'VIP' } }), { hobi_favorit: 'memancing', sumber: 'pameran', catatan: 'VIP' });
  await assert.rejects(patch({ data_tambahan: { nama: 'x' } }), /validation failed/);
  await assert.rejects(patch({ data_tambahan: { catatan: 'x'.repeat(501) } }), /validation failed/);

  const find = async (sensitive) => (await exportData('nasabah', { sensitive })).nasabah.find((r) => r.nama === 'Bebas');
  assert.equal((await find(false)).hobi_favorit, 'memancing');
  assert.equal((await find(false)).nik, undefined);
  assert.equal((await find(true)).nik, '3200000000000099');

  const file = await runImport(Buffer.from('nama,no_telepon,kota,kecamatan,Warna\nKedua,081377700002,Kota Bebas,Satu,biru\n'), { actor });
  assert.deepEqual([file.extraColumns, file.ignoredColumns], [['warna'], []]);
  assert.ok((await verifyAuditChain()).valid);
});

test('every file format is read into the same rows', async (t) => {
  const { parseUpload } = await import('../clusters/import/parsers.js');
  const { gzipSync, deflateRawSync } = await import('node:zlib');
  const read = (data) => parseUpload(Buffer.from(data));
  const want = { nama: "Ana'1", no_telepon: '081355500001' };
  const check = (data, format) => {
    const out = read(data);
    assert.equal(out.format, format);
    assert.deepEqual(out.rows.map((r) => r.record), [want]);
  };

  check('{"nama":"Ana\'1","no_telepon":"081355500001"}\n', 'json');
  check('[{"nama":"Ana\'1","no_telepon":"081355500001"}]', 'json');
  check('<?xml version="1.0"?><root><data><row><nama>Ana&apos;1</nama><no_telepon>081355500001</no_telepon></row></data></root>', 'xml');
  check("-- MySQL dump\nCREATE TABLE `n` (`nama` text, `no_telepon` text, PRIMARY KEY (`nama`));\nINSERT INTO `n` VALUES ('Ana\\'1','081355500001');", 'sql');
  check("INSERT INTO public.n (nama, no_telepon) VALUES ('Ana''1', '081355500001');", 'sql');
  check("CREATE TABLE n (nama text, no_telepon text);\nCOPY public.n (nama, no_telepon) FROM stdin;\nAna'1\t081355500001\n\\.\n", 'sql');
  check(gzipSync("nama,no_telepon\nAna'1,081355500001\n"), 'csv');
  assert.deepEqual(read('[{"pelanggan":{"nama":"B"}}]').rows[0].record, { pelanggan_nama: 'B' });

  const zip = (files) => {
    const locals = [];
    const central = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
      const data = deflateRawSync(Buffer.from(content));
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(name.length, 26);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(data.length, 20); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
      locals.push(local, Buffer.from(name), data);
      central.push(entry, Buffer.from(name));
      offset += 30 + name.length + data.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, ...central, end]);
  };
  const xlsx = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/sharedStrings.xml': '<sst><si><t>nama</t></si><si><t>tanggal</t></si><si><r><t>An</t></r><r><t>a</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>hp</t></is></c></row>'
      + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>46027</v></c><c r="C2"><v>81355500001</v></c></row></sheetData></worksheet>',
  });
  assert.deepEqual(read(xlsx).rows[0].record, { nama: 'Ana', tanggal: '2026-01-05', hp: '81355500001' });

  if (skipIfNoPg()) return;
  const mapped = await runImport(Buffer.from('cust,ponsel,wil,kec,sampah\nPeta,081355500002,Kota Peta,Satu,x\n'),
    { actor, mapping: { cust: 'nama', ponsel: 'no_telepon', wil: 'kota', sampah: '-' } });
  assert.deepEqual([mapped.clusters.transactions.inserted, mapped.extraColumns], [1, []]);
});

test('API pull follows pages and refuses local or foreign targets', async () => {
  const http = await import('node:http');
  const { pullApi } = await import('../dashboard/apiPull.js');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.headers.authorization !== 'Bearer t') return res.writeHead(401).end();
    const page = Number(url.searchParams.get('page') ?? 1);
    if (url.pathname === '/away') return res.end(JSON.stringify({ data: [{ n: 1 }], next: 'http://example.com/x' }));
    if (url.pathname === '/linked') return res.end(JSON.stringify({ data: [{ n: page }], next: page < 3 ? `/linked?page=${page + 1}` : null }));
    if (url.pathname === '/offset') {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 2);
      const rows = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }];
      return res.end(JSON.stringify({ total: rows.length, limit, offset, data: rows.slice(offset, offset + limit) }));
    }
    return res.end(JSON.stringify({ result: { list: page < 3 ? [{ n: page }] : [] } }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer t' };
  try {
    await assert.rejects(pullApi({ url: `${base}/linked`, headers }), /lokal/);
    await assert.rejects(pullApi({ url: `http://localhost:${server.address().port}/linked`, headers }), /lokal/);
    await assert.rejects(pullApi({ url: 'http://8.8.8.8/' }), /https/);
    process.env.RAPIG_PULL_ALLOW_LOCAL = '1';
    const rows = async (options) => JSON.parse((await pullApi({ headers, ...options })).buffer);
    assert.deepEqual(await rows({ url: `${base}/linked` }), [{ n: 1 }, { n: 2 }, { n: 3 }]);
    assert.deepEqual(await rows({ url: `${base}/offset` }), [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    assert.deepEqual(await rows({ url: `${base}/paged`, path: 'result.list', pageParam: 'page' }), [{ n: 1 }, { n: 2 }]);
    await assert.rejects(pullApi({ url: `${base}/away`, headers }), /server lain/);
    await assert.rejects(pullApi({ url: `${base}/linked` }), /401/);
  } finally {
    delete process.env.RAPIG_PULL_ALLOW_LOCAL;
    server.close();
  }
});

test('jabatan and divisi are stored as the imported data names them', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const csv = 'NIP;Nama;Jabatan;Cabang;Provinsi;Kota;Kecamatan;Asal Kota\n'
    + 'J1;Ani;Supervisor Gerai;Toko B;Bali;Kota Denpasar;Kuta;\n'
    + 'J2;Bima;Staf Pajak;;;;;Kota Bogor\n';
  const r = await runImport(Buffer.from(csv), { actor, commit: true });
  assert.equal(r.clusters.frontoffice.inserted, 1);
  assert.equal(r.clusters.backoffice.inserted, 1);
  assert.equal((await getDb('frontoffice').one(`SELECT jenis_pekerjaan AS j FROM ${tbl('frontoffice', 'frontoffice_employees')} WHERE nip = 'J1'`)).j, 'Supervisor Gerai');
  assert.equal((await getDb('backoffice').one(`SELECT divisi AS d FROM ${tbl('backoffice', 'backoffice_employees')} WHERE nip = 'J2'`)).d, 'Staf Pajak');
});

test('external employee API schema (perusahaan, sub_divisi, posisi_jabatan, kategori_jabatan) splits frontoffice and backoffice cleanly', async (t) => {
  if (skipIfNoPg()) return t.skip(skipIfNoPg());
  const payload = {
    total: 3,
    limit: 100,
    offset: 0,
    data: [
      { nip: 'EMA.0821001', nama: 'Bunga Claudia Laura', cabang: 'Sunter', perusahaan: 'PT Raja Emas Indonesia', sub_divisi: 'Frontliner', posisi_jabatan: 'Head', kategori_jabatan: 'Head Store', updated_at: '2026-12-09T02:00:00Z' },
      { nip: 'EMA.0121001', nama: 'Ayu Yuliani', cabang: 'Finance', perusahaan: 'PT Emas Murni Asli', sub_divisi: '', posisi_jabatan: 'Manager (MG)', kategori_jabatan: 'Manager (MG)', updated_at: '2026-12-13T14:31:24.359686Z' },
      { nip: 'EMA.0121002', nama: 'Meika Damayanti', cabang: 'HRGA', perusahaan: 'PT Emas Murni Asli', sub_divisi: 'Admin Finance', posisi_jabatan: 'Leader Area', kategori_jabatan: 'Leader Area', updated_at: '2026-12-13T14:31:24.359686Z' },
    ],
  };
  const r = await runImport(Buffer.from(JSON.stringify(payload)), { actor, commit: true });
  assert.equal(r.clusters.frontoffice.inserted, 1);
  assert.equal(r.clusters.backoffice.inserted, 2);
  assert.equal(r.clusters.frontoffice.failed, 0);
  assert.equal(r.clusters.backoffice.failed, 0);
  assert.equal(r.unclassified, 0);
  assert.deepEqual(r.ignoredColumns, []);
  const fo = await getDb('frontoffice').one(`SELECT * FROM ${tbl('frontoffice', 'frontoffice_employees')} WHERE nip = 'EMA.0821001'`);
  assert.equal(fo.jenis_pekerjaan, 'Head');
  assert.equal(fo.cabang_toko, 'Sunter');
  assert.equal(fo.perusahaan, 'PT Raja Emas Indonesia');
  assert.equal(fo.sub_divisi, 'Frontliner');
  assert.equal(fo.kategori_jabatan, 'Head Store');
  assert.equal(fo.provinsi, 'Tidak diketahui');
  const bo1 = await getDb('backoffice').one(`SELECT * FROM ${tbl('backoffice', 'backoffice_employees')} WHERE nip = 'EMA.0121001'`);
  assert.equal(bo1.divisi, 'Finance');
  assert.equal(bo1.jabatan, 'Manager (MG)');
  assert.equal(bo1.perusahaan, 'PT Emas Murni Asli');
  assert.equal(bo1.asal_kota_kabupaten, 'Tidak diketahui');
  const bo2 = await getDb('backoffice').one(`SELECT * FROM ${tbl('backoffice', 'backoffice_employees')} WHERE nip = 'EMA.0121002'`);
  assert.equal(bo2.divisi, 'Admin Finance');
  assert.equal(bo2.jabatan, 'Leader Area');
});

test('jabatan: known types decide the cluster and keep their spelling; unknown ones become new types', () => {
  const seed = { karyawan: [
    { nip: 'T1', nama: 'A', jabatan: 'Penaksir Emas', cabang: 'Toko T', provinsi: 'Bali', kota: 'Kota T', kecamatan: 'T' },
    { nip: 'T2', nama: 'B', divisi: 'Pengadaan', asal_kota: 'Kota Bogor' },
  ] };
  const first = runImport(Buffer.from(JSON.stringify(seed)), { actor, commit: true });
  assert.deepEqual(first.newTypes, { frontoffice: ['Penaksir Emas'], backoffice: ['Pengadaan'] });

  const rows = { karyawan: [
    // known backoffice type, although the row has a kecamatan (would otherwise mean frontoffice)
    { nip: 'T3', nama: 'C', jabatan: 'PENGADAAN', kota: 'Kota Bogor', kecamatan: 'Bogor Tengah' },
    // known frontoffice type, other spelling
    { nip: 'T4', nama: 'D', jabatan: 'penaksir  emas', cabang: 'Toko T', provinsi: 'Bali', kota: 'Kota T', kecamatan: 'T' },
    // unknown: placed by columns and added as a new type; the next row reuses it
    { nip: 'T5', nama: 'E', jabatan: 'Satpam', cabang: 'Toko T', provinsi: 'Bali', kota: 'Kota T', kecamatan: 'T' },
    { nip: 'T6', nama: 'F', jabatan: 'SATPAM', cabang: 'Toko T', provinsi: 'Bali', kota: 'Kota T', kecamatan: 'T' },
  ] };
  const r = runImport(Buffer.from(JSON.stringify(rows)), { actor, commit: true });
  assert.deepEqual(r.errors, []);
  assert.deepEqual([r.clusters.frontoffice.inserted, r.clusters.backoffice.inserted], [3, 1]);
  assert.deepEqual(r.newTypes, { frontoffice: ['Satpam'], backoffice: [] });
  const jabatan = (nip) => getDb('frontoffice').prepare('SELECT jenis_pekerjaan AS j FROM frontoffice_employees WHERE nip = ?').get(nip)?.j;
  assert.deepEqual(['T4', 'T5', 'T6'].map(jabatan), ['Penaksir Emas', 'Satpam', 'Satpam']);
  assert.equal(getDb('backoffice').prepare("SELECT divisi FROM backoffice_employees WHERE nip = 'T3'").get().divisi, 'Pengadaan');
});
