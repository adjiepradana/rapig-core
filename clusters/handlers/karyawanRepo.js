// Karyawan: every employee of every division, one table, one API.
//  - API keys bound to a branch only see and change employees of that cabang_toko; other API keys see employees
//    of all branches, but nobody without a branch (head office). Signed-in users see everyone.
//  - data_sensitif (NIK, alamat, rekening, ...) is stored AES-256-GCM encrypted and only decrypted for admins
//    that explicitly ask for it (?include_sensitive=1).
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import { encryptJson, decryptJson, PURPOSE } from '../cryptoVault.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, notFound, forbidden, nowIso,
} from './common.js';

const GROUPABLE = ['divisi', 'jabatan', 'kategori_jabatan', 'cabang_toko', 'perusahaan', 'provinsi', 'kota', 'kecamatan'];
const FILTERS = [...GROUPABLE, 'status_aktif'];

const SPEC = {
  nip: { type: 'string', required: true, max: 32, pattern: /^[A-Za-z0-9.\-]+$/ },
  nama_lengkap: { type: 'string', required: true, max: 120 },
  divisi: { type: 'string', max: 80 }, // divisi and jabatan: any value, as the imported data names it
  jabatan: { type: 'string', max: 80 },
  kategori_jabatan: { type: 'string', max: 80 },
  cabang_toko: { type: 'string', max: 120 }, // empty = not at a branch
  perusahaan: { type: 'string', max: 120 },
  provinsi: { type: 'string', max: 80 },
  kota: { type: 'string', max: 120 },
  kecamatan: { type: 'string', max: 80 },
  status_aktif: { type: 'bool' },
  profil_json: { type: 'object', maxBytes: 4096 },
  data_sensitif: { type: 'object', maxBytes: 4096 },
};
const INSERT_TYPES = {
  ...Object.fromEntries(['nip', 'nama_lengkap', ...GROUPABLE, 'data_sensitif_enc'].map((k) => [k, 'text'])),
  profil_json: 'jsonb',
  status_aktif: 'smallint',
};
const orEmpty = (col) => `COALESCE(${col}, 'Tidak diisi')`;

const getRow = (id) => get('SELECT * FROM karyawan WHERE id = ?', [id]);

/** The part of the table an actor may see, as an extra for buildWhere. */
function visibleTo(actor) {
  if (actor.cabang) return [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]];
  return actor.type === 'apikey' ? [['cabang_toko IS NOT NULL', {}]] : [];
}

function assertBranch(actor, cabang) {
  if (actor.cabang && actor.cabang !== cabang) throw forbidden(`API key is bound to cabang "${actor.cabang}"`);
  if (actor.type === 'apikey' && !cabang) throw forbidden('API keys only have access to employees of a branch (cabang_toko)');
}

function assertWritable(v, actor) {
  if (v.data_sensitif && actor.type === 'apikey') throw forbidden('API keys may not write data_sensitif');
}

function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read data_sensitif');
  return true;
}

function present({ data_sensitif_enc, ...row }, reveal = false) {
  row.grade = row.kategori_jabatan ?? null;
  row.profil_json = row.profil_json ?? null;
  row.has_data_sensitif = Boolean(data_sensitif_enc);
  if (reveal && data_sensitif_enc) {
    try { row.data_sensitif = decryptJson(data_sensitif_enc, PURPOSE.EMPLOYEE_PII); }
    catch { row.data_sensitif = null; row.data_sensitif_error = 'decryption failed (integrity check)'; }
  }
  return row;
}

function normalizeKrQuery(query) {
  const grade = (query.get('grade') ?? '').trim();
  if (!grade || query.get('kategori_jabatan')) return query;
  const copy = new URLSearchParams(query);
  copy.set('kategori_jabatan', grade);
  return copy;
}

