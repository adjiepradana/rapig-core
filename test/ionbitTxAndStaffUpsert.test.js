// Ionbit transaction metadata sync (include_type_6=1, low-load resumable batches)
// + API Data Staff karyawan upsert (11 extra fields, encrypted PII, status_kerja -> status_aktif)
// + v9 -> v10 migration.
import http from 'node:http';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTestDatabase } from './pg.js';

const database = await createTestDatabase();
process.env.DATABASE_URL = database.url;
const dir = mkdtempSync(join(tmpdir(), 're-itx-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.IONBIT_ALLOW_LOCAL = '1';
process.env.IONBIT_API_KEY = 'ionbit_tx_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { syncIonbitTransactions, getIonbitTxStatus, getIonbitTxProgress, startAutoBackfill, stopAutoBackfill, fetchIonbitMonthlyTargets, listExpectedMonths, monthDateRange, isWithinHoursWib } = await import('../clusters/sync/ionbitTxSync.js');
const ionbitTxRepo = await import('../clusters/handlers/ionbitTxRepo.js');
const karyawanRepo = await import('../clusters/handlers/karyawanRepo.js');
const { runImport } = await import('../clusters/import/importer.js');

await initDb();

const seenQueries = [];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers['x-api-key'] !== 'ionbit_tx_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
  }
  if (u.pathname === '/api/v1/transactions') {
    seenQueries.push(u.search);
    const page = Number(u.searchParams.get('page') || 1);
    const items = page === 1
      ? [{
          id: 631806,
          transaction_code: '#631806',
          date: '2026-12-20',
          created_at: '2026-12-21T17:33:28+07:00',
          total_transaction: 285000,
          grand_total_transaction: 285000,
          bonus: 5000,
          qty: 1,
          referral_code: 'REF123',
          customer_download_app: true,
          cs_rating: '4.5',
          outlet: { id: 45, name: 'TikTok Shop' },
          customer: { id: 501, name: 'anita_rahayu.df', phone: '081234564484' },
          product: { id: 9, name: 'LM REI 0,1 GRAM', sku: 'LM-01' },
          reference: { id: 9, name: 'TikTok' },
          transaction_type: { id: 6, name: 'Beli' },
          customer_service: { id: 10, name: 'Admin Online' },
        }]
      : [
          {
            id: 631670,
            transaction_code: '#631670',
            date: '2026-12-21',
            total_transaction: 2318000,
            grand_total_transaction: 2318000,
            qty: 1,
            outlet: { id: 44, name: 'Shopee ' },
            customer: { id: 502, name: 'pembeli_shopee', phone: '081398765432' },
            transaction_type: { id: 6, name: 'Beli' },
          },
          {
            id: 628302,
            transaction_code: 'INV-20261217-4829',
            date: '2026-12-17',
            total_transaction: 288000,
            grand_total_transaction: 288000,
            qty: 1,
            outlet: { id: 42, name: 'App REI' },
            customer: { id: 503, name: 'Andres', phone: '085612348187' },
            transaction_type: { id: 6, name: 'Beli' },
          },
        ];
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: items, meta: { current_page: page, last_page: 2, per_page: 1, total: 3 } }));
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.IONBIT_API_BASE_URL = `http://127.0.0.1:${server.address().port}/api/v1`;

after(async () => {
  server.close();
  await closeDb();
  await database.drop();
  rmSync(dir, { recursive: true, force: true });
});

const adminActor = { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null };
const apiKeyActor = { id: 'key:crm', type: 'apikey', role: 'branch_app', cabang: null };
const callTx = (method, path, query = '', actor = adminActor) =>
  ionbitTxRepo.handle({ method, segments: path ? path.split('/').filter(Boolean) : [], query: new URLSearchParams(query), actor });

