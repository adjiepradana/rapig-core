// Monitoring CS Fase 2: /customers & /google-reviews cursor sync, UU PDP encryption,
// safe identity merge rules, Ionbit matching (phone+name), read-only API access, and v4 -> v5 migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-moncs2-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.MONITORING_CS_ALLOW_LOCAL = '1';
process.env.MONITORING_CS_API_KEY = 're_crm_phase2_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { syncCustomers, syncGoogleReviews, getSyncStatus, resetSyncCursor } = await import('../clusters/sync/moncsSync.js');
const moncsRepo = await import('../clusters/handlers/monitoringCsRepo.js');
const txRepo = await import('../clusters/handlers/transactionRepo.js');

await initDb();

let customerPages = [];
let reviewPages = [];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers.authorization !== 'Bearer re_crm_phase2_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad key' } }));
  }
  if (u.pathname === '/api/crm/v1/customers') {
    const cursor = u.searchParams.get('cursor');
    const idx = cursor ? Number(cursor) : 0;
    const page = customerPages[idx] ?? { data: [], has_more: false, next_cursor: null, next_updated_since: '2026-12-20T05:00:00.000Z' };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(page));
  }
  if (u.pathname === '/api/crm/v1/google-reviews') {
    const cursor = u.searchParams.get('cursor');
    const idx = cursor ? Number(cursor) : 0;
    const page = reviewPages[idx] ?? { data: [], has_more: false, next_cursor: null, next_updated_since: '2026-12-20T05:00:00.000Z' };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(page));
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

