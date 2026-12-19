// Cluster 2 — Karyawan Backoffice (kantor pusat): table karyawan through the view backoffice_employees.
// data_sensitif (NIK, alamat, rekening, ...) is stored AES-256-GCM encrypted and only
// decrypted for admin actors that explicitly ask for it (?include_sensitive=1).
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import { encryptJson, decryptJson, PURPOSE } from '../cryptoVault.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, notFound, forbidden, nowIso,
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

const COLUMNS = 'id, nip, nama_lengkap, divisi, asal_kota_kabupaten, perusahaan, jabatan, data_sensitif_enc, created_at, updated_at';
const INSERT_TYPES = Object.fromEntries(
  ['nip', 'nama_lengkap', 'divisi', 'asal_kota_kabupaten', 'perusahaan', 'jabatan', 'data_sensitif_enc'].map((k) => [k, 'text']),
);

const getRow = (id) => get(`SELECT ${COLUMNS} FROM backoffice_employees WHERE id = ?`, [id]);

export function present(row, reveal) {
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
  const total = (await get(`SELECT COUNT(*) AS n FROM backoffice_employees ${where}`, params)).n;
  const rows = await all(
    `SELECT ${COLUMNS} FROM backoffice_employees ${where} ORDER BY divisi, nama_lengkap, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => present(r, reveal)), total, limit, offset };
}

async function stats(query) {
  const groupBy = query.get('group_by') || 'divisi';
  if (groupBy === 'matrix') {
    return {
      group_by: 'divisi x asal_kota_kabupaten',
      data: await all(`SELECT divisi, asal_kota_kabupaten, COUNT(*) AS total FROM backoffice_employees
                          GROUP BY divisi, asal_kota_kabupaten ORDER BY divisi, total DESC`),
    };
  }
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}, matrix`);
  const { where, params } = buildWhere(query, FILTERS);
  const keyExpr = ['perusahaan', 'jabatan'].includes(groupBy)
    ? `COALESCE(NULLIF(${groupBy}, ''), 'Tidak diisi')` : groupBy;
  return {
    group_by: groupBy,
    data: await all(`SELECT ${keyExpr} AS key, COUNT(*) AS total FROM backoffice_employees ${where}
                        GROUP BY ${keyExpr} ORDER BY total DESC, key`, params),
  };
}

/** Validates and encrypts one new employee. Shared by the API and the bulk import. */
export function buildEmployee(body) {
  const { data_sensitif, ...v } = validate(body, SPEC);
  return { ...v, data_sensitif_enc: data_sensitif ? encryptJson(data_sensitif, PURPOSE.BACKOFFICE_PII) : null };
}
export const insertEmployees = (rows, suffix) => bulkInsert('backoffice_employees', INSERT_TYPES, rows, suffix);

async function create(body) {
  const v = buildEmployee(body);
  try { await insertEmployees([v]); }
  catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', `NIP ${v.nip} already exists`);
    throw err;
  }
  return { status: 201, body: { data: present(await get(`SELECT ${COLUMNS} FROM backoffice_employees WHERE nip = ?`, [v.nip]), false) } };
}

async function update(id, body) {
  if (!await getRow(id)) throw notFound('employee');
  const { data_sensitif, ...v } = validate(body, SPEC, { partial: true });
  if (data_sensitif !== undefined) v.data_sensitif_enc = encryptJson(data_sensitif, PURPOSE.BACKOFFICE_PII);
  if (!Object.keys(v).length) throw new HttpError(422, 'VALIDATION_FAILED', 'no updatable fields supplied');
  const sets = Object.keys(v).map((k) => `${k} = :${k}`).join(', ');
  try {
    await run(`UPDATE backoffice_employees SET ${sets}, updated_at = :now WHERE id = :id`, { ...v, now: nowIso(), id });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_NIP', 'NIP already exists');
    throw err;
  }
  return { data: present(await getRow(id), false) };
}

export async function handle({ method, segments, query, body, actor }) {
  const [resource, idStr] = segments;
  if (resource === 'employees') {
    if (!idStr) {
      if (method === 'GET') return list(query, actor);
      if (method === 'POST') return create(body);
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
        if (!await run('DELETE FROM backoffice_employees WHERE id = ?', [id])) throw notFound('employee');
        return { deleted: id };
      }
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'stats' && method === 'GET') return stats(query);
  throw notFound('route');
}

export async function summary() {
  return {
    total: (await get('SELECT COUNT(*) AS n FROM backoffice_employees')).n,
    byDivisi: await all('SELECT divisi AS key, COUNT(*) AS total FROM backoffice_employees GROUP BY divisi ORDER BY total DESC, key'),
    byAsalKota: await all(`SELECT asal_kota_kabupaten AS key, COUNT(*) AS total FROM backoffice_employees
                           GROUP BY asal_kota_kabupaten ORDER BY total DESC, key LIMIT 25`),
  };
}