test('ionbit_transaction_meta sync sends include_type_6=1, resumes gently, masks PII, and filters channels', async () => {
  // Batch 1 capped at maxPages=1 -> partial status with saved nextPage=2.
  const b1 = await syncIonbitTransactions({ range_date: 'this_month', maxPages: 1, perPage: 1 }, { delayMs: 0, retryBaseMs: 1 });
  assert.equal(b1.hasMore, true);
  assert.equal(b1.nextPage, 2);
  assert.match(seenQueries[0], /include_type_6=1/);
  assert.doesNotMatch(seenQueries[0], /include_type_6=true/);

  // Batch 2 resumes automatically from page 2.
  const b2 = await syncIonbitTransactions({ range_date: 'this_month', maxPages: 5, perPage: 1 }, { delayMs: 0, retryBaseMs: 1 });
  assert.equal(b2.startPage, 2);
  assert.equal(b2.hasMore, false);
  assert.equal(b2.totalInDb, 3);

  const st = await getIonbitTxStatus();
  assert.equal(st.status, 'ok');
  assert.equal(st.running, false);
  assert.equal(st.progress?.state, 'done');
  assert.equal(st.progress?.percent, 100);
  assert.equal(st.progress?.etaMs, 0);
  assert.equal(st.progress?.pagesDone, 1);
  assert.equal(typeof b2.elapsedMs, 'number');
  assert.deepEqual(st.byChannel, { app_rei: 1, tiktok_shop: 1, shopee: 1, beli_type_6: 3, jual_type_1: 0 });
  assert.equal(st.countByChannel.online, 3);
  assert.equal(st.countByChannel.offline, 0);
  assert.equal(st.totalNominal, st.nominalByChannel.app_rei + st.nominalByChannel.tiktok_shop + st.nominalByChannel.shopee);
  assert.equal(st.nominalByChannel.online, st.totalNominal);
  assert.equal(st.nominalByChannel.shopee, 2318000);
  assert.equal(st.nominalByChannel.app_rei, 288000);

  // Separate cursor: auto-sync tick must NOT wipe manual backfill cursor.
  await syncIonbitTransactions({ range_date: 'all_time', maxPages: 1, perPage: 1 }, { delayMs: 0, retryBaseMs: 1 });
  const beforeAuto = await getIonbitTxStatus();
  assert.equal(beforeAuto.cursor?.nextPage, 2);
  await syncIonbitTransactions({ mode: 'auto', range_date: 'today', maxPages: 5, perPage: 1, restart: true }, { delayMs: 0, retryBaseMs: 1 });
  const afterAuto = await getIonbitTxStatus();
  assert.equal(afterAuto.cursor?.nextPage, 2);
  assert.equal(afterAuto.autoSync.status, 'ok');
  assert.equal(getIonbitTxProgress().running, false);
  assert.equal(isWithinHoursWib(''), true);
  assert.equal(isWithinHoursWib('22-06', new Date('2026-12-22T16:00:00Z')), true);  // 23:00 WIB
  assert.equal(isWithinHoursWib('22-06', new Date('2026-12-22T06:00:00Z')), false); // 13:00 WIB

  // Auto-backfill starts cleanly, exposes state in getIonbitTxProgress(), and stops gracefully.
  const abStart = await startAutoBackfill({ maxPages: 1, delayMs: 200, restMs: 60_000 });
  assert.equal(abStart.active, true);
  assert.equal(getIonbitTxProgress().autoBackfill.active, true);
  const abStop = stopAutoBackfill();
  assert.equal(abStop.active, false);
  await new Promise((r) => setTimeout(r, 50));

  // Monthly coverage helpers & cached target refresh (Jul 2024..current).
  assert.deepEqual(monthDateRange('2026-02'), { start_date: '2026-02-01', end_date: '2026-02-28' });
  const expected = listExpectedMonths('2024-07', '2026-12');
  assert.equal(expected.length, 30);
  assert.equal(expected[0], '2026-12');
  assert.equal(expected.at(-1), '2024-07');
  const tgt = await fetchIonbitMonthlyTargets({ force: true });
  assert.ok(tgt.total > 0);
  const covStatus = await getIonbitTxStatus();
  assert.ok(covStatus.coverage.months.length >= 30);
  assert.equal(covStatus.coverage.remoteTotal, tgt.total);
  const dec = covStatus.coverage.months.find((m) => m.ym === '2026-12');
  assert.equal(dec.count, 3);
  assert.equal(dec.target, 3);
  assert.equal(dec.status, 'full');
  const nov = covStatus.coverage.months.find((m) => m.ym === '2026-11');
  assert.equal(nov.count, 0);
  assert.equal(nov.status, 'empty');

  // Smart mode picks an incomplete month automatically (skips full 2026-12) and stops safely.
  const smartStart = await startAutoBackfill({ mode: 'smart', maxPages: 1, delayMs: 200, restMs: 60_000 });
  assert.equal(smartStart.active, true);
  assert.equal(smartStart.mode, 'smart');
  assert.notEqual(smartStart.currentYm, '2026-12');
  stopAutoBackfill();
  await new Promise((r) => setTimeout(r, 50));

  // Channel filters & PII masking.
  const online = await callTx('GET', '', 'channel=online', apiKeyActor);
  assert.equal(online.total, 3);
  assert.match(online.data[0].customer.phone, /\*/);
  await assert.rejects(() => callTx('GET', '', 'include_sensitive=1', apiKeyActor), { status: 403 });

  const tiktok = await callTx('GET', '', 'channel=tiktok_shop&include_sensitive=1', adminActor);
  assert.equal(tiktok.total, 1);
  assert.equal(tiktok.data[0].customer.phone, '081234564484');
  assert.equal(tiktok.data[0].bonus, 5000);
  assert.equal(tiktok.data[0].referral_code, 'REF123');
  assert.equal(tiktok.data[0].cs_rating, 4.5);

  const stats = await callTx('GET', 'stats', '', apiKeyActor);
  assert.equal(stats.total, 3);
  assert.equal(stats.byChannel.length, 3);
  assert.equal(stats.avg_rating, 4.5);
});

