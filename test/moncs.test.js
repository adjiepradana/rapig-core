// Monitoring CS Fase 1: client retry/cursor pagination, /branches sync -> outlets linking,
// customer_services importer + read-only API key access, and v3 -> v4 schema migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-moncs-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.MONITORING_CS_ALLOW_LOCAL = '1';
process.env.MONITORING_CS_API_KEY = 're_crm_test_secret_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { fetchCursorPages, MoncsError } = await import('../clusters/sync/moncsClient.js');
const { getSyncStatus, testMoncsConnection, syncBranches } = await import('../clusters/sync/moncsSync.js');
const { runImport } = await import('../clusters/import/importer.js');
const csRepo = await import('../clusters/handlers/customerServicesRepo.js');
const outletsRepo = await import('../clusters/handlers/outletsRepo.js');

await initDb();

let server;
let rateHits = 0;
let revokedMode = false;

server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (revokedMode || req.headers.authorization !== 'Bearer re_crm_test_secret_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'key_revoked', message: 'kunci dicabut' } }));
  }
  if (u.pathname === '/api/crm/v1/me') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      key: { id: 'k1', name: 'Test CRM' },
      scope: { branch: null, all_branches: true },
      api_version: '1.10.0',
      server_time: '2026-12-20T05:00:00.000Z',
      rate_limit_per_minute: 300,
    }));
  }
  if (u.pathname === '/api/crm/v1/branches') {
    if (rateHits++ === 0) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      return res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'terlalu banyak' } }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      data: [
        {
          id: 'branch-uuid-1',
          crm_outlet_id: 12,
          rei_branch_id: 164,
          code: 'PST',
          name: 'RAJA EMAS - PUSAT',
          address: null, // must NOT overwrite existing non-null address!
          city: 'JAKARTA UTARA',
          phone: null,   // must NOT overwrite existing non-null phone!
          opening_hours: '10.00 - 21.00 WIB',
          opening_note: 'BUKA SETIAP HARI',
          maps_url: 'https://maps.app.goo.gl/abc',
          gold_price_per_gram: 2050000,
          gold_price_updated_at: '2026-12-20T04:00:00.000Z',
          counter_count: 2,
        },
        {
          id: 'branch-uuid-2',
          crm_outlet_id: null,
          rei_branch_id: null,
          code: 'BDG',
          name: 'RAJA EMAS - BANDUNG',
          address: 'Jl. Asia Afrika No. 1',
          city: 'BANDUNG',
          phone: '022123456',
          opening_hours: null,
          opening_note: null,
          maps_url: null,
          gold_price_per_gram: 2050000,
          gold_price_updated_at: '2026-12-20T04:00:00.000Z',
          counter_count: 1,
        },
      ],
    }));
  }
  if (u.pathname === '/api/crm/v1/customers') {
    const cursor = u.searchParams.get('cursor');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (!cursor) {
      return res.end(JSON.stringify({
        data: [{ nik: '3171012345678901', name: 'SITI' }],
        has_more: true,
        next_cursor: 'cur-2',
        next_updated_since: null,
      }));
    }
    return res.end(JSON.stringify({
      data: [{ nik: '3171012345678902', name: 'BUDI' }],
      has_more: false,
      next_cursor: null,
      next_updated_since: '2026-12-20T04:59:00.000Z',
    }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.MONITORING_CS_API_BASE_URL = `http://127.0.0.1:${server.address().port}/api/crm/v1`;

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

test('Monitoring CS /me, cursor pagination, and /branches sync with retry + linking', async () => {
  // Seed an existing Ionbit outlet with address & phone.
  await call(outletsRepo, 'POST', '', {
    external_id: '12',
    name: 'Outlet - Pusat',
    address: 'Alamat Lama Tetap Ada',
    phone: '0219999999',
    province: 'DKI Jakarta',
  });

  const me = await testMoncsConnection({ retryBaseMs: 1 });
  assert.equal(me.api_version, '1.10.0');

  const synced = await syncBranches({ retryBaseMs: 1 });
  assert.equal(synced.totalFetched, 2);
  assert.equal(synced.linked, 1);
  assert.equal(synced.inserted, 1);
  assert.equal(synced.updated, 1);

  // Verify existing address & phone were NOT wiped by null values from Monitoring CS.
  const pusat = await get("SELECT * FROM outlets WHERE external_id = '12'");
  assert.equal(pusat.moncs_branch_id, 'branch-uuid-1');
  assert.equal(pusat.code, 'PST');
  assert.equal(pusat.rei_branch_id, 164);
  assert.equal(pusat.address, 'Alamat Lama Tetap Ada');
  assert.equal(pusat.phone, '0219999999');
  assert.equal(pusat.opening_hours, '10.00 - 21.00 WIB');
  assert.equal(pusat.gold_price_per_gram, 2050000);
  assert.equal(pusat.counter_count, 2);

  // Re-sync is idempotent.
  const syncedAgain = await syncBranches({ retryBaseMs: 1 });
  assert.equal(syncedAgain.inserted, 0);
  assert.equal(syncedAgain.updated, 2);
  assert.equal((await get('SELECT COUNT(*) AS n FROM outlets')).n, 2);

  // sync_state is populated.
  const st = await getSyncStatus();
  assert.equal(st.configured, true);
  const br = st.resources.find((r) => r.resource === 'branches');
  assert.equal(br.last_status, 'ok');
  assert.equal(br.total_synced, 2);

  // Cursor engine reads all pages and returns final next_updated_since.
  const seen = [];
  const cur = await fetchCursorPages('customers', {
    limit: 2,
    onPage: async (rows) => seen.push(...rows),
    opts: { retryBaseMs: 1 },
  });
  assert.equal(cur.pages, 2);
  assert.equal(cur.totalRows, 2);
  assert.equal(cur.nextUpdatedSince, '2026-12-20T04:59:00.000Z');
  assert.deepEqual(seen.map((r) => r.name), ['SITI', 'BUDI']);

  // Revoked key fails fast with MoncsError(401, key_revoked).
  revokedMode = true;
  await assert.rejects(() => testMoncsConnection({ retryBaseMs: 1 }), (err) => err instanceof MoncsError && err.status === 401 && err.code === 'key_revoked');
  revokedMode = false;
});

test('customer_services importer (idempotent) and read-only API key access', async () => {
  const payload = [
    { id: 345, name: 'Siti', email: 'siti@rajaemas.id', outlet: { id: 12, name: 'Outlet - Pusat' }, created_at: '2024-06-01T08:00:00+07:00' },
    { id: 346, name: 'Dewi', email: 'dewi@rajaemas.id', outlet: { id: 12, name: 'Outlet - Pusat' }, created_at: '2024-06-02T08:00:00+07:00' },
  ];
  const first = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'customer_services', commit: true });
  assert.equal(first.clusters.customer_services.inserted, 2);

  const second = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'customer_services', commit: true });
  assert.equal(second.clusters.customer_services.skipped, 2);

  payload[0].email = 'siti.baru@rajaemas.id';
  const third = await runImport(Buffer.from(JSON.stringify(payload)), { actor: adminActor, target: 'customer_services', commit: true });
  assert.equal(third.clusters.customer_services.updated, 1);

  const list = await call(csRepo, 'GET', '', undefined, 'outlet_id=12', apiKeyActor);
  assert.equal(list.total, 2);
  const siti = list.data.find((r) => r.external_id === '345');
  assert.ok(siti);
  assert.equal(siti.email, 'siti.baru@rajaemas.id');
  assert.deepEqual(siti.outlet, { id: 12, name: 'Outlet - Pusat' });

  await assert.rejects(() => call(csRepo, 'POST', '', { name: 'Hack' }, '', apiKeyActor), { status: 403 });
  assert.equal(SCHEMA_VERSION, 12);
});

test('v3 database upgrades cleanly to v5 keeping existing outlets', async () => {
  await run('DROP TABLE customer_services');
  await run('DROP TABLE sync_state');
  await run('DROP TABLE branch_cutoffs');
  await run('DROP TABLE moncs_customers');
  await run('DROP TABLE moncs_google_reviews');
  await run('UPDATE skema SET versi = 3');
  await initDb();
  assert.equal((await get('SELECT versi FROM skema')).versi, 12);
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('sync_state', 'customer_services', 'branch_cutoffs', 'moncs_customers', 'moncs_google_reviews')");
  assert.equal(tables.length, 5);
  assert.equal((await get('SELECT COUNT(*) AS n FROM outlets')).n, 2);
});
