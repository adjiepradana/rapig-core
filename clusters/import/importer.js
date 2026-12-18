// Bulk import. Preview and commit run the exact same code inside a PostgreSQL transaction;
// preview simply rolls everything back, so its numbers are what a commit would do.
import { getPool, getDb, withTransaction, schemaOf } from '../dbManager.js';
import { blindIndex, PURPOSE } from '../cryptoVault.js';
import { HttpError } from '../handlers/common.js';
import * as frontoffice from '../handlers/frontofficeRepo.js';
import * as backoffice from '../handlers/backofficeRepo.js';
import * as transactions from '../handlers/transactionRepo.js';
import { parseUpload } from './parsers.js';
import { classify, fieldForColumn, extraColumnName, key, typeKey } from './classify.js';

const CLUSTERS = ['frontoffice', 'backoffice', 'transactions'];
const REPOS = { frontoffice, backoffice };
const CATEGORIES = {
  frontoffice: ['jenis_pekerjaan', 'cabang_toko', 'provinsi'],
  backoffice: ['divisi', 'asal_kota_kabupaten'],
  transactions: ['jenis_aktivitas', 'provinsi'],
};
const MAX_ERRORS = 100;
const TYPE_COLUMN = { frontoffice: ['frontoffice_employees', 'jenis_pekerjaan'], backoffice: ['backoffice_employees', 'divisi'] };

/** typeKey -> stored spelling of every jabatan (frontoffice) / divisi (backoffice) already in the data. */
function knownTypes() {
  return Object.fromEntries(Object.entries(TYPE_COLUMN).map(([cluster, [table, column]]) => {
    const rows = getDb(cluster).prepare(`SELECT ${column} AS v, COUNT(*) AS n FROM ${table} GROUP BY ${column} ORDER BY n DESC`).all();
    const types = new Map();
    for (const { v } of rows) if (!types.has(typeKey(v))) types.set(typeKey(v), v); // most used spelling wins
    return [cluster, types];
  }));
}

const txTbl = (name) => `"${schemaOf('transactions')}".${name}`;

/** Returns 'inserted', 'updated' or 'skipped'; throws HttpError for invalid rows. */
async function importTransaction({ body, waktu, flags }, ctx, client) {
  const { jenis_aktivitas, gramasi, nominal, ...profile } = body;
  const d = getDb('transactions', client);
  const phone = transactions.normalizePhone(profile.no_telepon);
  const existing = await d.one(
    `SELECT id, cabang_toko FROM ${txTbl('transaction_users')} WHERE no_telepon_idx = $1`,
    [blindIndex(phone, PURPOSE.CUSTOMER_PHONE)],
  );
  if (existing && ctx.actor.cabang && existing.cabang_toko !== ctx.actor.cabang) {
    throw new HttpError(403, 'FORBIDDEN', 'nomor telepon sudah terdaftar di luar cabang ini');
  }
  let userId = existing?.id;
  const isNew = !userId;
  if (isNew) {
    userId = (await transactions.registerUser(profile, ctx.actor, ctx.requestId, { waktu, tx: client })).body.data.id;
  }
  const flagged = await transactions.markTransacted(userId, flags, ctx.actor, ctx.requestId, client);
  const enriched = !isNew && await transactions.addExtraColumns(userId, profile.data_tambahan, ctx.actor, ctx.requestId, client);
  if (jenis_aktivitas === 'HANYA_DAFTAR') return isNew ? 'inserted' : (flagged || enriched ? 'updated' : 'skipped');
  const duplicate = await d.one(
    `SELECT 1 FROM ${txTbl('gold_transactions')}
     WHERE user_id = $1 AND jenis_aktivitas = $2 AND gramasi = $3 AND nominal = $4 AND waktu_transaksi = $5 AND id <= $6`,
    [userId, jenis_aktivitas, Math.round(Number(gramasi) * 10000) / 10000 || 0, Number(nominal) || 0, waktu, ctx.ledgerHead],
  );
  if (duplicate) return enriched ? 'updated' : 'skipped';
  await transactions.createRecord({ user_id: userId, jenis_aktivitas, gramasi, nominal }, ctx.actor, ctx.requestId, { waktu, tx: client });
  return 'inserted';
}

