// Frontliner CS sync from API Data Staff -> karyawan + customer_services (4 clusters)
// preserving legacy external_id/moncs_staff_id, role filtering, stats.byRole, and v11 -> v12 migration.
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
const dir = mkdtempSync(join(tmpdir(), 're-scs-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.STAFF_ALLOW_LOCAL = '1';
process.env.STAFF_API_KEY = 'staff_cs_test_key';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { mapFrontlinerRole, mapStaffCsCluster, syncCsFromStaffApi, syncCsFromKaryawan, pruneIonbitCs } = await import('../clusters/sync/staffCsSync.js');
const csRepo = await import('../clusters/handlers/customerServicesRepo.js');

await initDb();

const STAFF_PAYLOAD = {
  total: 7,
  data: [
    { nip: 'EMA.001', nama: 'A KAMILA APRIANI', cabang: 'Subang', sub_divisi: 'Frontliner', posisi_jabatan: 'Staff', status_kerja: 'Tetap', email: 'kamila@rajaemas.id' },
    { nip: 'EMA.002', nama: 'BUDI KOORD', cabang: 'Cilegon', sub_divisi: 'Frontliner', posisi_jabatan: 'Koordinator', status_kerja: 'Tetap' },
    { nip: 'EMA.003', nama: 'CINDY VICE', cabang: 'Lombok', sub_divisi: 'Frontliner', posisi_jabatan: 'Vice Head', status_kerja: 'Tetap' },
    { nip: 'EMA.004', nama: 'FUJI DAME', cabang: 'Cikampek', sub_divisi: 'Frontliner', posisi_jabatan: 'Head', status_kerja: 'Resign' },
    { nip: 'EMA.005', nama: 'SATPAM NON FL', cabang: 'Subang', sub_divisi: 'Security', posisi_jabatan: 'Staff', status_kerja: 'Tetap' },
    { nip: 'EMA.006', nama: 'AAN AMANAH', sub_divisi: 'Staf Finance', posisi_jabatan: 'Staff', status_kerja: 'Tetap' },
    { nip: 'EMA.007', nama: 'DEBI CHECKER', sub_divisi: 'Admin Checker', posisi_jabatan: 'Staff', status_kerja: 'Tetap' },
  ],
};

let currentPayload = STAFF_PAYLOAD;
const server = http.createServer((req, res) => {
  if (req.headers['x-api-key'] !== 'staff_cs_test_key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(currentPayload));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.STAFF_API_BASE_URL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.close();
  await closeDb();
  await database.drop();
  rmSync(dir, { recursive: true, force: true });
});

const apiKeyActor = { id: 'key:crm', type: 'apikey', role: 'branch_app', cabang: null };
const adminActor = { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null };
const callCs = (method, path, query = '', actor = adminActor) =>
  csRepo.handle({ method, segments: path ? path.split('/').filter(Boolean) : [], query: new URLSearchParams(query), actor });

test('mapFrontlinerRole and mapStaffCsCluster map all 6 official clusters', () => {
  assert.deepEqual(mapFrontlinerRole('Staff'), { jabatan: 'CS', role: 'cs' });
  assert.deepEqual(mapFrontlinerRole('Koordinator'), { jabatan: 'Koordinator', role: 'koordinator' });
  assert.deepEqual(mapFrontlinerRole('Vice Head'), { jabatan: 'Vice Head', role: 'vice_head' });
  assert.deepEqual(mapFrontlinerRole('Head'), { jabatan: 'Head Store', role: 'headstore' });
  assert.equal(mapFrontlinerRole('Manager (MG)'), null);
  assert.deepEqual(mapStaffCsCluster('Admin Finence', 'Staff'), { jabatan: 'Staff', role: 'finance' });
  assert.deepEqual(mapStaffCsCluster('Finance', 'Manager (MG)'), { jabatan: 'Manager (MG)', role: 'finance' });
  assert.deepEqual(mapStaffCsCluster('Pengecekkan Emas', 'Staff'), { jabatan: 'Staff', role: 'checker' });
  assert.equal(mapStaffCsCluster('Security', 'Staff'), null);
});

test('syncCsFromStaffApi upserts karyawan, clusters 6 roles, and preserves legacy IDs', async () => {
  // Legacy CS row linked to Ionbit & MonCS with same NIP as EMA.001.
  await run(
    "INSERT INTO customer_services (external_id, moncs_staff_id, nip, name, status_aktif) VALUES ('55', 'moncs-uuid-1', 'EMA.001', 'OLD NAME', 1)",
  );

  const out = await syncCsFromStaffApi();
  assert.equal(out.staffFetched, 7);
  assert.equal(out.totalFrontliner, 6); // Security excluded
  assert.deepEqual(out.byRole, { cs: 1, koordinator: 1, vice_head: 1, headstore: 1, finance: 1, checker: 1 });

  // All 7 employees exist in karyawan.
  assert.equal((await get('SELECT COUNT(*) AS n FROM karyawan')).n, 7);

  // Legacy IDs preserved on EMA.001 while name/email/cabang/jabatan/role updated.
  const cs1 = await get("SELECT * FROM customer_services WHERE nip = 'EMA.001'");
  assert.equal(cs1.external_id, '55');
  assert.equal(cs1.moncs_staff_id, 'moncs-uuid-1');
  assert.equal(cs1.name, 'A KAMILA APRIANI');
  assert.equal(cs1.email, 'kamila@rajaemas.id');
  assert.equal(cs1.outlet_name, 'Subang');
  assert.equal(cs1.jabatan, 'CS');
  assert.equal(cs1.role, 'cs');
  assert.equal(cs1.status_aktif, 1);

  const fin = await get("SELECT * FROM customer_services WHERE nip = 'EMA.006'");
  assert.equal(fin.jabatan, 'Staff');
  assert.equal(fin.role, 'finance');
  assert.equal(fin.outlet_name, 'RAJA EMAS - PUSAT');

  // Resigned Head Store has status_aktif = 0 and is hidden from API key.
  const stats = await callCs('GET', 'stats', '', adminActor);
  assert.equal(stats.total, 6);
  assert.equal(stats.aktif, 5);
  assert.deepEqual(stats.byRole, { cs: 1, koordinator: 1, vice_head: 1, headstore: 1, finance: 1, checker: 1, lainnya: 0 });
  assert.deepEqual(stats.byRoleAktif, { cs: 1, koordinator: 1, vice_head: 1, headstore: 0, finance: 1, checker: 1, lainnya: 0 });

  const apiKeyList = await callCs('GET', '', 'role=headstore', apiKeyActor);
  assert.equal(apiKeyList.total, 0);

  const adminHead = await callCs('GET', '', 'role=headstore', adminActor);
  assert.equal(adminHead.total, 1);
  assert.equal(adminHead.data[0].jabatan, 'Head Store');
  assert.equal(adminHead.data[0].status_aktif, 0);

  // Local sync is idempotent and soft-deactivates employees who leave the 6 clusters.
  const local = await syncCsFromKaryawan();
  assert.equal(local.inserted, 0);
  assert.equal(local.updated, 6);
  assert.equal(local.deactivated, 0);

  await run("UPDATE karyawan SET divisi = 'IT' WHERE nip = 'EMA.007'");
  const afterMove = await syncCsFromKaryawan();
  assert.equal(afterMove.deactivated, 1);
  assert.equal((await get("SELECT status_aktif FROM customer_services WHERE nip = 'EMA.007'")).status_aktif, 0);
  // Restore EMA.007 back to Admin Checker for subsequent assertions.
  await run("UPDATE karyawan SET divisi = 'Admin Checker' WHERE nip = 'EMA.007'");
  await syncCsFromKaryawan();
  assert.equal((await get("SELECT status_aktif FROM customer_services WHERE nip = 'EMA.007'")).status_aktif, 1);

  // pruneIonbitCs removes only Ionbit-only legacy rows (no NIP and no MonCS link).
  await run("INSERT INTO customer_services (external_id, name, status_aktif) VALUES ('999', 'LEGACY IONBIT', 1)");
  const pruned = await pruneIonbitCs();
  assert.equal(pruned.deleted, 1);
  assert.equal(pruned.remaining, 6);

  // Soft-deactivate employees removed from API Staff (and propagate to customer_services).
  currentPayload = { total: 6, data: STAFF_PAYLOAD.data.filter((r) => r.nip !== 'EMA.002') };
  const afterRemove = await syncCsFromStaffApi();
  assert.equal(afterRemove.karyawanDeactivated, 1);
  assert.equal(afterRemove.karyawanGuardSkipped, false);
  assert.equal((await get("SELECT status_aktif FROM karyawan WHERE nip = 'EMA.002'")).status_aktif, 0);
  assert.equal((await get("SELECT status_aktif FROM customer_services WHERE nip = 'EMA.002'")).status_aktif, 0);

  // Safety guard skips mass deactivation if API Staff returns <80% of active rows.
  currentPayload = { total: 1, data: [STAFF_PAYLOAD.data[0]] };
  const guarded = await syncCsFromStaffApi();
  assert.equal(guarded.karyawanDeactivated, 0);
  assert.equal(guarded.karyawanGuardSkipped, true);
  assert.equal((await get("SELECT status_aktif FROM karyawan WHERE nip = 'EMA.003'")).status_aktif, 1);

  // Schema corruption guard rejects column-shifted payloads (sub_divisi starting with "PT ").
  currentPayload = {
    total: 2,
    data: [
      { nip: 'EMA.901', nama: 'SHIFTED ROW', sub_divisi: 'PT Raja Emas Indonesia', posisi: 'Frontliner', grade: 'Customer Service' },
      { nip: 'EMA.902', nama: 'NORMAL ROW', sub_divisi: 'Frontliner', posisi_jabatan: 'Staff' },
    ],
  };
  await assert.rejects(() => syncCsFromStaffApi(), /kolom bergeser/);
  assert.equal(await get("SELECT id FROM karyawan WHERE nip = 'EMA.901'"), undefined);
  currentPayload = STAFF_PAYLOAD;
});

test('v11 database upgrades cleanly to v12 adding jabatan, role, and unique nip index', async () => {
  await run('DROP INDEX uq_cs_nip');
  await run('DROP INDEX idx_cs_role');
  await run('ALTER TABLE customer_services DROP COLUMN role');
  await run('ALTER TABLE customer_services DROP COLUMN jabatan');
  await run('UPDATE skema SET versi = 11');
  await initDb();
  assert.equal(SCHEMA_VERSION, 12);
  assert.equal((await get('SELECT versi FROM skema')).versi, 12);
  const cols = await all("SELECT column_name FROM information_schema.columns WHERE table_name = 'customer_services' AND column_name IN ('jabatan', 'role')");
  assert.equal(cols.length, 2);
});
