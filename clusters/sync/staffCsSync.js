// Frontliner Customer Service sync from API Data Staff (https://api-staff.rajaemas.cloud/api/staff)
// and/or local `karyawan` table.
// Clusters employees from API Staff into 6 official operational roles (ber-NIP only):
//   1. CS          (role: 'cs')          <- Frontliner / Staff
//   2. Koordinator (role: 'koordinator') <- Frontliner / Koordinator
//   3. Vice Head   (role: 'vice_head')   <- Frontliner / Vice Head
//   4. Head Store  (role: 'headstore')   <- Frontliner / Head
//   5. Finance     (role: 'finance')     <- Divisi Finance / Admin Finance / Admin Finence / Staf(f) Finance
//   6. Checker     (role: 'checker')     <- Divisi Admin Checker / Pengecekkan Emas
// Preserves any existing external_id (crm_cs_id) and moncs_staff_id links.
import { all, get, run, transaction } from '../dbManager.js';
import { decryptJson, PURPOSE } from '../cryptoVault.js';
import { nowIso } from '../handlers/common.js';
import { runImport } from '../import/importer.js';

const DEFAULT_BASE_URL = 'https://api-staff.rajaemas.cloud';
const DEFAULT_TIMEOUT_MS = 90_000;
const SOURCE = 'staff_api';
const RESOURCE = 'customer_services';

let syncing = false;

export function getStaffCsConfig() {
  const baseUrl = String(process.env.STAFF_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.STAFF_API_KEY || '').trim();
  const allowLocal = process.env.STAFF_ALLOW_LOCAL === '1';
  return { baseUrl, apiKey, configured: Boolean(apiKey), allowLocal };
}

function assertSafeUrl(raw, allowLocal) {
  let u;
  try { u = new URL(raw); } catch { throw Object.assign(new Error('STAFF_API_BASE_URL tidak valid'), { status: 400 }); }
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(allowLocal && isLocal && u.protocol === 'http:')) {
    throw Object.assign(new Error('STAFF_API_BASE_URL wajib memakai https://'), { status: 400 });
  }
  return u.toString();
}

/**
 * Maps a Frontliner `posisi_jabatan` value to one of the 4 official CS clusters.
 * Returns null if the role does not belong to the Frontliner CS clusters.
 */
export function mapFrontlinerRole(posisiJabatan) {
  const s = String(posisiJabatan ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return null;
  if (s === 'staff' || s === 'cs' || s === 'customer service') return { jabatan: 'CS', role: 'cs' };
  if (s === 'koordinator' || s === 'coordinator') return { jabatan: 'Koordinator', role: 'koordinator' };
  if (s === 'vice head' || s === 'wakil kepala toko') return { jabatan: 'Vice Head', role: 'vice_head' };
  if (s === 'head' || s === 'head store' || s === 'headstore' || s === 'kepala toko') return { jabatan: 'Head Store', role: 'headstore' };
  return null;
}

/**
 * Maps an employee's `divisi` + `jabatan` to one of the 6 official operational CS clusters.
 * Returns null if the employee does not belong to any cluster.
 */
export function mapStaffCsCluster(divisi, posisiJabatan) {
  const div = String(divisi ?? '').trim().toLowerCase();
  if (div.includes('frontliner')) return mapFrontlinerRole(posisiJabatan);
  const rawJab = String(posisiJabatan ?? '').trim().replace(/\s+/g, ' ');
  if (/(finance|finence)/.test(div)) return { jabatan: rawJab || 'Staff', role: 'finance' };
  if (/(checker|pengecekkan|pengecekan)/.test(div)) return { jabatan: rawJab || 'Staff', role: 'checker' };
  return null;
}

const isFrontlinerDivisi = (divisi) => String(divisi ?? '').trim().toLowerCase().includes('frontliner');

function safeEmailFromEncrypted(enc) {
  if (!enc) return null;
  try {
    const obj = decryptJson(enc, PURPOSE.EMPLOYEE_PII);
    return obj?.email ? String(obj.email).trim() : null;
  } catch { return null; }
}

/** Upserts clustered employees (Frontliner + Finance + Checker) from `karyawan` into `customer_services` by NIP. */
async function syncFromKaryawanTx(now) {
  const employees = await all(
    `SELECT id, nip, nama_lengkap, divisi, jabatan, cabang_toko, status_aktif, data_sensitif_enc
     FROM karyawan
     WHERE lower(COALESCE(divisi, '')) ~ '(frontliner|finance|finence|checker|pengecekkan|pengecekan)'`,
  );
  const byRole = { cs: 0, koordinator: 0, vice_head: 0, headstore: 0, finance: 0, checker: 0 };
  const seenNips = new Set();
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const emp of employees) {
    const mapped = mapStaffCsCluster(emp.divisi, emp.jabatan);
    if (!mapped || !emp.nip) { skipped++; continue; }
    seenNips.add(emp.nip);
    byRole[mapped.role]++;
    const email = safeEmailFromEncrypted(emp.data_sensitif_enc);
    const existing = await get('SELECT id FROM customer_services WHERE nip = ?', [emp.nip]);
    const outletName = emp.cabang_toko ?? ((mapped.role === 'finance' || mapped.role === 'checker') ? 'RAJA EMAS - PUSAT' : null);

    await run(
      `INSERT INTO customer_services (nip, name, email, outlet_name, jabatan, role, karyawan_id, status_aktif, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (nip) WHERE nip IS NOT NULL DO UPDATE SET
         name = excluded.name,
         email = COALESCE(excluded.email, customer_services.email),
         outlet_name = COALESCE(excluded.outlet_name, customer_services.outlet_name),
         jabatan = excluded.jabatan,
         role = excluded.role,
         karyawan_id = excluded.karyawan_id,
         status_aktif = excluded.status_aktif,
         updated_at = excluded.updated_at`,
      [emp.nip, emp.nama_lengkap, email, outletName, mapped.jabatan, mapped.role, emp.id, emp.status_aktif ?? 1, now, now],
    );
    if (existing) updated++;
    else inserted++;
  }
  let deactivated = 0;
  if (seenNips.size > 0) {
    deactivated = await run(
      `UPDATE customer_services
       SET status_aktif = 0, updated_at = ?
       WHERE karyawan_id IS NOT NULL AND nip IS NOT NULL AND status_aktif = 1
         AND NOT (nip = ANY(?))`,
      [now, Array.from(seenNips)],
    );
  }
  return { totalFrontliner: inserted + updated, inserted, updated, skipped, deactivated, byRole };
}

