// Ionbit GET /customers -> transaction_users incremental auto-sync + resumable backfill tests.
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
const dir = mkdtempSync(join(tmpdir(), 're-icust-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.IONBIT_ALLOW_LOCAL = '1';
process.env.IONBIT_API_KEY = 'ionbit_cust_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, initDb, closeDb } = await import('../clusters/dbManager.js');
const { blindIndex, decrypt, decryptJson, PURPOSE } = await import('../clusters/cryptoVault.js');
const { insertUsers, buildUser } = await import('../clusters/handlers/transactionRepo.js');
const {
  tryNormalizeIonbitPhone,
  syncIonbitCustomers,
  getIonbitCustomersStatus,
  getIonbitCustomersProgress,
  startIonbitCustomersBackfill,
  stopIonbitCustomersBackfill,
  resetIonbitCustomersCursor,
} = await import('../clusters/sync/ionbitCustomersSync.js');

await initDb();

const seenQueries = [];
const pages = {
  1: [
    { id: 103, name: 'Budi Baru', phone: '+62812-3456-7890', email: 'budi@example.com', gender: 'Laki laki', is_google_maps_reviewed: true, created_at: '2026-12-27T10:00:00+07:00' },
    { id: 102, name: 'Siti Existing Override', phone: '81398765432', email: 'siti@example.com', religion: 'Islam', created_at: '2026-12-27T09:00:00+07:00' },
    { id: 101, name: 'No HP Kosong', phone: '', created_at: '2026-12-27T08:00:00+07:00' },
  ],
  2: [
    { id: 100, name: 'Andi Halaman 2', phone: '6285612345678', gender: 'Laki laki', created_at: '2026-12-26T09:00:00+07:00' },
  ],
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers['x-api-key'] !== 'ionbit_cust_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
  }
  if (u.pathname === '/api/v1/customers') {
    seenQueries.push(u.search);
    const page = Number(u.searchParams.get('page') || 1);
    const items = pages[page] ?? [];
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: items, meta: { current_page: page, last_page: 2, per_page: 3, total: 4 } }));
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

test('tryNormalizeIonbitPhone normalizes valid Indonesian numbers and skips invalid ones', () => {
  assert.equal(tryNormalizeIonbitPhone('0812-3456-7890'), '081234567890');
  assert.equal(tryNormalizeIonbitPhone('+62 813 9876 5432'), '081398765432');
  assert.equal(tryNormalizeIonbitPhone('6285612345678'), '085612345678');
  assert.equal(tryNormalizeIonbitPhone('81234567890'), '081234567890');
  assert.equal(tryNormalizeIonbitPhone(''), null);
  assert.equal(tryNormalizeIonbitPhone('12345'), null);
  assert.equal(tryNormalizeIonbitPhone('abc'), null);
});

test('syncIonbitCustomers encrypts PII, deduplicates, preserves existing rows, and supports resumable backfill', async () => {
  // Seed one existing customer (matching Siti's phone 081398765432) with known region/name.
  const { transaction } = await import('../clusters/dbManager.js');
  await transaction(async () => {
    const built = buildUser({
      nama_user: 'Siti Asli',
      no_telepon: '081398765432',
      provinsi: 'Jawa Barat',
      kota_kabupaten: 'Kota Bandung',
      kecamatan: 'Coblong',
    }, { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null });
    await insertUsers([built.row]);
  }, { ledger: true });

  // 1. Backfill batch 1 capped at maxPages=1 -> inserts Budi, enriches Siti (without overwriting name/region), skips invalid phone.
  const b1 = await syncIonbitCustomers({ mode: 'backfill', maxPages: 1, perPage: 3 }, { delayMs: 0, retryBaseMs: 1 });
  assert.equal(b1.inserted, 1);
  assert.equal(b1.updated, 1);
  assert.equal(b1.existing, 1);
  assert.equal(b1.skippedInvalidPhone, 1);
  assert.equal(b1.hasMore, true);
  assert.equal(b1.nextPage, 2);

  // Verify Siti kept her original name/region while gaining ionbit_customer_id & email.
  const sitiIdx = blindIndex('081398765432', PURPOSE.CUSTOMER_PHONE);
  const siti = await get('SELECT * FROM transaction_users WHERE no_telepon_idx = ?', [sitiIdx]);
  assert.equal(siti.nama_user, 'Siti Asli');
  assert.equal(siti.provinsi, 'Jawa Barat');
  assert.equal(siti.kota_kabupaten, 'Kota Bandung');
  const sitiExtra = decryptJson(siti.data_tambahan_enc, PURPOSE.CUSTOMER_EXTRA);
  assert.equal(sitiExtra.ionbit_customer_id, '102');
  assert.equal(sitiExtra.email, 'siti@example.com');

  // Verify Budi phone is encrypted & masked, and gold_transactions stays untouched.
  const budiIdx = blindIndex('081234567890', PURPOSE.CUSTOMER_PHONE);
  const budi = await get('SELECT * FROM transaction_users WHERE no_telepon_idx = ?', [budiIdx]);
  assert.equal(budi.nama_user, 'Budi Baru');
  assert.equal(budi.provinsi, 'Tidak diketahui');
  assert.equal(decrypt(budi.no_telepon, PURPOSE.CUSTOMER_PHONE), '081234567890');
  assert.match(budi.no_telepon_mask, /\*/);
  assert.equal((await get('SELECT COUNT(*) AS n FROM gold_transactions')).n, 0);

  // 2. Backfill batch 2 resumes cleanly from page 2 -> inserts Andi and completes.
  const b2 = await syncIonbitCustomers({ mode: 'backfill', maxPages: 5, perPage: 3 }, { delayMs: 0, retryBaseMs: 1 });
  assert.equal(b2.startPage, 2);
  assert.equal(b2.inserted, 1);
  assert.equal(b2.hasMore, false);
  assert.equal(b2.totalInDb, 3);

  // 3. Incremental auto mode stops early on page 1 when 0 new customers are found.
  const beforeCalls = seenQueries.length;
  const a1 = await syncIonbitCustomers({ mode: 'auto', maxPages: 5, perPage: 3 }, { delayMs: 0, retryBaseMs: 1 });
  assert.equal(a1.inserted, 0);
  assert.equal(a1.pagesFetched, 1);
  assert.equal(seenQueries.length - beforeCalls, 1);

  const st = await getIonbitCustomersStatus();
  assert.equal(st.totalInDb, 3);
  assert.equal(st.remoteTotal, 4);
  assert.equal(st.autoSync.status, 'ok');
  assert.equal(st.autoSync.lastMaxIonbitId, 103);

  // 4. Reset cursor + auto-backfill start/stop lifecycle.
  await resetIonbitCustomersCursor();
  const abStart = await startIonbitCustomersBackfill({ maxPages: 1, delayMs: 200, restMs: 60_000 });
  assert.equal(abStart.active, true);
  assert.equal(getIonbitCustomersProgress().autoBackfill.active, true);
  const abStop = stopIonbitCustomersBackfill();
  assert.equal(abStop.active, false);
  await new Promise((r) => setTimeout(r, 50));

  const rows = await all('SELECT id FROM transaction_users ORDER BY id');
  assert.equal(rows.length, 3);
});