async function list(query, actor) {
  const reveal = wantsReveal(query, actor);
  const extra = visibleTo(actor);
  if (actor.type === 'apikey' && !query.get('status_aktif')) extra.push(['status_aktif = 1', {}]);
  const { where, params } = buildWhere(normalizeKrQuery(query), FILTERS, { like: ['nama_lengkap', 'nip'], extra });
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM karyawan ${where}`, params);
  const rows = await all(`SELECT * FROM karyawan ${where} ORDER BY lower(nama_lengkap), id LIMIT :limit OFFSET :offset`, { ...params, limit, offset });
  return { data: rows.map((r) => present(r, reveal)), total, limit, offset };
}

async function stats(query, actor) {
  const rawGroup = query.get('group_by') || 'divisi';
  const groupBy = rawGroup === 'grade' ? 'kategori_jabatan' : rawGroup;
  const extra = visibleTo(actor);
  if (actor.type === 'apikey' && !query.get('status_aktif')) extra.push(['status_aktif = 1', {}]);
  const { where, params } = buildWhere(normalizeKrQuery(query), FILTERS, { like: ['nama_lengkap', 'nip'], extra });
  if (groupBy === 'matrix') {
    return {
      group_by: 'divisi x kota',
      data: await all(`SELECT ${orEmpty('divisi')} AS divisi, ${orEmpty('kota')} AS kota, COUNT(*) AS total
                       FROM karyawan ${where} GROUP BY 1, 2 ORDER BY 1, total DESC, 2`, params),
    };
  }
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}, matrix`);
  const rows = await all(`SELECT ${orEmpty(groupBy)} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif
                          FROM karyawan ${where} GROUP BY 1 ORDER BY total DESC, key`, params);
  if (groupBy !== 'jabatan') {
    const byKey = new Map(rows.map((r) => [r.key, (r.per_jabatan = {})]));
    for (const r of await all(`SELECT ${orEmpty(groupBy)} AS key, ${orEmpty('jabatan')} AS jabatan, COUNT(*) AS n
                               FROM karyawan ${where} GROUP BY 1, 2 ORDER BY n DESC, 2`, params)) {
      if (byKey.has(r.key)) byKey.get(r.key)[r.jabatan] = r.n;
    }
  }
  return { group_by: groupBy, data: rows };
}

/** Validates and encrypts one new employee. Shared by the API and the bulk import. */
export function buildEmployee(body, actor) {
  const { data_sensitif, profil_json, ...v } = validate(body, SPEC);
  if (!v.divisi && !v.jabatan) throw new HttpError(422, 'VALIDATION_FAILED', 'validation failed', ['divisi or jabatan is required']);
  assertBranch(actor, v.cabang_toko);
  assertWritable({ data_sensitif }, actor);
  return {
    ...v,
    status_aktif: v.status_aktif ?? 1,
    profil_json: profil_json ?? null,
    data_sensitif_enc: data_sensitif ? encryptJson(data_sensitif, PURPOSE.EMPLOYEE_PII) : null,
  };
}
export const insertEmployees = (rows, suffix) => bulkInsert('karyawan', INSERT_TYPES, rows, suffix);

const stableObjEq = (a, b) => {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && String(a[k]) === String(b[k]));
};

/**
 * Merges incoming employee data into an existing row without wiping non-null fields with null.
 * Returns null when nothing actually changed (so importer reports 'skipped').
 */
export function mergeEmployee(existing, body, actor) {
  const incoming = buildEmployee(body, actor);
  let changed = false;
  const merged = { ...existing };

  for (const col of ['nama_lengkap', ...GROUPABLE]) {
    if (incoming[col] !== undefined && incoming[col] !== null && incoming[col] !== existing[col]) {
      merged[col] = incoming[col];
      changed = true;
    }
  }
  if (body.status_aktif !== undefined && incoming.status_aktif !== existing.status_aktif) {
    merged.status_aktif = incoming.status_aktif;
    changed = true;
  }
  if (body.profil_json && Object.keys(body.profil_json).length) {
    const nextProfil = { ...(existing.profil_json ?? {}), ...body.profil_json };
    if (!stableObjEq(existing.profil_json, nextProfil)) {
      merged.profil_json = nextProfil;
      changed = true;
    }
  }
  if (body.data_sensitif && Object.keys(body.data_sensitif).length) {
    let prevSecret = {};
    if (existing.data_sensitif_enc) {
      try { prevSecret = decryptJson(existing.data_sensitif_enc, PURPOSE.EMPLOYEE_PII) ?? {}; } catch { prevSecret = {}; }
    }
    const nextSecret = { ...prevSecret, ...body.data_sensitif };
    if (!existing.data_sensitif_enc || !stableObjEq(prevSecret, nextSecret)) {
      merged.data_sensitif_enc = encryptJson(nextSecret, PURPOSE.EMPLOYEE_PII);
      changed = true;
    }
  }
  return changed ? merged : null;
}

