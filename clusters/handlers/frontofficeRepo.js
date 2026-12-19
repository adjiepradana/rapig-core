// Cluster 1 — Karyawan Frontoffice (cabang toko): table karyawan through the view frontoffice_employees.
// Branch-bound API keys only ever see / modify employees of their own cabang_toko.
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, notFound, forbidden, nowIso,
} from './common.js';

const FILTERS = ['provinsi', 'kota', 'kecamatan', 'jenis_pekerjaan', 'cabang_toko', 'perusahaan', 'sub_divisi', 'kategori_jabatan', 'status_aktif'];
const GROUPABLE = ['provinsi', 'kota', 'kecamatan', 'jenis_pekerjaan', 'cabang_toko', 'perusahaan', 'sub_divisi', 'kategori_jabatan'];

const SPEC = {
  nip: { type: 'string', required: true, max: 32, pattern: /^[A-Za-z0-9.\-]+$/ },
  nama_lengkap: { type: 'string', required: true, max: 120 },
  jenis_pekerjaan: { type: 'string', required: true, max: 80 }, // jabatan: any value, as the imported data names it
  cabang_toko: { type: 'string', required: true, max: 120 },
  perusahaan: { type: 'string', max: 120 },
  sub_divisi: { type: 'string', max: 80 },
  kategori_jabatan: { type: 'string', max: 80 },
  provinsi: { type: 'string', required: true, max: 80 },
  kota: { type: 'string', required: true, max: 80 },
  kecamatan: { type: 'string', required: true, max: 80 },
  status_aktif: { type: 'bool' },
};

const COLUMNS = `id, nip, nama_lengkap, jenis_pekerjaan, cabang_toko, perusahaan, sub_divisi, kategori_jabatan,
  provinsi, kota, kecamatan, status_aktif, created_at, updated_at`;
const INSERT_TYPES = { ...Object.fromEntries(Object.keys(SPEC).map((k) => [k, 'text'])), status_aktif: 'smallint' };

const getById = (id) => get(`SELECT ${COLUMNS} FROM frontoffice_employees WHERE id = ?`, [id]);

function assertBranch(actor, cabang) {
  if (actor.cabang && actor.cabang !== cabang) throw forbidden(`API key is bound to cabang "${actor.cabang}"`);
}

async function list(query, actor) {
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const { where, params } = buildWhere(query, FILTERS, { like: ['nama_lengkap', 'nip'], extra });
  const { limit, offset } = pagination(query);
  const total = (await get(`SELECT COUNT(*) AS n FROM frontoffice_employees ${where}`, params)).n;
  const data = await all(
    `SELECT ${COLUMNS} FROM frontoffice_employees ${where} ORDER BY cabang_toko, nama_lengkap, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data, total, limit, offset };
}

async function stats(query, actor) {
  const groupBy = query.get('group_by') || 'provinsi';
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}`);
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const { where, params } = buildWhere(query, FILTERS, { extra });
  const keyExpr = ['perusahaan', 'sub_divisi', 'kategori_jabatan'].includes(groupBy)
    ? `COALESCE(NULLIF(${groupBy}, ''), 'Tidak diisi')` : groupBy;
  const rows = await all(`
    SELECT ${keyExpr} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif
    FROM frontoffice_employees ${where} GROUP BY ${keyExpr} ORDER BY total DESC, key`, params);
  // Jabatan breakdown per group, using whatever jabatan values the data holds.
  if (groupBy !== 'jenis_pekerjaan') {
    const byKey = new Map(rows.map((r) => [r.key, (r.per_jenis_pekerjaan = {})]));
    for (const r of await all(`
      SELECT ${keyExpr} AS key, jenis_pekerjaan AS jenis, COUNT(*) AS n
      FROM frontoffice_employees ${where} GROUP BY ${keyExpr}, jenis_pekerjaan ORDER BY n DESC, jenis`, params)) {
      byKey.get(r.key)[r.jenis] = r.n;
    }
  }
  return { group_by: groupBy, data: rows };
}

/** Validates one new employee. Shared by the API and the bulk import. */
export function buildEmployee(body, actor) {
  const v = validate(body, SPEC);
  if (actor.cabang) assertBranch(actor, v.cabang_toko);
  return { ...v, status_aktif: v.status_aktif ?? 1 };
}
export const insertEmployees = (rows, suffix) => bulkInsert('frontoffice_employees', INSERT_TYPES, rows, suffix);

async function create(body, actor) {
  const v = buildEmployee(body, actor);
  try { await insertEmployees([v]); }
  catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
  return { status: 201, body: { data: await get(`SELECT ${COLUMNS} FROM frontoffice_employees WHERE nip = ?`, [v.nip]) } };
}

async function update(id, body, actor) {
  const row = await getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  const v = validate(body, SPEC, { partial: true });
  if (v.cabang_toko) assertBranch(actor, v.cabang_toko);
  const sets = Object.keys(v).map((k) => `${k} = :${k}`).join(', ');
  try {
    await run(`UPDATE frontoffice_employees SET ${sets}, updated_at = :now WHERE id = :id`, { ...v, now: nowIso(), id });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
  return { data: await getById(id) };
}

/** Employees are deactivated (status_aktif = 0), never hard-deleted. */
async function deactivate(id, actor) {
  const row = await getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  await run('UPDATE frontoffice_employees SET status_aktif = 0, updated_at = ? WHERE id = ?', [nowIso(), id]);
  return { data: await getById(id) };
}

export async function handle({ method, segments, query, body, actor }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body, actor);
    } else {
      const id = parseId(idStr);
      if (method === 'GET') {
        const row = await getById(id);
        if (!row) throw notFound('employee');
        assertBranch(actor, row.cabang_toko);
        return { data: row };
      }
      if (method === 'PATCH' || method === 'PUT') return update(id, body, actor);
      if (method === 'DELETE') return deactivate(id, actor);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'stats' && method === 'GET') return stats(query, actor);
  throw notFound('route');
}

export async function summary() {
  const group = (col) => all(
    `SELECT ${col} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif FROM frontoffice_employees GROUP BY ${col} ORDER BY total DESC, key`,
  );
  return {
    ...await get(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
                  COUNT(DISTINCT cabang_toko) AS "cabangCount" FROM frontoffice_employees`),
    byJenisPekerjaan: await group('jenis_pekerjaan'),
    byCabang: await group('cabang_toko'),
    byProvinsi: await group('provinsi'),
    byKota: await all(`SELECT provinsi, kota AS key, COUNT(*) AS total FROM frontoffice_employees
                       GROUP BY provinsi, kota ORDER BY total DESC, key LIMIT 25`),
  };
}
