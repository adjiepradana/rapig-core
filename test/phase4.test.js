// Fase 4: products importer/API, compatibility v1 endpoints (section 5.5, fail-closed),
// combined analytics (Ionbit + Monitoring CS with branch_cutoffs), scheduler safety, and v6 -> v7 migration.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTestDatabase } from './pg.js';

const database = await createTestDatabase();
process.env.DATABASE_URL = database.url;
const dir = mkdtempSync(join(tmpdir(), 're-p4-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.MONITORING_CS_SYNC_ENABLED = '0';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { runImport } = await import('../clusters/import/importer.js');
const { startMoncsScheduler, upsertCutoff } = await import('../clusters/sync/moncsSync.js');
const productsRepo = await import('../clusters/handlers/productsRepo.js');
const outletsRepo = await import('../clusters/handlers/outletsRepo.js');
const csRepo = await import('../clusters/handlers/customerServicesRepo.js');
const compatV1 = await import('../clusters/handlers/compatV1Repo.js');
const moncsRepo = await import('../clusters/handlers/monitoringCsRepo.js');
const txRepo = await import('../clusters/handlers/transactionRepo.js');

await initDb();
after(async () => {
  await closeDb();
  await database.drop();
  rmSync(dir, { recursive: true, force: true });
});

const adminActor = { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null };
const apiKeyActor = { id: 'key:crm', type: 'apikey', role: 'branch_app', cabang: null };
const call = (repo, method, path, body = undefined, query = '', actor = adminActor) =>
  repo.handle({ method, segments: path ? path.split('/').filter(Boolean) : [], body, query: new URLSearchParams(query), actor });

test('products importer (idempotent upsert), filters, and read-only API key access', async () => {
  const payload = [
    {
      id: 7,
      name: 'Emas Antam 5gr',
      sku: 'ANT-5',
      stocks: 12,
      referral_rate: '0.5',
      points_rate: '1',
      category: { id: 2, name: 'Logam Mulia' },
      outlet: { id: 12, name: 'Outlet - Pusat' },
      description: 'LM 5 gram',
      created_at: '2024-05-01T00:00:00+07:00',
    },
    {
      id: 8,
      name: 'Emas Antam 1gr',
      sku: 'ANT-1',
      stocks: 0,
      category: { id: 2, name: 'Logam Mulia' },
      outlet: { id: 12, name: 'Outlet - Pusat' },
    },
  ];
  const r1 = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'products', commit: true });
  assert.equal(r1.clusters.products.inserted, 2);

  const r2 = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'products', commit: true });
  assert.equal(r2.clusters.products.skipped, 2);

  payload[0].stocks = 20;
  const r3 = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'products', commit: true });
  assert.equal(r3.clusters.products.updated, 1);

  const filtered = await call(productsRepo, 'GET', '', undefined, 'min_stocks=1&category_id=2&outlet_id=12&sku=ANT-5', apiKeyActor);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.data[0].stocks, 20);
  assert.deepEqual(filtered.data[0].category, { id: 2, name: 'Logam Mulia' });

  const st = await call(productsRepo, 'GET', 'stats', undefined, '', apiKeyActor);
  assert.equal(st.total, 2);
  assert.equal(st.outOfStock, 1);

  await assert.rejects(() => call(productsRepo, 'POST', '', { name: 'Hack' }, '', apiKeyActor), { status: 403 });
});

test('compatibility v1 endpoints follow section 5.5 and fail-closed on empty/non-numeric IDs', async () => {
  // Empty -> 503 fail-closed.
  await assert.rejects(() => call(compatV1, 'GET', 'outlets', undefined, 'per_page=200&page=1'), { status: 503 });
  await assert.rejects(() => call(compatV1, 'GET', 'customer-services', undefined, 'per_page=200&page=1'), { status: 503 });

  await call(outletsRepo, 'POST', '', { external_id: '20', name: 'Outlet B', phone: '022', city: { id: 3273, name: 'BANDUNG' }, province: 'JAWA BARAT' });
  await call(outletsRepo, 'POST', '', { external_id: '12', name: 'Outlet A', phone: '021', city: { id: 3171, name: 'JAKARTA' }, province: 'DKI JAKARTA' });
  await call(csRepo, 'POST', '', { external_id: '345', name: 'CS SATU', email: 'cs1@example.com', outlet: { id: 12, name: 'Outlet A' } });
  await call(csRepo, 'POST', '', { external_id: '346', name: 'CS DUA', email: 'cs2@example.com', outlet: { id: 20, name: 'Outlet B' } });

  const o = await call(compatV1, 'GET', 'outlets', undefined, 'per_page=1&page=1');
  assert.equal(o.success, true);
  assert.deepEqual(o.meta, { current_page: 1, last_page: 2, per_page: 1, total: 2 });
  assert.equal(o.data[0].id, 12); // ordered deterministically by external_id::bigint ASC

  const c = await call(compatV1, 'GET', 'customer-services', undefined, 'per_page=200&page=1');
  assert.equal(c.success, true);
  assert.equal(c.data.length, 2);
  assert.equal(c.data[0].id, 345);
  assert.deepEqual(c.data[0].outlet, { id: 12, name: 'Outlet A' });

  // Non-numeric external_id triggers fail-closed 503.
  await call(csRepo, 'POST', '', { external_id: 'NON_NUMERIC', name: 'CS BAD' });
  await assert.rejects(() => call(compatV1, 'GET', 'customer-services'), { status: 503 });
  await run("DELETE FROM customer_services WHERE external_id = 'NON_NUMERIC'");
});