export async function updateEmployeeRows(rows) {
  if (!rows.length) return 0;
  const now = nowIso();
  return run(
    `UPDATE karyawan k SET
       nama_lengkap = d.nama_lengkap,
       divisi = d.divisi,
       jabatan = d.jabatan,
       kategori_jabatan = d.kategori_jabatan,
       cabang_toko = d.cabang_toko,
       perusahaan = d.perusahaan,
       provinsi = d.provinsi,
       kota = d.kota,
       kecamatan = d.kecamatan,
       status_aktif = d.status_aktif,
       profil_json = d.profil_json,
       data_sensitif_enc = d.data_sensitif_enc,
       updated_at = ?
     FROM unnest(
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[],
       ?::text[], ?::text[], ?::text[], ?::text[], ?::smallint[], ?::jsonb[], ?::text[]
     ) AS d (id, nama_lengkap, divisi, jabatan, kategori_jabatan, cabang_toko, perusahaan, provinsi, kota, kecamatan, status_aktif, profil_json, data_sensitif_enc)
     WHERE k.id = d.id`,
    [
      now,
      rows.map((r) => r.id),
      rows.map((r) => r.nama_lengkap),
      rows.map((r) => r.divisi ?? null),
      rows.map((r) => r.jabatan ?? null),
      rows.map((r) => r.kategori_jabatan ?? null),
      rows.map((r) => r.cabang_toko ?? null),
      rows.map((r) => r.perusahaan ?? null),
      rows.map((r) => r.provinsi ?? null),
      rows.map((r) => r.kota ?? null),
      rows.map((r) => r.kecamatan ?? null),
      rows.map((r) => r.status_aktif ?? 1),
      rows.map((r) => r.profil_json ?? null),
      rows.map((r) => r.data_sensitif_enc ?? null),
    ],
  );
}

async function create(body, actor) {
  const v = buildEmployee(body, actor);
  try { await insertEmployees([v]); }
  catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
  return { status: 201, body: { data: present(await get('SELECT * FROM karyawan WHERE nip = ?', [v.nip])) } };
}

