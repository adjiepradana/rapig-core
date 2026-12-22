// Monitoring CS v1.11.0 /ionbit-visits: resumable cursor sync, encrypted phone,
// deleted flag preservation, read-only API key masking, stats, and v8 -> v9 migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-miv-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.MONITORING_CS_ALLOW_LOCAL = '1';
process.env.MONITORING_CS_API_KEY = 're_crm_ionbit_visits_test';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { runMoncsSync, getSyncStatus } = await import('../clusters/sync/moncsSync.js');
const monitoringCsRepo = await import('../clusters/handlers/monitoringCsRepo.js');

await initDb();

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers.authorization !== 'Bearer re_crm_ionbit_visits_test') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad key' } }));
  }
  const json = (payload) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (u.pathname === '/api/crm/v1/ionbit-visits') {
    const cursor = u.searchParams.get('cursor');
    if (!cursor) {
      return json({
        data: [{
          id: '123:50:2026-12-10',
          source: 'ionbit',
          date: '2026-12-10',
          date_suspect: false,
          recorded_at: '2026-12-10T03:00:00.000Z',
          customer: {
            ionbit_customer_id: 123,
            name: 'BUDI SANTOSO',
            phone: '081234567890',
            phone_e164: '+6281234567890',
            nik: '3201010101900001',
          },
          outlet: { ionbit_outlet_id: 50, name: 'Bali 2' },
          branch: { id: 'uuid-b2', crm_outlet_id: 50, code: 'BALI-2', name: 'Bali 2' },
          staff: [{ crm_cs_id: 5, name: 'Siti' }],
          transaction_count: 1,
          total: 5000000,
          grand_total: 5050000,
          transactions: [{ id: 9001, code: 'TRX-9001', qty: 1, total: 5000000, grand_total: 5050000, reference: { id: 3, name: 'Instagram' } }],
          deleted: false,
          updated_at: '2026-12-10T03:10:00.000Z',
        }],
        has_more: true,
        next_cursor: 'cur-page-2',
        next_updated_since: null,
        sync: { visits: 2, backfill_finished_at: '2026-12-16T05:41:19.780Z' },
      });
    }
    return json({
      data: [{
        id: '124:50:1983-03-27',
        source: 'ionbit',
        date: '1983-03-27',
        date_suspect: true,
        recorded_at: '1983-03-27T01:00:00.000Z',
        customer: { ionbit_customer_id: 124, name: 'DEWI', phone: '081398765432' },
        outlet: { ionbit_outlet_id: 50, name: 'Bali 2' },
        branch: { id: 'uuid-b2', crm_outlet_id: 50, code: 'BALI-2', name: 'Bali 2' },
        staff: [],
        transaction_count: 1,
        total: 1000000,
        grand_total: 1000000,
        transactions: [],
        deleted: true,
        updated_at: '2026-12-11T00:00:00.000Z',
      }],
      has_more: false,
      next_cursor: null,
      next_updated_since: '2026-12-11T00:00:00.000Z',
      sync: { visits: 2, backfill_finished_at: '2026-12-16T05:41:19.780Z' },
    });
  }
  res.writeHead(404);
  res.end();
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
const call = (method, path, query = '', actor = adminActor) =>
  monitoringCsRepo.handle({ method, segments: path.split('/').filter(Boolean), query: new URLSearchParams(query), actor });

test('ionbit_visits sync supports resumable cursor, masks PII, and tracks deleted rows', async () => {
  // First batch capped to 1 page -> saves last_cursor and status 'partial'.
  const p1 = await runMoncsSync('ionbit_visits', { maxPages: 1, retryBaseMs: 1 });
  assert.equal(p1.hasMore, true);
  assert.equal(p1.inserted, 1);

  const st1 = (await getSyncStatus()).resources.find((r) => r.resource === 'ionbit_visits');
  assert.equal(st1.last_status, 'partial');
  assert.equal(st1.last_cursor, 'cur-page-2');

  // Second batch resumes from last_cursor and completes with next_updated_since.
  const p2 = await runMoncsSync('ionbit_visits', { maxPages: 5, retryBaseMs: 1 });
  assert.equal(p2.hasMore, false);
  assert.equal(p2.inserted, 1);
  assert.equal(p2.nextUpdatedSince, '2026-12-11T00:00:00.000Z');

  const st2 = (await getSyncStatus()).resources.find((r) => r.resource === 'ionbit_visits');
  assert.equal(st2.last_status, 'ok');
  assert.equal(st2.last_cursor, null);

  // API key sees masked phone/NIK and excludes deleted rows by default.
  const listKey = await call('GET', 'ionbit-visits', '', apiKeyActor);
  assert.equal(listKey.total, 1);
  assert.equal(listKey.data[0].id, '123:50:2026-12-10');
  assert.match(listKey.data[0].customer.phone, /\*/);
  assert.match(listKey.data[0].customer.nik, /\*/);
  await assert.rejects(() => call('GET', 'ionbit-visits', 'include_sensitive=1', apiKeyActor), { status: 403 });

  // Admin can reveal phone and search by blind index (phone or NIK).
  const revealed = await call('GET', 'ionbit-visits', 'include_sensitive=1&phone=081234567890&nik=3201010101900001', adminActor);
  assert.equal(revealed.total, 1);
  assert.equal(revealed.data[0].customer.phone, '081234567890');
  assert.equal(revealed.data[0].transactions[0].reference.name, 'Instagram');

  const withDel = await call('GET', 'ionbit-visits', 'include_deleted=1', adminActor);
  assert.equal(withDel.total, 2);

  const stats = await call('GET', 'ionbit-visits/stats', '', apiKeyActor);
  assert.equal(stats.total, 1);
  assert.equal(stats.deleted_count, 1);
  assert.equal(stats.linked_nik_count, 1);
  assert.equal(stats.total_nominal, 5000000);
});

test('v8 database upgrades cleanly to v9 adding moncs_ionbit_visits', async () => {
  await run('DROP TABLE moncs_ionbit_visits');
  await run('UPDATE skema SET versi = 8');
  await initDb();
  assert.equal(SCHEMA_VERSION, 11);
  assert.equal((await get('SELECT versi FROM skema')).versi, 11);
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'moncs_ionbit_visits'");
  assert.equal(tables.length, 1);
});
