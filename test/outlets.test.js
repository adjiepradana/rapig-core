// Outlets cluster: schema v2->v3 migration, CRM API v1 pull with meta.last_page,
// idempotent upsert import, read-only API key access, and enriched outlet detail.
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
const dir = mkdtempSync(join(tmpdir(), 're-outlets-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.RAPIG_PULL_ALLOW_LOCAL = '1';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { upgradePolicies, loadPolicies } = await import('../shared/policies.js');
const { runImport } = await import('../clusters/import/importer.js');
const { pullApi } = await import('../dashboard/apiPull.js');
const outlets = await import('../clusters/handlers/outletsRepo.js');
const karyawan = await import('../clusters/handlers/karyawanRepo.js');
const tx = await import('../clusters/handlers/transactionRepo.js');

await initDb();
after(async () => {
  await closeDb();
  await database.drop();
  rmSync(dir, { recursive: true, force: true });
});

const adminActor = { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null };
const apiKeyActor = { id: 'key:crm', type: 'apikey', role: 'branch_app', cabang: null };
const branchKeyActor = { id: 'key:branch', type: 'apikey', role: 'branch_app', cabang: 'Raja Emas Cabang A' };
const call = (repo, method, path, body = undefined, query = '', actor = adminActor) =>
  repo.handle({ method, segments: path ? path.split('/').filter(Boolean) : [], body, query: new URLSearchParams(query), actor });

test('upgradePolicies adds outlets policy for older policies.json', () => {
  const old = {
    version: 1,
    updatedAt: null,
    global: { timezone: 'Asia/Jakarta', trustProxy: false, maxClockSkewMs: 300000, rateLimit: { windowMs: 60000, max: 600 } },
    clusters: {
      karyawan: { enabled: true, timeoutMs: 10000, maxUploadBytes: 1048576, ingressBytesPerSec: 0, bandwidthBytesPerSec: 0, operatingHours: { enabled: true, start: '08:00', end: '21:00' }, ipWhitelist: [], auth: ['apikey', 'jwt'], requireNonce: true, rateLimit: { windowMs: 60000, max: 300 }, ipWhitelistJwt: [] },
      transactions: { enabled: true, timeoutMs: 3000, maxUploadBytes: 1048576, ingressBytesPerSec: 0, bandwidthBytesPerSec: 262144, operatingHours: { enabled: false, start: '00:00', end: '24:00' }, ipWhitelist: [], auth: ['apikey', 'jwt'], requireNonce: true, rateLimit: { windowMs: 60000, max: 600 }, ipWhitelistJwt: [] },
    },
  };
  const upgraded = upgradePolicies(old);
  assert.equal(upgraded.clusters.outlets.operatingHours.enabled, false);
  assert.deepEqual(upgraded.clusters.outlets.auth, ['apikey', 'jwt']);
  assert.equal(loadPolicies().clusters.outlets.enabled, true);
  assert.equal(SCHEMA_VERSION, 11);
});

test('pullApi follows meta.current_page / meta.last_page and stops on last page', async () => {
  const pagesRequested = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const page = Number(u.searchParams.get('page') || 1);
    pagesRequested.push(page);
    if (req.headers['x-api-key'] !== 'secret-test-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
    }
    const items = page === 1
      ? [
          { id: 1, name: 'Raja Emas Cabang A', phone: '0215551111', address: 'Jl. A No. 1', lat: '-6.2', long: '106.8', city: { id: 10, name: 'Jakarta Selatan' }, province: 'DKI Jakarta', created_at: '2024-01-01T00:00:00+07:00' },
          { id: 2, name: 'Raja Emas Cabang B', phone: '0225552222', address: 'Jl. B No. 2', lat: '-6.9', long: '107.6', city: { id: 20, name: 'Bandung' }, province: 'Jawa Barat', created_at: '2024-01-02T00:00:00+07:00' },
        ]
      : [
          { id: 3, name: 'Raja Emas Cabang C', phone: null, address: 'Jl. C No. 3', lat: null, long: null, city: { id: 30, name: 'Surabaya' }, province: 'Jawa Timur', created_at: '2024-01-03T00:00:00+07:00' },
        ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      message: 'OK',
      data: items,
      meta: { current_page: page, last_page: 2, per_page: 2, total: 3 },
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const pulled = await pullApi({
      url: `http://127.0.0.1:${port}/api/v1/outlets?per_page=2`,
      headers: { 'X-API-Key': 'secret-test-key' },
      path: 'data',
      pageParam: 'page',
    });
    assert.deepEqual(pagesRequested, [1, 2]);
    assert.equal(pulled.pages, 2);

    // Preview writes nothing.
    const preview = await runImport(pulled.buffer, { actor: adminActor, target: 'outlets', commit: false });
    assert.equal(preview.clusters.outlets.inserted, 3);
    assert.equal((await get('SELECT COUNT(*) AS n FROM outlets')).n, 0);

    // Commit writes 3 outlets.
    const committed = await runImport(pulled.buffer, { actor: adminActor, target: 'outlets', commit: true });
    assert.equal(committed.clusters.outlets.inserted, 3);
    assert.equal(committed.clusters.outlets.failed, 0);
    assert.equal((await get('SELECT COUNT(*) AS n FROM outlets')).n, 3);

    // Re-import with identical data skips all 3.
    const second = await runImport(pulled.buffer, { actor: adminActor, target: 'outlets', commit: true });
    assert.equal(second.clusters.outlets.skipped, 3);
    assert.equal(second.clusters.outlets.inserted, 0);

    // Re-import with changed phone updates only that outlet.
    const changed = JSON.parse(pulled.buffer.toString('utf8'));
    changed[0].phone = '0219998888';
    const third = await runImport(Buffer.from(JSON.stringify(changed)), { actor: adminActor, target: 'outlets', commit: true });
    assert.equal(third.clusters.outlets.updated, 1);
    assert.equal(third.clusters.outlets.skipped, 2);
  } finally {
    server.close();
  }
});

test('outlets API enforces read-only for API keys and enriches customer_services + transactions_summary', async () => {
  await call(karyawan, 'POST', 'employees', { nip: 'CS1', nama_lengkap: 'Siti', divisi: 'Frontliner', jabatan: 'Staff', cabang_toko: 'Raja Emas Cabang A' });
  await call(karyawan, 'POST', 'employees', { nip: 'SEC1', nama_lengkap: 'Budi', divisi: 'Security', jabatan: 'Staff', cabang_toko: 'Raja Emas Cabang A' });
  await call(karyawan, 'POST', 'employees', { nip: 'X1', nama_lengkap: 'Tono', divisi: 'Frontliner', jabatan: 'Staff', cabang_toko: 'Cabang Belum Terdaftar' });
  const u = await call(tx, 'POST', 'users', { nama_user: 'Dewi', no_telepon: '081234567890', provinsi: 'DKI Jakarta', kota_kabupaten: 'Jakarta Selatan', kecamatan: 'Kebayoran Baru', cabang_toko: 'Raja Emas Cabang A' });
  await call(tx, 'POST', 'records', { user_id: u.body.data.id, jenis_aktivitas: 'JUAL_EMAS', gramasi: 2.5, nominal: 5000000 });

  // API key cannot write.
  await assert.rejects(() => call(outlets, 'POST', '', { name: 'Hack Outlet' }, '', apiKeyActor), { status: 403 });

  // List supports search, area_id, province, per_page.
  const list = await call(outlets, 'GET', '', undefined, 'search=Cabang+A&area_id=10&province=dki+jakarta&per_page=10', apiKeyActor);
  assert.equal(list.total, 1);
  assert.equal(list.data[0].phone, '0219998888');
  assert.deepEqual(list.data[0].city, { id: 10, name: 'Jakarta Selatan' });
  assert.equal(list.data[0].karyawan_count, 2);

  // Branch-bound key only sees its own outlet.
  const branchList = await call(outlets, 'GET', '', undefined, '', branchKeyActor);
  assert.equal(branchList.total, 1);
  assert.equal(branchList.data[0].name, 'Raja Emas Cabang A');

  // Detail returns Frontliner CS by default (excludes Security) and rollup transactions_summary.
  const detail = await call(outlets, 'GET', String(list.data[0].id), undefined, '', apiKeyActor);
  assert.deepEqual(detail.data.customer_services.map((c) => c.name), ['Siti']);
  assert.equal(detail.data.transactions_summary.count, 1);
  assert.equal(detail.data.transactions_summary.total_nominal, 5000000);
  assert.equal(detail.data.transactions_summary.customers_count, 1);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(detail.data.transactions_summary.last_date));

  // cs_divisi=all includes Security as well.
  const detailAll = await call(outlets, 'GET', String(list.data[0].id), undefined, 'cs_divisi=all', apiKeyActor);
  assert.deepEqual(detailAll.data.customer_services.map((c) => c.name).sort(), ['Budi', 'Siti']);

  // Stats flags unmatched cabang_toko for admin and returns source classification breakdown.
  const st = await call(outlets, 'GET', 'stats', undefined, '', adminActor);
  assert.equal(st.total, 3);
  assert.equal(st.bySource.ionbit_only, 3);
  assert.equal(st.unmatchedCabangCount, 1);
  assert.equal(st.unmatchedCabang[0].cabang, 'Cabang Belum Terdaftar');

  // source_type filter works.
  const filteredBySource = await call(outlets, 'GET', '', undefined, 'source_type=ionbit_only', apiKeyActor);
  assert.equal(filteredBySource.total, 3);
  assert.equal(filteredBySource.data[0].source_type, 'ionbit_only');
  const filteredNone = await call(outlets, 'GET', '', undefined, 'source_type=linked', apiKeyActor);
  assert.equal(filteredNone.total, 0);

  // API key cannot delete or deactivate.
  await assert.rejects(() => call(outlets, 'DELETE', String(list.data[0].id), undefined, '', apiKeyActor), { status: 403 });
  // Admin can deactivate; API key stops seeing inactive outlet.
  await call(outlets, 'DELETE', String(list.data[0].id), undefined, '', adminActor);
  const afterDeactivate = await call(outlets, 'GET', '', undefined, 'search=Cabang+A', apiKeyActor);
  assert.equal(afterDeactivate.total, 0);
});

test('v2 database upgrades cleanly to v5 and grants admin outlets + customer_services + monitoring_cs scopes', async () => {
  await run('DROP TABLE outlets');
  await run('UPDATE skema SET versi = 2');
  await run("INSERT INTO admin_users (username, password_hash, role, scopes) VALUES ('oldadmin', 'x', 'admin', '[\"karyawan\",\"transactions\"]')");
  await initDb();
  assert.equal((await get('SELECT versi FROM skema')).versi, 11);
  const scopes = JSON.parse((await get("SELECT scopes FROM admin_users WHERE username = 'oldadmin'")).scopes);
  assert.ok(scopes.includes('outlets'));
  assert.ok(scopes.includes('customer_services'));
  assert.ok(scopes.includes('monitoring_cs'));
  const tables = (await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('outlets', 'sync_state', 'customer_services', 'branch_cutoffs', 'moncs_customers', 'moncs_google_reviews')"));
  assert.equal(tables.length, 6);
});