/** The employee, if it exists and the actor may touch it. */
async function find(id, actor) {
  const row = await getRow(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  return row;
}

async function update(id, body, actor) {
  await find(id, actor);
  const { data_sensitif, ...v } = validate(body, SPEC, { partial: true });
  if (v.cabang_toko) assertBranch(actor, v.cabang_toko);
  assertWritable({ data_sensitif }, actor);
  if (data_sensitif) v.data_sensitif_enc = encryptJson(data_sensitif, PURPOSE.EMPLOYEE_PII);
  try {
    await run(`UPDATE karyawan SET ${Object.keys(v).map((k) => `${k} = :${k}`).join(', ')}, updated_at = :now WHERE id = :id`, { ...v, now: nowIso(), id });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
  return { data: present(await getRow(id)) };
}

/** Deactivates (status_aktif = 0). With ?permanen=1 an admin removes the row for good. */
async function remove(id, query, actor) {
  await find(id, actor);
  if (query.get('permanen') === '1') {
    if (actor.role !== 'admin') throw forbidden('only admin may delete employees permanently');
    await run('DELETE FROM karyawan WHERE id = ?', [id]);
    return { deleted: id };
  }
  await run('UPDATE karyawan SET status_aktif = 0, updated_at = ? WHERE id = ?', [nowIso(), id]);
  return { data: present(await getRow(id)) };
}

const RESIGN_GROUPABLE = ['provinsi', 'cabang_toko', 'jabatan'];

function presentResign({ data_sensitif_enc: _unused, ...row }) {
  return {
    id: row.id,
    nip: row.nip,
    nama: row.nama_lengkap,
    nama_lengkap: row.nama_lengkap,
    tanggal_resign: row.tanggal_resign ?? null,
    alasan_resign: row.alasan_resign ?? null,
    jabatan: row.jabatan ?? null,
    tanggal_masuk: row.tanggal_masuk ?? null,
    masa_kerja: row.masa_kerja ?? null,
    penempatan_cabang: row.cabang_toko ?? null,
    cabang_toko: row.cabang_toko ?? null,
    provinsi: row.provinsi ?? null,
    tempat_lahir: row.tempat_lahir ?? null,
    tanggal_lahir: row.tanggal_lahir ?? null,
    usia: row.usia ?? null,
    alamat: row.alamat ?? null,
    no_hp: row.no_hp ?? null,
    email: row.email ?? null,
    karyawan_id: row.karyawan_id ?? null,
    karyawan_status_aktif: row.karyawan_status_aktif ?? null,
    synced_at: row.synced_at,
  };
}

async function listResign(query, actor) {
  const { where, params } = buildWhere(query, RESIGN_GROUPABLE, { like: ['nama_lengkap', 'nip', 'alasan_resign'], extra: visibleTo(actor) });
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM karyawan_resign ${where}`, params);
  const rows = await all(
    `SELECT r.*, k.status_aktif AS karyawan_status_aktif
     FROM karyawan_resign r
     LEFT JOIN karyawan k ON k.id = r.karyawan_id
     ${where.replace(/(?<!:)\b(nama_lengkap|nip|provinsi|cabang_toko|jabatan|alasan_resign)\b/g, 'r.$1')}
     ORDER BY lower(r.nama_lengkap), r.id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map(presentResign), total, limit, offset };
}

async function statsResign(query, actor) {
  const groupBy = query.get('group_by') || 'provinsi';
  if (!RESIGN_GROUPABLE.includes(groupBy)) {
    throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${RESIGN_GROUPABLE.join(', ')}`);
  }
  const { where, params } = buildWhere(query, RESIGN_GROUPABLE, { like: ['nama_lengkap', 'nip', 'alasan_resign'], extra: visibleTo(actor) });
  const rows = await all(
    `SELECT ${orEmpty(groupBy)} AS key, COUNT(*) AS total
     FROM karyawan_resign ${where} GROUP BY 1 ORDER BY total DESC, key`,
    params,
  );
  return { group_by: groupBy, data: rows };
}

async function findResign(id, actor) {
  const row = await get(
    `SELECT r.*, k.status_aktif AS karyawan_status_aktif
     FROM karyawan_resign r LEFT JOIN karyawan k ON k.id = r.karyawan_id WHERE r.id = ?`,
    [id],
  );
  if (!row) throw notFound('resign employee');
  assertBranch(actor, row.cabang_toko);
  return row;
}

export async function handle({ method, segments, query, body, actor }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body, actor);
    } else {
      const id = parseId(idStr);
      if (method === 'GET') return { data: present(await find(id, actor), wantsReveal(query, actor)) };
      if (method === 'PATCH' || method === 'PUT') return update(id, body, actor);
      if (method === 'DELETE') return remove(id, query, actor);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'resign') {
    if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'resign data is read-only');
    if (!idStr) return listResign(query, actor);
    if (idStr === 'stats') return statsResign(query, actor);
    return { data: presentResign(await findResign(parseId(idStr), actor)) };
  }
  if (resource === 'stats' && method === 'GET') return stats(query, actor);
  throw notFound('route');
}

export async function summary() {
  const group = (col) => all(`SELECT ${col} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif FROM karyawan
                              WHERE ${col} IS NOT NULL GROUP BY 1 ORDER BY total DESC, key`);
  const [totals, byDivisi, byJabatan, byCabang, byKotaAll, byProvinsi] = await Promise.all([
    get(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
                COUNT(DISTINCT cabang_toko) AS "cabangCount" FROM karyawan`),
    group('divisi'),
    group('jabatan'),
    group('cabang_toko'),
    group('kota'),
    all("SELECT COALESCE(provinsi, 'Tidak diketahui') AS key, COUNT(*) AS total FROM karyawan GROUP BY 1 ORDER BY total DESC, key"),
  ]);
  return {
    ...totals,
    byDivisi,
    byJabatan,
    byCabang,
    byKota: byKotaAll.slice(0, 25),
    byProvinsi,
  };
}
