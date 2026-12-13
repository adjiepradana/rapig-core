// Cluster 1 — Karyawan Frontoffice (cabang toko). frontoffice.db
// Branch-bound API keys only ever see / modify employees of their own cabang_toko.
import { getDb } from '../dbManager.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, isUniqueViolation, notFound, forbidden, nowIso,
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

const db = () => getDb('frontoffice');
const getById = (id) => db().prepare('SELECT * FROM frontoffice_employees WHERE id = ?').get(id);

function assertBranch(actor, cabang) {
  if (actor.cabang && actor.cabang !== cabang) throw forbidden(`API key is bound to cabang "${actor.cabang}"`);
}

function list(query, actor) {
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const { where, params } = buildWhere(query, FILTERS, { like: ['nama_lengkap', 'nip'], extra });
  const { limit, offset } = pagination(query);
  const total = db().prepare(`SELECT COUNT(*) AS n FROM frontoffice_employees ${where}`).get(params).n;
  const data = db().prepare(
    `SELECT * FROM frontoffice_employees ${where} ORDER BY cabang_toko, nama_lengkap LIMIT :limit OFFSET :offset`,
  ).all({ ...params, limit, offset });
  return { data, total, limit, offset };
}

function stats(query, actor) {
  const groupBy = query.get('group_by') || 'provinsi';
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}`);
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const { where, params } = buildWhere(query, FILTERS, { extra });
  const keyExpr = ['perusahaan', 'sub_divisi', 'kategori_jabatan'].includes(groupBy)
    ? `COALESCE(NULLIF(${groupBy}, ''), 'Tidak diisi')` : groupBy;
  const rows = db().prepare(`
    SELECT ${keyExpr} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif
    FROM frontoffice_employees ${where} GROUP BY ${keyExpr} ORDER BY total DESC, key`).all(params);
  // Jabatan breakdown per group, using whatever jabatan values the data holds.
  if (groupBy !== 'jenis_pekerjaan') {
    const byKey = new Map(rows.map((r) => [r.key, (r.per_jenis_pekerjaan = {})]));
    for (const r of db().prepare(`
      SELECT ${keyExpr} AS key, jenis_pekerjaan AS jenis, COUNT(*) AS n
      FROM frontoffice_employees ${where} GROUP BY ${keyExpr}, jenis_pekerjaan ORDER BY n DESC, jenis`).all(params)) {
      byKey.get(r.key)[r.jenis] = r.n;
    }
  }
  return { group_by: groupBy, data: rows };
}

function create(body, actor) {
  const v = validate(body, SPEC);
  if (actor.cabang) {
    v.cabang_toko ??= actor.cabang;
    assertBranch(actor, v.cabang_toko);
  }
  try {
    const r = db().prepare(`
      INSERT INTO frontoffice_employees (nip, nama_lengkap, jenis_pekerjaan, cabang_toko, perusahaan, sub_divisi, kategori_jabatan, provinsi, kota, kecamatan, status_aktif)
      VALUES (:nip, :nama_lengkap, :jenis_pekerjaan, :cabang_toko, :perusahaan, :sub_divisi, :kategori_jabatan, :provinsi, :kota, :kecamatan, :status_aktif)`,
    ).run({
      perusahaan: null, sub_divisi: null, kategori_jabatan: null,
      ...v, status_aktif: v.status_aktif ?? 1,
    });
    return { status: 201, body: { data: getById(r.lastInsertRowid) } };
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
}

function update(id, body, actor) {
  const row = getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  const v = validate(body, SPEC, { partial: true });
  if (v.cabang_toko) assertBranch(actor, v.cabang_toko);
  const sets = Object.keys(v).map((k) => `${k} = :${k}`).join(', ');
  try {
    db().prepare(`UPDATE frontoffice_employees SET ${sets}, updated_at = :now WHERE id = :id`).run({ ...v, now: nowIso(), id });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
  return { data: getById(id) };
}

/** Employees are deactivated (status_aktif = 0), never hard-deleted. */
function deactivate(id, actor) {
  const row = getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  db().prepare('UPDATE frontoffice_employees SET status_aktif = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
  return { data: getById(id) };
}

export function handle({ method, segments, query, body, actor }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body, actor);
    } else {
      const id = parseId(idStr);
      if (method === 'GET') {
        const row = getById(id);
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

export function summary() {
  const d = db();
  const group = (col) => d.prepare(
    `SELECT ${col} AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif FROM frontoffice_employees GROUP BY ${col} ORDER BY total DESC`,
  ).all();
  return {
    total: d.prepare('SELECT COUNT(*) AS n FROM frontoffice_employees').get().n,
    aktif: d.prepare('SELECT COUNT(*) AS n FROM frontoffice_employees WHERE status_aktif = 1').get().n,
    cabangCount: d.prepare('SELECT COUNT(DISTINCT cabang_toko) AS n FROM frontoffice_employees').get().n,
    byJenisPekerjaan: group('jenis_pekerjaan'),
    byCabang: group('cabang_toko'),
    byProvinsi: group('provinsi'),
    byKota: d.prepare(`SELECT provinsi, kota AS key, COUNT(*) AS total FROM frontoffice_employees
                       GROUP BY provinsi, kota ORDER BY total DESC LIMIT 25`).all(),
  };
}