async function importRow(item, ctx, outerClient) {
  // Always wrap each row in a SAVEPOINT so any SQL error rolls back the savepoint before returning/handling.
  try {
    return await withTransaction(async (rowTx) => {
      if (item.cluster === 'transactions') return importTransaction(item, ctx, rowTx);
      await REPOS[item.cluster].handle({
        method: 'POST', segments: ['employees'], query: new URLSearchParams(), body: item.body, actor: ctx.actor, tx: rowTx,
      });
      return 'inserted';
    }, outerClient);
  } catch (err) {
    if (err.code === 'DUPLICATE_NIP') return 'skipped';
    throw err;
  }
}

/** { "source column": "target column" } — an empty target drops the column. Mapped columns win over others. */
function applyMapping(rows, mapping) {
  const targets = new Map(Object.entries(mapping ?? {}).map(([from, to]) => [key(from), String(to).trim()]));
  if (!targets.size) return;
  for (const row of rows) {
    const mapped = [];
    const rest = [];
    for (const [column, value] of Object.entries(row.record)) {
      const to = targets.get(key(column));
      if (to === undefined) rest.push([column, value]);
      else if (to && to !== '-') mapped.push([to, value]);
    }
    row.record = Object.fromEntries([...mapped, ...rest.filter(([c]) => !mapped.some(([m]) => key(m) === key(c)))]);
  }
}

export async function runImport(buffer, { commit = false, actor, requestId = null, mapping = null }) {
  const { format, rows } = parseUpload(buffer);
  const sourceColumns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) sourceColumns.add(c);
  applyMapping(rows, mapping);
  const columns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) columns.add(c);

  const kept = new Set();
  const result = {
    committed: commit, format, totalRows: rows.length, sourceColumns: [...sourceColumns].slice(0, 200),
    ignoredColumns: [], extraColumns: [],
    clusters: Object.fromEntries(CLUSTERS.map((c) => [c, { inserted: 0, updated: 0, skipped: 0, failed: 0, categories: {} }])),
    newTypes: { frontoffice: [], backoffice: [] }, // jabatan / divisi not in the data before, added by this import
    unclassified: 0, errors: [],
  };
  const report = (row, cluster, reason) => {
    if (result.errors.length < MAX_ERRORS) result.errors.push({ source: row.source, line: row.line, cluster, reason });
  };

  const client = await getPool().connect();
  let finished = false;
  try {
    await client.query('BEGIN');
    const ctx = {
      actor, requestId,
      ledgerHead: (await client.query(`SELECT COALESCE(MAX(id), 0) AS id FROM ${txTbl('gold_transactions')}`)).rows[0].id,
    };
    const known = knownTypes();
    for (const row of rows) {
      const item = classify(row.record, known);
      if (item.error) { result.unclassified++; report(row, null, item.error); continue; }
      const tally = result.clusters[item.cluster];
      try {
        const outcome = await importRow(item, ctx, client);
        tally[outcome]++;
        if (item.cluster === 'transactions') for (const name of Object.keys(item.body.data_tambahan)) kept.add(name);
        if (outcome !== 'inserted') continue;
        const typeColumn = TYPE_COLUMN[item.cluster]?.[1];
        const type = typeColumn && item.body[typeColumn];
        if (type && !known[item.cluster].has(typeKey(type))) { // a new type: later rows of this import join it
          known[item.cluster].set(typeKey(type), type);
          result.newTypes[item.cluster].push(type);
        }
        for (const name of CATEGORIES[item.cluster]) {
          const value = String(item.body[name] ?? '').trim().replace(/\s+/g, ' ');
          if (!value) continue;
          const bucket = (tally.categories[name] ??= new Map());
          bucket.set(value, (bucket.get(value) ?? 0) + 1);
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        tally.failed++;
        report(row, item.cluster, Array.isArray(err.details) ? err.details.join('; ') : err.message);
      }
    }
    await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    finished = true;
  } finally {
    if (!finished) { try { await client.query('ROLLBACK'); } catch { /* noop */ } }
    client.release();
  }

  result.extraColumns = [...kept];
  result.ignoredColumns = [...columns].filter((c) => !fieldForColumn(c) && !kept.has(extraColumnName(c)));
  for (const tally of Object.values(result.clusters)) {
    for (const [name, bucket] of Object.entries(tally.categories)) {
      tally.categories[name] = [...bucket].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, total]) => ({ key: k, total }));
    }
  }
  return result;
}
