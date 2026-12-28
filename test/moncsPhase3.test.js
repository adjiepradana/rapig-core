// Monitoring CS Fase 3: /visits?exclude_demo=true sync, customer_snapshot encryption,
// invalidation & salah_input stats rules, nota number lookup, /queue-calls sync & stats,
// branch_cutoffs CRUD, and v5 -> v6 migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-moncs3-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.MONITORING_CS_ALLOW_LOCAL = '1';
process.env.MONITORING_CS_API_KEY = 're_crm_phase3_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { syncVisits, syncQueueCalls, upsertCutoff, listCutoffs, deleteCutoff } = await import('../clusters/sync/moncsSync.js');
const moncsRepo = await import('../clusters/handlers/monitoringCsRepo.js');

await initDb();

let lastVisitsQuery = '';
let visitsData = [];
let queueData = [];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers.authorization !== 'Bearer re_crm_phase3_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad key' } }));
  }
  if (u.pathname === '/api/crm/v1/visits') {
    lastVisitsQuery = u.search;
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: visitsData, has_more: false, next_cursor: null, next_updated_since: '2026-12-20T06:00:00.000Z' }));
  }
  if (u.pathname === '/api/crm/v1/queue-calls') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: queueData, has_more: false, next_cursor: null, next_updated_since: '2026-12-20T06:00:00.000Z' }));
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

test('visits sync enforces exclude_demo=true, encrypts snapshot, and separates jual/beli & excludes invalidated/salah_input', async () => {
  visitsData = [
    {
      id: 'visit-jual-1',
      number: 'RE/2026/00012',
      customer_nik: '3171012345678901',
      customer_snapshot: { name: 'SITI RAHAYU', phone: '081234567890', address: 'JL. RAHASIA' },
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      staff: { id: 's1', crm_cs_id: 345, name: 'CS SATU' },
      transaction_type: 'jual',
      transaction_type_label: 'Jual (buyback)',
      status: 'lunas',
      outcome: 'sold',
      deal: true,
      totals: { nota_total: 10000000 },
      items: [{ no: 1, type: 'Perhiasan', name: 'Cincin', final: { net_weight_g: 5, purity_au_pct: 75, karat: 18, value: 10000000 } }],
      nota_url: 'https://monitor-cs.rajaemas.cloud/nota/visit-jual-1',
      rating: 5,
      created_at: '2026-12-10T03:00:00.000Z',
      updated_at: '2026-12-10T04:00:00.000Z',
    },
    {
      id: 'visit-beli-1',
      number: 'RE/2026/00013',
      customer_nik: '3171012345678902',
      customer_snapshot: { name: 'BUDI', phone: '081200000000' },
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      transaction_type: 'beli',
      status: 'lunas',
      outcome: 'sold',
      deal: true,
      totals: { nota_total: 4000000 },
      purchased_bars: [{ gold_type: 'LM Antam', name: '2gr', weight_g: 2, serial_number: 'SN1', price: 4000000 }],
      created_at: '2026-12-11T03:00:00.000Z',
      updated_at: '2026-12-11T04:00:00.000Z',
    },
    {
      id: 'visit-invalid-1',
      number: 'RE/2026/00014',
      customer_nik: '3171012345678903',
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      transaction_type: 'jual',
      status: 'lunas',
      outcome: 'sold',
      deal: true,
      invalidation: { reason: 'duplikat input', by_name: 'HEAD', at: '2026-12-12T05:00:00.000Z' },
      totals: { nota_total: 99999999 },
      created_at: '2026-12-12T03:00:00.000Z',
      updated_at: '2026-12-12T05:00:00.000Z',
    },
    {
      id: 'visit-cancel-real',
      number: 'RE/2026/00015',
      customer_nik: '3171012345678904',
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      transaction_type: 'jual',
      status: 'batal',
      outcome: 'cancelled_by_customer',
      deal: false,
      cancel_reason: 'Harga belum cocok',
      cancellation: { reason_code: 'harga_tidak_cocok', reason: 'Harga belum cocok', by: 'customer' },
      created_at: '2026-12-12T04:00:00.000Z',
      updated_at: '2026-12-12T04:05:00.000Z',
    },
    {
      id: 'visit-cancel-typo',
      number: 'RE/2026/00016',
      customer_nik: '3171012345678905',
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      transaction_type: 'jual',
      status: 'batal',
      outcome: 'cancelled',
      deal: false,
      cancel_reason: 'Salah input',
      cancellation: { reason_code: 'salah_input', reason: 'Salah input', by: 'staff' },
      created_at: '2026-12-12T04:10:00.000Z',
      updated_at: '2026-12-12T04:11:00.000Z',
    },
  ];

  const synced = await syncVisits({ retryBaseMs: 1 });
  assert.ok(lastVisitsQuery.includes('exclude_demo=true'));
  assert.equal(synced.inserted, 5);

  // customer_snapshot is encrypted in DB.
  const raw = await get("SELECT customer_snapshot_enc FROM moncs_visits WHERE id = 'visit-jual-1'");
  assert.ok(!raw.customer_snapshot_enc.includes('RAHASIA'));
  assert.ok(!raw.customer_snapshot_enc.includes('081234567890'));

  // Lookup by nota number with dashes instead of slashes works.
  const byNota = await call(moncsRepo, 'GET', 'visits/RE-2026-00012', undefined, '', apiKeyActor);
  assert.equal(byNota.data.id, 'visit-jual-1');
  assert.equal(byNota.data.customer_snapshot, undefined);
  await assert.rejects(() => call(moncsRepo, 'GET', 'visits/RE-2026-00012', undefined, 'include_sensitive=1', apiKeyActor), { status: 403 });

  const byNotaAdmin = await call(moncsRepo, 'GET', 'visits/RE-2026-00012', undefined, 'include_sensitive=1', adminActor);
  assert.equal(byNotaAdmin.data.customer_snapshot.address, 'JL. RAHASIA');

  // Stats separate jual vs beli, exclude invalidated visit from revenue, and exclude salah_input from reasons.
  const st = await call(moncsRepo, 'GET', 'visits/stats', undefined, '', apiKeyActor);
  assert.equal(st.jual_total_nominal, 10000000);
  assert.equal(st.beli_total_nominal, 4000000);
  assert.equal(st.invalidated, 1);
  assert.equal(typeof st.lunas_count, 'number');
  assert.equal(typeof st.dicek_count, 'number');
  assert.equal(typeof st.batal_count, 'number');
  assert.ok(Array.isArray(st.byStatus));
  assert.deepEqual(st.topCancellationReasons.map((r) => r.reason_code), ['harga_tidak_cocok']);
});

