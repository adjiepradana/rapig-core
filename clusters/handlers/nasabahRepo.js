// Customer view over transaction_users, clustered by kota/kabupaten, kecamatan and
// whether the customer has ever transacted. Public path: /api/nasabah (alias in the gateway).
import { all, get } from '../dbManager.js';
import { HttpError, pagination, buildWhere, notFound } from './common.js';
import * as transactions from './transactionRepo.js';
import { runImport } from '../import/importer.js';
import { fieldForColumn } from '../import/classify.js';

const MAX_API_ROWS = 1000; // keeps one request well inside the gateway's upstream timeout
const LEDGER_FIELDS = new Set(['klaster', 'jenis_aktivitas', 'gramasi', 'nominal', 'waktu', 'tanggal_daftar']);

export const HAS_TRANSACTED = '(status_jual = 1 OR status_beli = 1 OR transaksi_lama = 1)';
const GROUPS = {
  kota: ['kota_kabupaten'],
  kecamatan: ['kota_kabupaten', 'kecamatan'], // the same kecamatan name exists in several cities
  transaksi: [],
};

function filters(query, actor) {
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  for (const [param, column] of [['kota', 'kota_kabupaten'], ['kecamatan', 'kecamatan'], ['provinsi', 'provinsi'], ['cabang', 'cabang_toko']]) {
    const value = query.get(param);
    if (value) extra.push([`lower(${column}) = lower(:${param})`, { [param]: value.trim() }]);
  }
  const status = query.get('transaksi');
  if (status) {
    if (!['ya', 'tidak'].includes(status)) throw new HttpError(400, 'INVALID_FILTER', 'transaksi must be ya or tidak');
    extra.push([status === 'ya' ? HAS_TRANSACTED : `NOT ${HAS_TRANSACTED}`, {}]);
  }
  return buildWhere(query, [], { like: ['nama_user'], extra });
}

async function cluster(query, actor) {
  const groupBy = query.get('group_by') || 'kota';
  const columns = GROUPS[groupBy];
  if (!columns) throw new HttpError(400, 'INVALID_GROUP', `group_by must be one of ${Object.keys(GROUPS).join(', ')}`);
  const { where, params } = filters(query, actor);
  const counts = `COUNT(*) AS total, COUNT(*) FILTER (WHERE ${HAS_TRANSACTED}) AS transaksi,
                  COUNT(*) FILTER (WHERE NOT ${HAS_TRANSACTED}) AS belum_transaksi`;
  const group = columns.length ? `GROUP BY ${columns.map((c) => `lower(${c})`).join(', ')}` : '';
  const select = columns.map((c) => `MIN(${c}) AS ${c}, `).join(''); // one spelling per group
  const data = await all(
    `SELECT ${select}${counts} FROM transaction_users ${where} ${group} ORDER BY total DESC${columns.map((c) => `, ${c}`).join('')}`,
    params,
  );
  return { group_by: groupBy, data };
}

async function importRows(body, actor, requestId) {
  const rows = body?.data;
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(422, 'VALIDATION_FAILED', 'validation failed', ['data must be a non-empty array']);
  if (rows.length > MAX_API_ROWS) throw new HttpError(413, 'IMPORT_TOO_MANY_ROWS', `maksimal ${MAX_API_ROWS} baris per request`);
  // Profile and free columns only: ledger entries are append-only and go through /records or the dashboard upload.
  const profiles = rows.map((row) => ({
    klaster: 'transaksi',
    ...Object.fromEntries(Object.entries(row ?? {}).filter(([column]) => !LEDGER_FIELDS.has(fieldForColumn(column)))),
  }));
  const out = await runImport(Buffer.from(JSON.stringify(profiles)), { commit: body.commit === true, actor, requestId });
  const { inserted, updated, skipped, failed } = out.clusters.transactions;
  return {
    committed: out.committed, totalRows: out.totalRows, inserted, updated, skipped, failed: failed + out.unclassified,
    errors: out.errors.map(({ line, reason }) => ({ baris: line, alasan: reason })),
  };
}

export async function handle({ method, segments, query, body, actor, requestId }) {
  const [, sub, extra] = segments;
  if (extra !== undefined) throw notFound('route');
  if (sub === 'import') {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use POST');
    return importRows(body, actor, requestId);
  }
  if (sub === 'cluster') {
    if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
    return cluster(query, actor);
  }
  // Single record and registration behave exactly like /transactions/users.
  if (sub !== undefined || method === 'POST') {
    return transactions.handle({ method, segments: sub === undefined ? ['users'] : ['users', sub], query, body, actor, requestId });
  }
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  const { where, params } = filters(query, actor);
  const { limit, offset } = pagination(query);
  const total = (await get(`SELECT COUNT(*) AS n FROM transaction_users ${where}`, params)).n;
  const rows = await all(`SELECT * FROM transaction_users ${where} ORDER BY id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });
  // Re-use the transaction repo so phone masking / admin-only reveal stay in one place.
  const reveal = transactions.wantsReveal(query, actor);
  const data = rows.map((row) => transactions.presentUser(row, reveal));
  return { data, total, limit, offset };
}
