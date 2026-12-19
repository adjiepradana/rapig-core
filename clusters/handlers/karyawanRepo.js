// Every employee in one list, for the dashboard menu "Karyawan". Read-only: writes go through
// frontofficeRepo / backofficeRepo, which know the rules of each group.
// Only reachable via /internal/karyawan/*, never through the public gateway.
import { all, get } from '../dbManager.js';
import { HttpError, pagination, buildWhere, notFound, forbidden } from './common.js';
import { present } from './backofficeRepo.js';

const FILTERS = ['klaster', 'divisi', 'jabatan', 'kategori_jabatan', 'cabang_toko', 'perusahaan', 'provinsi', 'kota', 'kecamatan', 'status_aktif'];
const GROUPABLE = FILTERS.filter((c) => c !== 'status_aktif');

const whereFrom = (query) => buildWhere(query, FILTERS, { like: ['nama_lengkap', 'nip'] });

const distinct = async (col) => (await all(
  `SELECT DISTINCT ${col} AS v FROM karyawan WHERE ${col} IS NOT NULL ORDER BY v LIMIT 500`)).map((r) => r.v);

async function list(query, actor) {
  const reveal = query.get('include_sensitive') === '1';
  if (reveal && actor.role !== 'admin') throw forbidden('only admin may read data_sensitif');
  const { where, params } = whereFrom(query);
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM karyawan ${where}`, params);
  const rows = await all(
    `SELECT * FROM karyawan ${where} ORDER BY lower(nama_lengkap), klaster, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return {
    data: rows.map((r) => present(r, reveal)), total, limit, offset,
    options: { divisi: await distinct('divisi'), jabatan: await distinct('jabatan') },
  };
}

async function stats(query) {
  const groupBy = query.get('group_by') || 'divisi';
  if (!GROUPABLE.includes(groupBy)) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${GROUPABLE.join(', ')}`);
  const { where, params } = whereFrom(query);
  return {
    group_by: groupBy,
    data: await all(`
      SELECT COALESCE(${groupBy}, 'Tidak diisi') AS key, COUNT(*) AS total,
             COUNT(*) FILTER (WHERE klaster = 'frontoffice') AS frontoffice, COUNT(*) FILTER (WHERE klaster = 'backoffice') AS backoffice
      FROM karyawan ${where} GROUP BY 1 ORDER BY total DESC, key`, params),
  };
}

export async function handle({ method, segments, query, actor }) {
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  if (segments.length === 1 && segments[0] === 'employees') return list(query, actor);
  if (segments.length === 1 && segments[0] === 'stats') return stats(query);
  throw notFound('route');
}