export async function getStaffCsStatus() {
  const { configured, baseUrl } = getStaffCsConfig();
  const [state, counts] = await Promise.all([
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]),
    get(`SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
                COUNT(*) FILTER (WHERE status_aktif = 0) AS nonaktif
         FROM karyawan`),
  ]);
  return {
    configured,
    baseUrl,
    running: syncing,
    lastStatus: state?.last_status ?? 'never',
    lastError: state?.last_error ?? null,
    lastCount: state?.last_count ?? 0,
    totalSynced: state?.total_synced ?? 0,
    lastFinishedAt: state?.last_finished_at ?? null,
    karyawan: {
      total: Number(counts?.total ?? 0),
      aktif: Number(counts?.aktif ?? 0),
      nonaktif: Number(counts?.nonaktif ?? 0),
    },
  };
}

/** Clusters existing local `karyawan` Frontliners into `customer_services` (no external HTTP call). */
export async function syncCsFromKaryawan() {
  if (syncing) throw Object.assign(new Error('sinkronisasi CS sedang berjalan'), { status: 409 });
  syncing = true;
  const startedAt = nowIso();
  try {
    const now = nowIso();
    const out = await transaction(() => syncFromKaryawanTx(now));
    await run(
      `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, last_count, total_synced, updated_at)
       VALUES (?, ?, ?, ?, 'ok', NULL, ?, ?, ?)
       ON CONFLICT (source, resource) DO UPDATE SET
         last_started_at = excluded.last_started_at,
         last_finished_at = excluded.last_finished_at,
         last_status = 'ok',
         last_error = NULL,
         last_count = excluded.last_count,
         total_synced = excluded.total_synced,
         updated_at = excluded.updated_at`,
      [SOURCE, RESOURCE, startedAt, now, out.totalFrontliner, out.totalFrontliner, now],
    );
    return { source: 'karyawan_local', syncedAt: now, ...out };
  } catch (err) {
    await run(
      `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, updated_at)
       VALUES (?, ?, ?, ?, 'error', ?, ?)
       ON CONFLICT (source, resource) DO UPDATE SET
         last_finished_at = excluded.last_finished_at,
         last_status = 'error',
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      [SOURCE, RESOURCE, startedAt, nowIso(), String(err?.message ?? err).slice(0, 500), nowIso()],
    ).catch(() => {});
    throw err;
  } finally {
    syncing = false;
  }
}

/** Fetches GET /api/staff -> upserts `karyawan` -> clusters Frontliners into `customer_services`. */
export async function syncCsFromStaffApi({ actor = { id: 'dashboard:admin', type: 'dashboard', role: 'admin', cabang: null }, timeoutMs = Number(process.env.STAFF_API_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS } = {}) {
  if (syncing) throw Object.assign(new Error('sinkronisasi CS sedang berjalan'), { status: 409 });
  const { baseUrl, apiKey, configured, allowLocal } = getStaffCsConfig();
  if (!configured) {
    throw Object.assign(new Error('STAFF_API_KEY belum diisi di .env server (gunakan "Sync dari Karyawan lokal" atau isi STAFF_API_KEY)'), { status: 400 });
  }
  const url = assertSafeUrl(`${baseUrl}/api/staff`, allowLocal);

  syncing = true;
  const startedAt = nowIso();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-API-Key': apiKey, Accept: 'application/json', 'User-Agent': 'rapig-core' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`API Staff menjawab HTTP ${res.status}`);
    const body = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : (Array.isArray(body) ? body : []);
    if (!rows.length) throw new Error('API Staff tidak mengembalikan data');

    // Schema sanity guard: abort if API Staff spreadsheet columns are shifted (e.g. sub_divisi starts with "PT ").
    const shiftedCount = rows.filter((r) => /^PT\.?\s/i.test(String(r?.sub_divisi ?? '').trim())).length;
    if (shiftedCount > 0 && shiftedCount >= Math.max(1, Math.floor(rows.length * 0.05))) {
      throw Object.assign(
        new Error(`Data API Staff terindikasi kolom bergeser (${shiftedCount} dari ${rows.length} baris memiliki sub_divisi diawali "PT "). Sinkronisasi dibatalkan agar data karyawan & CS tidak rusak — perbaiki sumber api-staff.rajaemas.cloud terlebih dahulu.`),
        { status: 502 },
      );
    }

    // 1. Upsert all employees into `karyawan` (preserves encrypted PII & HR metadata).
    const importResult = await runImport(Buffer.from(JSON.stringify(rows)), { commit: true, actor, target: 'karyawan' });

    // 1b. Soft-deactivate employees whose NIP is no longer returned by API Staff (with >=80% safety guard).
    const now = nowIso();
    const fetchedNips = [...new Set(rows.map((r) => String(r?.nip ?? '').trim()).filter(Boolean))];
    const { n: activeBefore } = await get('SELECT COUNT(*) AS n FROM karyawan WHERE status_aktif = 1');
    let karyawanDeactivated = 0;
    let karyawanGuardSkipped = false;
    if (fetchedNips.length > 0 && (Number(activeBefore) === 0 || fetchedNips.length >= Math.floor(Number(activeBefore) * 0.8))) {
      karyawanDeactivated = await run(
        `UPDATE karyawan
         SET status_aktif = 0, updated_at = ?
         WHERE status_aktif = 1 AND nip IS NOT NULL AND NOT (nip = ANY(?))`,
        [now, fetchedNips],
      );
    } else {
      karyawanGuardSkipped = true;
    }

    // 2. Cluster Frontliners into `customer_services` (propagates status_aktif=0 from `karyawan`).
    const csOut = await transaction(() => syncFromKaryawanTx(now));

    await run(
      `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, last_count, total_synced, updated_at)
       VALUES (?, ?, ?, ?, 'ok', NULL, ?, ?, ?)
       ON CONFLICT (source, resource) DO UPDATE SET
         last_started_at = excluded.last_started_at,
         last_finished_at = excluded.last_finished_at,
         last_status = 'ok',
         last_error = NULL,
         last_count = excluded.last_count,
         total_synced = excluded.total_synced,
         updated_at = excluded.updated_at`,
      [SOURCE, RESOURCE, startedAt, now, csOut.totalFrontliner, csOut.totalFrontliner, now],
    );
    return {
      source: 'api_staff',
      syncedAt: now,
      staffFetched: rows.length,
      karyawanImport: importResult.clusters.karyawan,
      karyawanDeactivated,
      karyawanGuardSkipped,
      ...csOut,
    };
  } catch (err) {
    await run(
      `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, updated_at)
       VALUES (?, ?, ?, ?, 'error', ?, ?)
       ON CONFLICT (source, resource) DO UPDATE SET
         last_finished_at = excluded.last_finished_at,
         last_status = 'error',
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      [SOURCE, RESOURCE, startedAt, nowIso(), String(err?.message ?? err).slice(0, 500), nowIso()],
    ).catch(() => {});
    throw err;
  } finally {
    syncing = false;
  }
}

export { isFrontlinerDivisi };

/** Removes legacy Ionbit-only CS rows (no NIP and no Monitoring CS staff link). */
export async function pruneIonbitCs() {
  const deleted = await run(
    'DELETE FROM customer_services WHERE external_id IS NOT NULL AND nip IS NULL AND moncs_staff_id IS NULL',
  );
  const { n: remaining } = await get('SELECT COUNT(*) AS n FROM customer_services');
  return { deleted, remaining };
}