test('API Staff import upserts existing NIP and stores all 11 extra fields (PII encrypted)', async () => {
  const staff1 = [{
    nip: 'RE-9001',
    nama: 'Siti Rahma',
    cabang: 'Bali',
    provinsi: 'Bali',
    perusahaan: 'PT Raja Emas Indonesia',
    sub_divisi: 'Frontliner',
    posisi_jabatan: 'Customer Service',
    tanggal_masuk: '2024-01-15',
    masa_kerja: '2 tahun',
    status_kerja: 'Tetap',
    pendidikan_terakhir: 'S1',
    gender: 'Perempuan',
    tempat_lahir: 'Denpasar',
    tanggal_lahir: '1996-05-10',
    usia: '30',
    alamat: 'Jl. Merdeka 1',
    kode_pos: '80111',
    no_hp: '081234567890',
    email: 'siti@rajaemas.id',
    ptkp: 'TK/0',
  }];
  const r1 = await runImport(Buffer.from(JSON.stringify(staff1)), { commit: true, actor: adminActor, target: 'karyawan' });
  assert.equal(r1.clusters.karyawan.inserted, 1);

  // Re-import identical data -> skipped.
  const r2 = await runImport(Buffer.from(JSON.stringify(staff1)), { commit: true, actor: adminActor, target: 'karyawan' });
  assert.equal(r2.clusters.karyawan.skipped, 1);
  assert.equal(r2.clusters.karyawan.updated, 0);

  // Update jabatan, email, and resign status -> upserts cleanly without wiping existing fields.
  const staff2 = [{
    nip: 'RE-9001',
    nama: 'Siti Rahma',
    cabang: 'Bali',
    sub_divisi: 'Frontliner',
    posisi_jabatan: 'Kepala Toko',
    status_kerja: 'Resign',
    email: 'siti.new@rajaemas.id',
  }];
  const r3 = await runImport(Buffer.from(JSON.stringify(staff2)), { commit: true, actor: adminActor, target: 'karyawan' });
  assert.equal(r3.clusters.karyawan.updated, 1);

  const raw = await get("SELECT * FROM karyawan WHERE nip = 'RE-9001'");
  assert.equal(raw.jabatan, 'Kepala Toko');
  assert.equal(raw.status_aktif, 0);
  assert.equal(raw.profil_json.tanggal_masuk, '2024-01-15');
  assert.equal(raw.profil_json.status_kerja, 'Resign');
  assert.equal(raw.profil_json.kode_pos, '80111');
  assert.ok(!raw.data_sensitif_enc.includes('siti.new@rajaemas.id'));
  assert.ok(!raw.data_sensitif_enc.includes('TK/0'));

  const detail = await karyawanRepo.handle({
    method: 'GET',
    segments: ['employees', String(raw.id)],
    query: new URLSearchParams('include_sensitive=1'),
    actor: adminActor,
  });
  assert.equal(detail.data.data_sensitif.email, 'siti.new@rajaemas.id');
  assert.equal(detail.data.data_sensitif.tempat_lahir, 'Denpasar');
  assert.equal(detail.data.data_sensitif.tanggal_lahir, '1996-05-10');
  assert.equal(detail.data.data_sensitif.ptkp, 'TK/0');
  assert.equal(detail.data.data_sensitif.alamat, 'Jl. Merdeka 1');
});

test('v9 database upgrades cleanly to v10 adding ionbit_transaction_meta and karyawan.profil_json', async () => {
  await run('DROP TABLE ionbit_transaction_meta');
  await run('ALTER TABLE karyawan DROP COLUMN profil_json');
  await run('UPDATE skema SET versi = 9');
  await initDb();
  assert.equal(SCHEMA_VERSION, 14);
  assert.equal((await get('SELECT versi FROM skema')).versi, 14);
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'ionbit_transaction_meta'");
  assert.equal(tables.length, 1);
  const cols = await all("SELECT column_name FROM information_schema.columns WHERE table_name = 'karyawan' AND column_name = 'profil_json'");
  assert.equal(cols.length, 1);
});