test('customers cursor sync encrypts PII, matches Ionbit by phone+name only, and obeys merge rules', async () => {
  // Seed one Ionbit customer whose phone matches Siti AND family member Budi.
  const ion = await call(txRepo, 'POST', 'users', {
    nama_user: 'Siti Rahayu',
    no_telepon: '081234567890',
    provinsi: 'Jawa Barat',
    kota_kabupaten: 'Bandung',
    kecamatan: 'Coblong',
  });
  const ionId = ion.body.data.id;

  customerPages = [
    {
      data: [
        {
          nik: '3171012345678901',
          id_type: 'ktp',
          id_number: '3171012345678901',
          nationality: 'INDONESIA',
          name: 'SITI RAHAYU',
          birth_date: '1990-05-17',
          address: 'JL. MAWAR NO. 5 BANDUNG',
          phone: '081234567890',
          phone_e164: '+6281234567890',
          identity: { verified: true, verified_at: '2026-12-01T01:00:00.000Z', reference: 'IDV-1' },
          first_visit_at: '2026-12-01T01:00:00.000Z',
          last_visit_at: '2026-12-10T01:00:00.000Z',
          last_branch: { id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
          branches_visited: [{ id: 'b1', crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' }],
          acquisition_source: 'Instagram',
          stats: { visit_count: 2, sold_count: 1, sold_value: 5000000, bought_count: 1, bought_value: 2000000, average_rating: 5, rating_count: 1 },
          review: { google_reviewed: true, rated_on_tablet: true },
          updated_at: '2026-12-10T02:00:00.000Z',
        },
      ],
      has_more: true,
      next_cursor: '1',
      next_updated_since: null,
    },
    {
      data: [
        {
          nik: 'PASPOR-X1234567',
          id_type: 'paspor',
          id_number: 'X1234567',
          nationality: 'MALAYSIA',
          name: 'BUDI KELUARGA',
          birth_date: '1988-01-01',
          address: 'JL. MELATI',
          phone: '081234567890', // SAME phone, DIFFERENT name -> must NOT link to Siti's Ionbit ID!
          phone_e164: '+6281234567890',
          identity: { verified: false },
          stats: { visit_count: 1, sold_value: 1000000, bought_value: 0 },
          review: { google_reviewed: false },
          updated_at: '2026-12-11T02:00:00.000Z',
        },
      ],
      has_more: false,
      next_cursor: null,
      next_updated_since: '2026-12-11T01:59:00.000Z',
    },
  ];

  const r1 = await syncCustomers({ retryBaseMs: 1 });
  assert.equal(r1.pages, 2);
  assert.equal(r1.inserted, 2);
  assert.equal(r1.matchedIonbit, 1);
  assert.equal(r1.nextUpdatedSince, '2026-12-11T01:59:00.000Z');

  // Verify PII is NOT stored in plaintext in PostgreSQL.
  const rawSiti = await get("SELECT * FROM moncs_customers WHERE name = 'SITI RAHAYU'");
  assert.equal(rawSiti.transaction_user_id, ionId);
  assert.ok(!rawSiti.nik_enc.includes('3171012345678901'));
  assert.ok(!rawSiti.address_enc.includes('MAWAR'));
  assert.ok(!rawSiti.phone_enc.includes('081234567890'));
  assert.ok(!rawSiti.birth_date_enc.includes('1990-05-17'));

  // Family member sharing the same phone must NOT be auto-merged.
  const rawBudi = await get("SELECT * FROM moncs_customers WHERE name = 'BUDI KELUARGA'");
  assert.equal(rawBudi.transaction_user_id, null);

  // Merge rule: unverified update + nulls must NOT overwrite existing verified name, birth_date, or address.
  customerPages = [
    {
      data: [
        {
          nik: '3171012345678901',
          name: 'SITI TYPO',
          birth_date: '1999-09-09',
          address: null,
          phone: null,
          phone_e164: null,
          identity: { verified: false },
          stats: { visit_count: 3, sold_count: 2, sold_value: 8000000, bought_count: 1, bought_value: 2000000 },
          updated_at: '2026-12-12T02:00:00.000Z',
        },
      ],
      has_more: false,
      next_cursor: null,
      next_updated_since: '2026-12-12T01:59:00.000Z',
    },
  ];
  const r2 = await syncCustomers({ retryBaseMs: 1 });
  assert.equal(r2.updated, 1);

  // API key search by phone works via blind index & masks PII; include_sensitive=1 is forbidden.
  const apiList = await call(moncsRepo, 'GET', 'customers', undefined, 'phone=+6281234567890', apiKeyActor);
  assert.equal(apiList.total, 2);
  const sitiMasked = apiList.data.find((x) => x.name === 'SITI RAHAYU');
  assert.ok(sitiMasked, 'verified name must not be overwritten by unverified typo');
  assert.ok(sitiMasked.nik.includes('****'));
  assert.ok(sitiMasked.phone.includes('****'));
  assert.equal(sitiMasked.stats.sold_value, 8000000);
  await assert.rejects(() => call(moncsRepo, 'GET', 'customers', undefined, 'include_sensitive=1', apiKeyActor), { status: 403 });
  await assert.rejects(() => call(moncsRepo, 'POST', 'customers', {}, '', apiKeyActor), { status: 405 });

  // Admin can reveal decrypted PII and birth_date/address were preserved.
  const sitiReveal = await call(moncsRepo, 'GET', 'customers/3171012345678901', undefined, 'include_sensitive=1', adminActor);
  assert.equal(sitiReveal.data.nik, '3171012345678901');
  assert.equal(sitiReveal.data.birth_date, '1990-05-17');
  assert.equal(sitiReveal.data.address, 'JL. MAWAR NO. 5 BANDUNG');
  assert.equal(sitiReveal.data.phone_e164, '+6281234567890');
});

test('google-reviews sync stores proof_url link only and serves filtered stats', async () => {
  reviewPages = [
    {
      data: [
        {
          nik: '3171012345678901',
          id_type: 'ktp',
          name: 'SITI RAHAYU',
          phone: '081234567890',
          phone_e164: '+6281234567890',
          ionbit_customer_id: 5521,
          google_reviewed: true,
          status: 'sudah',
          status_label: 'Sudah mengulas',
          known_from: 'monitoring_cs',
          reviewed_at: '2026-12-12T05:10:00.000Z',
          reviewed_visit: { id: 'v1', number: 'RE/2026/00077', branch: { crm_outlet_id: 12, code: 'PTJ', name: 'RAJA EMAS - PETOJO' } },
          proof_url: 'https://monitor-cs.rajaemas.cloud/files/ulasan/2026-12-12/sample.jpg',
          visit_count: 3,
          last_visit_at: '2026-12-12T04:20:00.000Z',
          last_branch: { crm_outlet_id: 12, code: 'PTJ', name: 'RAJA EMAS - PETOJO' },
          updated_at: '2026-12-12T05:10:00.412Z',
        },
        {
          nik: 'PASPOR-X1234567',
          id_type: 'paspor',
          name: 'BUDI KELUARGA',
          phone: '081234567890',
          phone_e164: '+6281234567890',
          ionbit_customer_id: null,
          google_reviewed: false,
          status: 'diminta',
          status_label: 'Diminta',
          known_from: null,
          proof_url: null,
          visit_count: 1,
          last_visit_at: '2026-12-11T04:20:00.000Z',
          last_branch: { crm_outlet_id: 12, code: 'PST', name: 'RAJA EMAS - PUSAT' },
          updated_at: '2026-12-11T05:10:00.000Z',
        },
      ],
      has_more: false,
      next_cursor: null,
      next_updated_since: '2026-12-12T05:09:00.000Z',
    },
  ];

  const synced = await syncGoogleReviews({ retryBaseMs: 1 });
  assert.equal(synced.inserted, 2);

  const sudah = await call(moncsRepo, 'GET', 'google-reviews', undefined, 'status=sudah&branch=PTJ', apiKeyActor);
  assert.equal(sudah.total, 1);
  assert.equal(sudah.data[0].proof_url, 'https://monitor-cs.rajaemas.cloud/files/ulasan/2026-12-12/sample.jpg');
  assert.equal(sudah.data[0].ionbit_customer_id, 5521);

  const stats = await call(moncsRepo, 'GET', 'google-reviews/stats', undefined, '', apiKeyActor);
  assert.equal(stats.total, 2);
  assert.equal(stats.sudah, 1);
  assert.equal(stats.diminta, 1);
  assert.equal(stats.with_proof, 1);

  // resetSyncCursor clears next_updated_since cleanly.
  await resetSyncCursor('google_reviews');
  const st = await getSyncStatus();
  assert.equal(st.resources.find((r) => r.resource === 'google_reviews').next_updated_since, null);
});

test('v4 database upgrades cleanly to v5 and grants admin monitoring_cs scope', async () => {
  await run('DROP TABLE moncs_customers');
  await run('DROP TABLE moncs_google_reviews');
  await run('UPDATE skema SET versi = 4');
  await run("INSERT INTO admin_users (username, password_hash, role, scopes) VALUES ('v4admin', 'x', 'admin', '[\"karyawan\",\"transactions\",\"outlets\",\"customer_services\"]')");
  await initDb();
  assert.equal(SCHEMA_VERSION, 10);
  assert.equal((await get('SELECT versi FROM skema')).versi, 10);
  const scopes = JSON.parse((await get("SELECT scopes FROM admin_users WHERE username = 'v4admin'")).scopes);
  assert.ok(scopes.includes('monitoring_cs'));
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('moncs_customers', 'moncs_google_reviews')");
  assert.equal(tables.length, 2);
});