test('combined analytics applies branch_cutoffs to avoid double-counting and separates jual vs beli', async () => {
  // Seed Ionbit customer & transactions at Outlet A (pre-cutoff & post-cutoff overlap).
  const u = await call(txRepo, 'POST', 'users', {
    nama_user: 'Dewi', no_telepon: '081234567890', provinsi: 'DKI Jakarta', kota_kabupaten: 'Jakarta Pusat', kecamatan: 'Gambir', cabang_toko: 'Outlet A',
  });
  await run(
    "INSERT INTO gold_transactions (id, user_id, jenis_aktivitas, gramasi, nominal, waktu_transaksi) VALUES (10, ?, 'JUAL_EMAS', 1, 1000000, '2026-11-20T05:00:00.000Z')",
    [u.body.data.id],
  );
  await run(
    "INSERT INTO gold_transactions (id, user_id, jenis_aktivitas, gramasi, nominal, waktu_transaksi) VALUES (11, ?, 'JUAL_EMAS', 1, 999999, '2026-12-05T05:00:00.000Z')",
    [u.body.data.id],
  );
  // Monitoring CS visits at crm_outlet_id=12: pre-cutoff overlap, post-cutoff jual, post-cutoff beli, invalidated.
  await run(`INSERT INTO moncs_visits (id, crm_outlet_id, branch_json, transaction_type, outcome, nota_total, moncs_created_at) VALUES
    ('v-pre', '12', '{"name":"Outlet A"}', 'jual', 'sold', 555555, '2026-11-25T05:00:00.000Z'),
    ('v-jual', '12', '{"name":"Outlet A"}', 'jual', 'sold', 2000000, '2026-12-02T05:00:00.000Z'),
    ('v-beli', '12', '{"name":"Outlet A"}', 'beli', 'sold', 3000000, '2026-12-03T05:00:00.000Z')`);
  await run(`INSERT INTO moncs_visits (id, crm_outlet_id, branch_json, transaction_type, outcome, invalidation_json, nota_total, moncs_created_at) VALUES
    ('v-inv', '12', '{"name":"Outlet A"}', 'jual', 'sold', '{"reason":"salah"}', 8888888, '2026-12-04T05:00:00.000Z')`);

  await upsertCutoff({ crm_outlet_id: '12', moncs_started_at: '2026-12-01T00:00:00.000Z' });
  moncsRepo.invalidateCombinedAnalyticsCache();
  const comb = await call(moncsRepo, 'GET', 'analytics/combined', undefined, '', apiKeyActor);
  assert.equal(comb.totals.ionbit_jual_nominal, 1000000); // post-cutoff Ionbit excluded!
  assert.equal(comb.totals.moncs_jual_nominal, 2000000);  // pre-cutoff & invalidated excluded!
  assert.equal(comb.totals.total_jual_nominal, 3000000);
  assert.equal(comb.totals.total_beli_nominal, 3000000);

  // Repeated call returns cached reference until invalidated.
  const combCached = await call(moncsRepo, 'GET', 'analytics/combined', undefined, '', apiKeyActor);
  assert.equal(combCached, comb);
  moncsRepo.invalidateCombinedAnalyticsCache();
  const combFresh = await call(moncsRepo, 'GET', 'analytics/combined', undefined, '', apiKeyActor);
  assert.notEqual(combFresh, comb);
  assert.equal(combFresh.totals.total_jual_nominal, 3000000);

  // Scheduler is a safe no-op when MONITORING_CS_SYNC_ENABLED=0.
  const stop = startMoncsScheduler();
  stop();
});

test('v6 database upgrades cleanly to v7 and grants admin products scope', async () => {
  await run('DROP TABLE products');
  await run('UPDATE skema SET versi = 6');
  await run("INSERT INTO admin_users (username, password_hash, role, scopes) VALUES ('v6admin', 'x', 'admin', '[\"karyawan\",\"transactions\",\"outlets\",\"customer_services\",\"monitoring_cs\"]')");
  await initDb();
  assert.equal(SCHEMA_VERSION, 14);
  assert.equal((await get('SELECT versi FROM skema')).versi, 14);
  const trgm = await get("SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'");
  assert.equal(trgm?.extname, 'pg_trgm');
  const idx = await get("SELECT indexname FROM pg_indexes WHERE indexname = 'idx_tu_nama_trgm'");
  assert.equal(idx?.indexname, 'idx_tu_nama_trgm');
  const itmIdx = await get("SELECT indexname FROM pg_indexes WHERE indexname = 'idx_itm_customer_name_trgm'");
  assert.equal(itmIdx?.indexname, 'idx_itm_customer_name_trgm');
  const scopes = JSON.parse((await get("SELECT scopes FROM admin_users WHERE username = 'v6admin'")).scopes);
  assert.ok(scopes.includes('products'));
  assert.equal((await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'products'")).length, 1);
});
