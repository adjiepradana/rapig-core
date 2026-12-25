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
const RESOURCE_RESIGN = 'karyawan_resign';

let syncing = false;
let syncingResign = false;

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
  if (s === 'vice head' || s === 'vice head store' || s === 'wakil kepala toko') return { jabatan: 'Vice Head', role: 'vice_head' };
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
  const [state, resignState, counts, resignCounts] = await Promise.all([
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]),
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_RESIGN]),
    get(`SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
                COUNT(*) FILTER (WHERE status_aktif = 0) AS nonaktif
         FROM karyawan`),
    get(`SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE k.status_aktif = 1) AS linked_aktif,
                COUNT(*) FILTER (WHERE k.status_aktif = 0) AS linked_nonaktif
         FROM karyawan_resign r
         LEFT JOIN karyawan k ON k.id = r.karyawan_id`),
  ]);
  return {
    configured,
    baseUrl,
    running: syncing,
    runningResign: syncingResign,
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
    resign: {
      total: Number(resignCounts?.total ?? 0),
      linkedAktif: Number(resignCounts?.linked_aktif ?? 0),
      linkedNonaktif: Number(resignCounts?.linked_nonaktif ?? 0),
      lastStatus: resignState?.last_status ?? 'never',
      lastError: resignState?.last_error ?? null,
      lastCount: resignState?.last_count ?? 0,
      lastFinishedAt: resignState?.last_finished_at ?? null,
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

/**
 * Fetches GET /api/resign -> upserts plain HR resign fields into `karyawan_resign`.
 * Soft-links `karyawan_id` when NIP matches `karyawan`, without modifying active `karyawan` rows.
 */
export async function syncResignFromStaffApi({ timeoutMs = Number(process.env.STAFF_API_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS } = {}) {
  if (syncingResign) throw Object.assign(new Error('sinkronisasi data resign sedang berjalan'), { status: 409 });
  const { baseUrl, apiKey, configured, allowLocal } = getStaffCsConfig();
  if (!configured) {
    throw Object.assign(new Error('STAFF_API_KEY belum diisi di .env server'), { status: 400 });
  }
  const url = assertSafeUrl(`${baseUrl}/api/resign`, allowLocal);

  syncingResign = true;
  const startedAt = nowIso();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-API-Key': apiKey, Accept: 'application/json', 'User-Agent': 'rapig-core' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`API Staff /api/resign menjawab HTTP ${res.status}`);
    const body = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : (Array.isArray(body) ? body : []);
    if (!rows.length) throw new Error('API Staff /api/resign tidak mengembalikan data');

    // Sanity guard against shifted spreadsheet columns (e.g. penempatan_cabang / jabatan starts with "PT ").
    const shiftedCount = rows.filter((r) =>
      /^PT\.?\s/i.test(String(r?.penempatan_cabang ?? '').trim()) || /^PT\.?\s/i.test(String(r?.jabatan ?? '').trim()),
    ).length;
    if (shiftedCount > 0 && shiftedCount >= Math.max(1, Math.floor(rows.length * 0.05))) {
      throw Object.assign(
        new Error(`Data API Staff resign terindikasi kolom bergeser (${shiftedCount} dari ${rows.length} baris). Sinkronisasi dibatalkan agar arsip resign tidak rusak.`),
        { status: 502 },
      );
    }

    const clean = (v) => {
      const s = String(v ?? '').trim();
      return s || null;
    };
    const dedup = new Map();
    let skipped = 0;
    for (const r of rows) {
      const nip = clean(r?.nip);
      const nama = clean(r?.nama);
      if (!nip || !nama) { skipped++; continue; }
      dedup.set(nip, {
        nip,
        nama_lengkap: nama,
        jabatan: clean(r?.jabatan),
        cabang_toko: clean(r?.penempatan_cabang),
        provinsi: clean(r?.provinsi),
        tanggal_masuk: clean(r?.tanggal_masuk),
        tanggal_resign: clean(r?.tanggal_resign),
        alasan_resign: clean(r?.alasan_resign),
        masa_kerja: clean(r?.masa_kerja),
        tempat_lahir: clean(r?.tempat_lahir),
        tanggal_lahir: clean(r?.tanggal_lahir),
        usia: clean(r?.usia),
        alamat: clean(r?.alamat),
        no_hp: clean(r?.no_hp),
        email: clean(r?.email),
      });
    }

    const items = [...dedup.values()];
    const nips = items.map((x) => x.nip);
    const now = nowIso();
    let inserted = 0;
    let updated = 0;
    let overlapAktif = 0;
    let overlapNonaktif = 0;
    let karyawanPruned = 0;

    await transaction(async () => {
      const [existingRows, krRows] = await Promise.all([
        all('SELECT nip FROM karyawan_resign WHERE nip = ANY(?)', [nips]),
        all('SELECT id, nip, status_aktif FROM karyawan WHERE nip = ANY(?)', [nips]),
      ]);
      const existedSet = new Set(existingRows.map((x) => x.nip));
      const krByNip = new Map(krRows.map((x) => [x.nip, x]));

      for (const item of items) {
        const kr = krByNip.get(item.nip) ?? null;
        if (kr) {
          if (kr.status_aktif === 1) overlapAktif++;
          else overlapNonaktif++;
        }
        await run(
          `INSERT INTO karyawan_resign (
             nip, nama_lengkap, jabatan, cabang_toko, provinsi,
             tanggal_masuk, tanggal_resign, alasan_resign, masa_kerja,
             tempat_lahir, tanggal_lahir, usia, alamat, no_hp, email,
             karyawan_id, data_sensitif_enc, synced_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT (nip) DO UPDATE SET
             nama_lengkap = excluded.nama_lengkap,
             jabatan = COALESCE(excluded.jabatan, karyawan_resign.jabatan),
             cabang_toko = COALESCE(excluded.cabang_toko, karyawan_resign.cabang_toko),
             provinsi = COALESCE(excluded.provinsi, karyawan_resign.provinsi),
             tanggal_masuk = COALESCE(excluded.tanggal_masuk, karyawan_resign.tanggal_masuk),
             tanggal_resign = COALESCE(excluded.tanggal_resign, karyawan_resign.tanggal_resign),
             alasan_resign = excluded.alasan_resign,
             masa_kerja = COALESCE(excluded.masa_kerja, karyawan_resign.masa_kerja),
             tempat_lahir = excluded.tempat_lahir,
             tanggal_lahir = excluded.tanggal_lahir,
             usia = excluded.usia,
             alamat = excluded.alamat,
             no_hp = excluded.no_hp,
             email = excluded.email,
             karyawan_id = excluded.karyawan_id,
             data_sensitif_enc = NULL,
             synced_at = excluded.synced_at,
             updated_at = excluded.updated_at`,
          [
            item.nip, item.nama_lengkap, item.jabatan, item.cabang_toko, item.provinsi,
            item.tanggal_masuk, item.tanggal_resign, item.alasan_resign, item.masa_kerja,
            item.tempat_lahir, item.tanggal_lahir, item.usia, item.alamat, item.no_hp, item.email,
            kr?.status_aktif === 1 ? kr.id : null, now, now, now,
          ],
        );
        if (existedSet.has(item.nip)) updated++;
        else inserted++;
      }

      // Remove inactive karyawan rows already archived in karyawan_resign (avoid duplicates across tables).
      const toPrune = krRows.filter((k) => k.status_aktif === 0).map((k) => k.id);
      if (toPrune.length > 0) {
        await run('UPDATE customer_services SET karyawan_id = NULL, status_aktif = 0, updated_at = ? WHERE karyawan_id = ANY(?)', [now, toPrune]);
        await run('UPDATE karyawan_resign SET karyawan_id = NULL, updated_at = ? WHERE karyawan_id = ANY(?)', [now, toPrune]);
        karyawanPruned = await run('DELETE FROM karyawan WHERE status_aktif = 0 AND id = ANY(?)', [toPrune]);
      }
    });

    const { n: totalInDb } = await get('SELECT COUNT(*) AS n FROM karyawan_resign');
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
      [SOURCE, RESOURCE_RESIGN, startedAt, now, items.length, Number(totalInDb ?? items.length), now],
    );
    return {
      source: 'api_staff_resign',
      syncedAt: now,
      fetched: rows.length,
      inserted,
      updated,
      skipped,
      totalInDb: Number(totalInDb ?? 0),
      overlapAktif,
      overlapNonaktif,
      karyawanPruned,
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
      [SOURCE, RESOURCE_RESIGN, startedAt, nowIso(), String(err?.message ?? err).slice(0, 500), nowIso()],
    ).catch(() => {});
    throw err;
  } finally {
    syncingResign = false;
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
