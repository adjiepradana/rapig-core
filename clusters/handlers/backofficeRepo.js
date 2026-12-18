// Cluster 2 — Karyawan Backoffice (kantor pusat). Schema: backoffice
// data_sensitif (NIK, alamat, rekening, ...) is stored AES-256-GCM encrypted and only
// decrypted for admin actors that explicitly ask for it (?include_sensitive=1).
import { getDb, schemaOf } from '../dbManager.js';
import { encryptJson, decryptJson, PURPOSE } from '../cryptoVault.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, isUniqueViolation, notFound, forbidden, nowIso,
} from './common.js';

const FILTERS = ['divisi', 'asal_kota_kabupaten', 'perusahaan', 'jabatan'];
const GROUPABLE = ['divisi', 'asal_kota_kabupaten', 'perusahaan', 'jabatan'];

const SPEC = {
  nip: { type: 'string', required: true, max: 32, pattern: /^[A-Za-z0-9.\-]+$/ },
  nama_lengkap: { type: 'string', required: true, max: 120 },
  divisi: { type: 'string', required: true, max: 80 }, // any value, as the imported data names it
  asal_kota_kabupaten: { type: 'string', required: true, max: 120 },
  perusahaan: { type: 'string', max: 120 },
  jabatan: { type: 'string', max: 80 },
  data_sensitif: { type: 'object', maxBytes: 4096 },
};

const table = () => `"${schemaOf('backoffice')}".backoffice_employees`;
const db = (client = null) => getDb('backoffice', client);
const getRow = (id, client = null) => db(client).one(`SELECT * FROM ${table()} WHERE id = $1`, [id]);

function present(row, reveal) {
  if (!row) return row;
  const { data_sensitif_enc, ...rest } = row;
  rest.has_data_sensitif = Boolean(data_sensitif_enc);
  if (reveal && data_sensitif_enc) {
    try { rest.data_sensitif = decryptJson(data_sensitif_enc, PURPOSE.BACKOFFICE_PII); }
    catch { rest.data_sensitif = null; rest.data_sensitif_error = 'decryption failed (integrity check)'; }
  }
  return rest;
}

function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read data_sensitif');
  return true;
}

async function list(query, actor) {
  const reveal = wantsReveal(query, actor);
  const { where, params } = buildWhere(query, FILTERS, { like: ['nama_lengkap', 'nip'] });
  const { limit, offset } = pagination(query);
  const total = (await db().one(`SELECT COUNT(*) AS n FROM ${table()} ${where}`, params)).n;
  const rows = await db().all(
    `SELECT * FROM ${table()} ${where} ORDER BY divisi, nama_lengkap LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { data: rows.map((r) => present(r, reveal)), total, limit, offset };
}

async function stats(query) {
  const groupBy = query.get('group_by') || 'divisi';
  if (groupBy === 'matrix') {
    return {
      group_by: 'divisi x asal_kota_kabupaten',
      data: await db().all(`SELECT divisi, asal_kota_kabupaten, COUNT(*) AS total FROM ${table()}
                            GROUP BY divisi, asal_kota_kabupaten ORDER BY divisi, total DESC`),
    };
  }
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}, matrix`);
  const { where, params } = buildWhere(query, FILTERS);
  const keyExpr = ['perusahaan', 'jabatan'].includes(groupBy)
    ? `COALESCE(NULLIF(${groupBy}, ''), 'Tidak diisi')` : groupBy;
  return {
    group_by: groupBy,
    data: await db().all(`SELECT ${keyExpr} AS key, COUNT(*) AS total FROM ${table()} ${where}
                          GROUP BY ${keyExpr} ORDER BY total DESC, key`, params),
  };
}

async function create(body, client = null) {
  const { data_sensitif, ...v } = validate(body, SPEC);
  try {
    const row = await db(client).one(`
      INSERT INTO ${table()} (nip, nama_lengkap, divisi, asal_kota_kabupaten, perusahaan, jabatan, data_sensitif_enc)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
    [
      v.nip, v.nama_lengkap, v.divisi, v.asal_kota_kabupaten,
      v.perusahaan ?? null, v.jabatan ?? null,
      data_sensitif ? encryptJson(data_sensitif, PURPOSE.BACKOFFICE_PII) : null,
    ]);
    return { status: 201, body: { data: present(row, false) } };
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
}

async function update(id, body) {
  if (!(await getRow(id))) throw notFound('employee');
  const { data_sensitif, ...v } = validate(body, SPEC, { partial: true });
  if (data_sensitif !== undefined) v.data_sensitif_enc = encryptJson(data_sensitif, PURPOSE.BACKOFFICE_PII);
  if (!Object.keys(v).length) throw new HttpError(422, 'VALIDATION_FAILED', 'no updatable fields supplied');
  const entries = Object.entries(v);
  const sets = entries.map(([k], i) => `${k} = $${i + 1}`).join(', ');
  const vals = entries.map(([, val]) => val);
  try {
    const row = await db().one(
      `UPDATE ${table()} SET ${sets}, updated_at = $${vals.length + 1} WHERE id = $${vals.length + 2} RETURNING *`,
      [...vals, nowIso(), id],
    );
    return { data: present(row, false) };
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
}

export async function handle({ method, segments, query, body, actor, tx = null }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body, tx);
    } else {
      const id = parseId(idStr);
      if (method === 'GET') {
        const row = await getRow(id);
        if (!row) throw notFound('employee');
        return { data: present(row, wantsReveal(query, actor)) };
      }
      if (method === 'PATCH' || method === 'PUT') return update(id, body);
      if (method === 'DELETE') {
        if (actor.role !== 'admin') throw forbidden('only admin may delete backoffice employees');
        const r = await db().run(`DELETE FROM ${table()} WHERE id = $1`, [id]);
        if (!r.rowCount) throw notFound('employee');
        return { deleted: id };
      }
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'stats' && method === 'GET') return stats(query);
  throw notFound('route');
}

export async function summary() {
  const d = db();
  const [totalRow, byDivisi, byAsalKota] = await Promise.all([
    d.one(`SELECT COUNT(*) AS n FROM ${table()}`),
    d.all(`SELECT divisi AS key, COUNT(*) AS total FROM ${table()} GROUP BY divisi ORDER BY total DESC`),
    d.all(`SELECT asal_kota_kabupaten AS key, COUNT(*) AS total FROM ${table()}
           GROUP BY asal_kota_kabupaten ORDER BY total DESC LIMIT 25`),
  ]);
  return { total: totalRow.n, byDivisi, byAsalKota };
}
