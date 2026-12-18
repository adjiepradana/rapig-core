// Cluster 1 — Karyawan Frontoffice (cabang toko). Schema: frontoffice
// Branch-bound API keys only ever see / modify employees of their own cabang_toko.
import { getDb, schemaOf } from '../dbManager.js';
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

const table = () => `"${schemaOf('frontoffice')}".frontoffice_employees`;
const db = (client = null) => getDb('frontoffice', client);
const getById = (id, client = null) => db(client).one(`SELECT * FROM ${table()} WHERE id = $1`, [id]);

function assertBranch(actor, cabang) {
  if (actor.cabang && actor.cabang !== cabang) throw forbidden(`API key is bound to cabang "${actor.cabang}"`);
}

async function list(query, actor) {
  const extra = actor.cabang ? [[(p) => `cabang_toko = ${p}`, actor.cabang]] : [];
  const { where, params } = buildWhere(query, FILTERS, { like: ['nama_lengkap', 'nip'], extra });
  const { limit, offset } = pagination(query);
  const total = (await db().one(`SELECT COUNT(*) AS n FROM ${table()} ${where}`, params)).n;
  const data = await db().all(
    `SELECT * FROM ${table()} ${where} ORDER BY cabang_toko, nama_lengkap LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { data, total, limit, offset };
}

async function stats(query, actor) {
  const groupBy = query.get('group_by') || 'provinsi';
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}`);
  const extra = actor.cabang ? [[(p) => `cabang_toko = ${p}`, actor.cabang]] : [];
  const { where, params } = buildWhere(query, FILTERS, { extra });
  const keyExpr = ['perusahaan', 'sub_divisi', 'kategori_jabatan'].includes(groupBy)
    ? `COALESCE(NULLIF(${groupBy}, ''), 'Tidak diisi')` : groupBy;
  const rows = await db().all(`
    SELECT ${keyExpr} AS key, COUNT(*) AS total, COALESCE(SUM(status_aktif), 0) AS aktif
    FROM ${table()} ${where} GROUP BY ${keyExpr} ORDER BY total DESC, key`, params);
  if (groupBy !== 'jenis_pekerjaan') {
    const byKey = new Map(rows.map((r) => [r.key, (r.per_jenis_pekerjaan = {})]));
    for (const r of await db().all(`
      SELECT ${keyExpr} AS key, jenis_pekerjaan AS jenis, COUNT(*) AS n
      FROM ${table()} ${where} GROUP BY ${keyExpr}, jenis_pekerjaan ORDER BY n DESC, jenis`, params)) {
      byKey.get(r.key)[r.jenis] = r.n;
    }
  }
  return { group_by: groupBy, data: rows };
}

async function create(body, actor, client = null) {
  const v = validate(body, SPEC);
  if (actor.cabang) {
    v.cabang_toko ??= actor.cabang;
    assertBranch(actor, v.cabang_toko);
  }
  try {
    const row = await db(client).one(`
      INSERT INTO ${table()} (nip, nama_lengkap, jenis_pekerjaan, cabang_toko, perusahaan, sub_divisi, kategori_jabatan, provinsi, kota, kecamatan, status_aktif)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *`,
    [
      v.nip, v.nama_lengkap, v.jenis_pekerjaan, v.cabang_toko,
      v.perusahaan ?? null, v.sub_divisi ?? null, v.kategori_jabatan ?? null,
      v.provinsi, v.kota, v.kecamatan, v.status_aktif ?? 1,
    ]);
    return { status: 201, body: { data: row } };
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
}

async function update(id, body, actor) {
  const row = await getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  const v = validate(body, SPEC, { partial: true });
  if (v.cabang_toko) assertBranch(actor, v.cabang_toko);
  const entries = Object.entries(v);
  const sets = entries.map(([k], i) => `${k} = $${i + 1}`).join(', ');
  const vals = entries.map(([, val]) => val);
  try {
    const updated = await db().one(
      `UPDATE ${table()} SET ${sets}, updated_at = $${vals.length + 1} WHERE id = $${vals.length + 2} RETURNING *`,
      [...vals, nowIso(), id],
    );
    return { data: updated };
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
}

/** Employees are deactivated (status_aktif = 0), never hard-deleted. */
async function deactivate(id, actor) {
  const row = await getById(id);
  if (!row) throw notFound('employee');
  assertBranch(actor, row.cabang_toko);
  const updated = await db().one(
    `UPDATE ${table()} SET status_aktif = 0, updated_at = $1 WHERE id = $2 RETURNING *`,
    [nowIso(), id],
  );
  return { data: updated };
}

export async function handle({ method, segments, query, body, actor, tx = null }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body, actor, tx);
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
  const d = db();
  const group = (col) => d.all(
    `SELECT ${col} AS key, COUNT(*) AS total, COALESCE(SUM(status_aktif), 0) AS aktif FROM ${table()} GROUP BY ${col} ORDER BY total DESC`,
  );
  const [totals, byJenisPekerjaan, byCabang, byProvinsi, byKota] = await Promise.all([
    d.one(`SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN status_aktif = 1 THEN 1 ELSE 0 END), 0) AS aktif,
                  COUNT(DISTINCT cabang_toko) AS cabang_count
           FROM ${table()}`),
    group('jenis_pekerjaan'),
    group('cabang_toko'),
    group('provinsi'),
    d.all(`SELECT provinsi, kota AS key, COUNT(*) AS total FROM ${table()}
           GROUP BY provinsi, kota ORDER BY total DESC LIMIT 25`),
  ]);
  return {
    total: totals.total,
    aktif: totals.aktif,
    cabangCount: totals.cabang_count,
    byJenisPekerjaan,
    byCabang,
    byProvinsi,
    byKota,
  };
}