test('queue-calls sync & stats and branch_cutoffs CRUD', async () => {
  queueData = [
    {
      id: 'q1',
      ticket: 'A012',
      service: 'Jual Emas',
      service_type: 'jual',
      source: 'queue_machine',
      status: 'served',
      recalls: 1,
      called_at: '2026-12-13T02:10:04.000Z',
      served_at: '2026-12-13T02:11:41.000Z',
      call_to_service_seconds: 97,
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      staff: { id: 's1', crm_cs_id: 345, name: 'CS SATU' },
      visit: { id: 'visit-jual-1', number: 'RE/2026/00012', customer: { nik: '3171012345678901', name: 'SITI RAHAYU' } },
      updated_at: '2026-12-13T02:25:10.000Z',
    },
    {
      id: 'q2',
      ticket: 'A013',
      service: 'Beli Emas',
      service_type: 'beli',
      source: 'manual',
      status: 'cancelled',
      recalls: 0,
      called_at: '2026-12-13T03:00:00.000Z',
      call_to_service_seconds: null,
      branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
      updated_at: '2026-12-13T03:05:00.000Z',
    },
  ];
  const synced = await syncQueueCalls({ retryBaseMs: 1 });
  assert.equal(synced.inserted, 2);

  const st = await call(moncsRepo, 'GET', 'queue-calls/stats', undefined, '', apiKeyActor);
  assert.equal(st.total, 2);
  assert.equal(st.served, 1);
  assert.equal(st.cancelled, 1);
  assert.equal(st.total_recalls, 1);
  assert.equal(st.avg_wait_seconds, 97);

  // Cutoff CRUD.
  await upsertCutoff({ crm_outlet_id: '12', moncs_started_at: '2026-12-01T00:00:00Z', note: 'Go-live Monitoring CS' });
  assert.equal((await listCutoffs()).length, 1);
  const apiCutoffs = await call(moncsRepo, 'GET', 'cutoffs', undefined, '', apiKeyActor);
  assert.equal(apiCutoffs.data[0].crm_outlet_id, '12');
  assert.equal(await deleteCutoff('12'), true);
});

test('v5 database upgrades cleanly to v6', async () => {
  await run('DROP TABLE moncs_visits');
  await run('DROP TABLE moncs_queue_calls');
  await run('UPDATE skema SET versi = 5');
  await initDb();
  assert.equal(SCHEMA_VERSION, 14);
  assert.equal((await get('SELECT versi FROM skema')).versi, 14);
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('moncs_visits', 'moncs_queue_calls')");
  assert.equal(tables.length, 2);
});
