// Ionbit LMS (Bagian B): snapshot sync, multi-page leaderboard & transactions sync,
// phone encryption/masking, read-only API key access, and v7 -> v8 migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-lms-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.IONBIT_ALLOW_LOCAL = '1';
process.env.IONBIT_API_KEY = 'ionbit_lms_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { runLmsSync, getLmsStatus } = await import('../clusters/sync/ionbitLmsSync.js');
const lmsRepo = await import('../clusters/handlers/lmsRepo.js');

await initDb();

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers['x-api-key'] !== 'ionbit_lms_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
  }
  const json = (payload) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (u.pathname === '/api/v1/lms/dashboard/statistics') {
    return json({
      success: true,
      data: {
        grid: {
          total_transaksi: { value: 120, formatted_value: '120 Transaksi', formatted_nominal: 'Rp 600.000.000' },
          rating: { value: 4.8, formatted_value: '4.80 / 5.0 ★', satisfaction_rate_pct: 85 },
          total_app_download: { value: 60, formatted_value: '60 Download', conversion_rate_pct: 50 },
          google_review: { value: 30, formatted_value: '30 Review', conversion_rate_pct: 25 },
        },
      },
    });
  }
  if (u.pathname === '/api/v1/lms/statistics/app-download') {
    return json({ success: true, data: [{ cs_id: 5, cs_name: 'Siti', download_count: 60, download_rate_pct: 50 }], meta: { current_page: 1, last_page: 1 } });
  }
  if (u.pathname === '/api/v1/lms/statistics/google-review') {
    return json({ success: true, data: [{ cs_id: 5, cs_name: 'Siti', review_count: 30, review_rate_pct: 25 }], meta: { current_page: 1, last_page: 1 } });
  }
  if (u.pathname === '/api/v1/lms/statistics/combined') {
    return json({ success: true, data: [{ cs_id: 5, cs_name: 'Siti', scores: { weighted_score: 55.05 } }], meta: { current_page: 1, last_page: 1 } });
  }
  if (u.pathname === '/api/v1/lms/leaderboard') {
    return json({
      success: true,
      data: [{ rank: 1, cs_id: 5, cs_name: 'Siti', outlet: { id: 1, name: 'Cabang A' }, final_score: 55.05, final_score_formatted: '55.05 / 100 pt', score_badge: 'warning', metrics: { total_tx: 120, download_rate_pct: 50, review_map_rate_pct: 25 } }],
      meta: { model_type: '4', current_page: 1, last_page: 1 },
    });
  }
  if (u.pathname === '/api/v1/lms/transactions') {
    const page = Number(u.searchParams.get('page') || 1);
    const items = page === 1
      ? [{
          id: 98765,
          transaction_code: 'TRX-20261201-0001',
          date: '2026-12-01',
          total_transaction: 5000000,
          grand_total_transaction: 5050000,
          qty: 1,
          customer_download_app: true,
          customer_review_google_maps: false,
          cs_rating: 5,
          cs_comment: 'Ramah',
          customer_service: { id: 5, name: 'Siti', email: 'siti@rajaemas.id' },
          outlet: { id: 1, name: 'Cabang A' },
          customer: { id: 123, name: 'Budi Santoso', phone: '081234567890' },
          product: { id: 7, name: 'Emas Antam 5gr', sku: 'ANT-5' },
          created_at: '2026-12-01T14:22:10+07:00',
        }]
      : [{
          id: 98766,
          transaction_code: 'TRX-20261202-0002',
          date: '2026-12-02',
          total_transaction: 3000000,
          customer_download_app: false,
          customer_review_google_maps: true,
          cs_rating: '4.5',
          customer_service: { id: 5, name: 'Siti', email: 'siti@rajaemas.id' },
          outlet: { id: 1, name: 'Cabang A' },
          customer: { id: 124, name: 'Dewi', phone: '081398765432' },
        }];
    return json({ success: true, data: items, meta: { current_page: page, last_page: 2, per_page: 1, total: 2 } });
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ success: false, message: 'Not found' }));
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
const call = (repo, method, path, body = undefined, query = '', actor = adminActor) =>
  repo.handle({ method, segments: path ? path.split('/').filter(Boolean) : [], body, query: new URLSearchParams(query), actor });

test('LMS sync archives snapshots & multi-page transactions with encrypted phone', async () => {
  const out = await runLmsSync({ kind: 'all', range_date: 'this_month', model_type: '4' }, { retryBaseMs: 1 });
  assert.equal(out.kind, 'all');
  assert.equal(out.results.length, 6);

  const st = await getLmsStatus();
  assert.equal(st.configured, true);
  assert.equal(st.snapshots.length, 5);
  assert.equal(st.transactionsCount, 2);

  // Re-sync is idempotent (no duplicate rows).
  const again = await runLmsSync({ kind: 'transactions', range_date: 'this_month' }, { retryBaseMs: 1 });
  assert.equal(again.inserted, 0);
  assert.equal(again.updated, 2);

  // Customer phone is encrypted in DB.
  const raw = await get('SELECT customer_phone_enc, customer_phone_mask FROM lms_transactions WHERE id = 98765');
  assert.ok(!raw.customer_phone_enc.includes('081234567890'));
  assert.ok(raw.customer_phone_mask.includes('****'));

  // API key gets masked phone and cannot pass include_sensitive=1 or mutate.
  const txList = await call(lmsRepo, 'GET', 'transactions', undefined, 'download=true', apiKeyActor);
  assert.equal(txList.total, 1);
  assert.ok(txList.data[0].customer.phone.includes('****'));
  await assert.rejects(() => call(lmsRepo, 'GET', 'transactions', undefined, 'include_sensitive=1', apiKeyActor), { status: 403 });
  await assert.rejects(() => call(lmsRepo, 'POST', 'transactions', {}, '', apiKeyActor), { status: 405 });

  // Admin can reveal decrypted phone.
  const txAdmin = await call(lmsRepo, 'GET', 'transactions', undefined, 'include_sensitive=1&download=true', adminActor);
  assert.equal(txAdmin.data[0].customer.phone, '081234567890');

  // Stats & snapshot endpoints work.
  const txStats = await call(lmsRepo, 'GET', 'transactions/stats', undefined, '', apiKeyActor);
  assert.equal(txStats.total, 2);
  assert.equal(txStats.download_count, 1);
  assert.equal(txStats.review_count, 1);
  assert.equal(txStats.avg_rating, 4.75);

  const lb = await call(lmsRepo, 'GET', 'leaderboard', undefined, 'model_type=4', apiKeyActor);
  assert.equal(lb.data[0].cs_name, 'Siti');
});

test('v7 database upgrades cleanly to v8 and grants admin lms scope', async () => {
  await run('DROP TABLE lms_snapshots');
  await run('DROP TABLE lms_transactions');
  await run('UPDATE skema SET versi = 7');
  await run("INSERT INTO admin_users (username, password_hash, role, scopes) VALUES ('v7admin', 'x', 'admin', '[\"karyawan\",\"transactions\",\"outlets\",\"customer_services\",\"monitoring_cs\",\"products\"]')");
  await initDb();
  assert.equal(SCHEMA_VERSION, 10);
  assert.equal((await get('SELECT versi FROM skema')).versi, 10);
  const scopes = JSON.parse((await get("SELECT scopes FROM admin_users WHERE username = 'v7admin'")).scopes);
  assert.ok(scopes.includes('lms'));
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('lms_snapshots', 'lms_transactions')");
  assert.equal(tables.length, 2);
});
