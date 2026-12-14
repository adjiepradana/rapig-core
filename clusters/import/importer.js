// Bulk import. Preview and commit run the exact same code inside SQL transactions;
// preview simply rolls everything back, so its numbers are what a commit would do.
import { getDb, withTransaction } from '../dbManager.js';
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

/** Returns 'inserted', 'updated' or 'skipped'; throws HttpError for invalid rows. */
function importTransaction({ body, waktu, flags }, ctx) {
  const { jenis_aktivitas, gramasi, nominal, ...profile } = body;
  const db = getDb('transactions');
  const phone = transactions.normalizePhone(profile.no_telepon);
  return withTransaction(db, () => {
    const existing = db.prepare('SELECT id, cabang_toko FROM transaction_users WHERE no_telepon_idx = ?')
      .get(blindIndex(phone, PURPOSE.CUSTOMER_PHONE));
    if (existing && ctx.actor.cabang && existing.cabang_toko !== ctx.actor.cabang) {
      throw new HttpError(403, 'FORBIDDEN', 'nomor telepon sudah terdaftar di luar cabang ini');
    }
    let userId = existing?.id;
    const isNew = !userId;
    if (isNew) userId = transactions.registerUser(profile, ctx.actor, ctx.requestId, { waktu }).body.data.id;
    const flagged = transactions.markTransacted(userId, flags, ctx.actor, ctx.requestId);
    const enriched = !isNew && transactions.addExtraColumns(userId, profile.data_tambahan, ctx.actor, ctx.requestId);
    if (jenis_aktivitas === 'HANYA_DAFTAR') return isNew ? 'inserted' : (flagged || enriched ? 'updated' : 'skipped');
    // The ledger is append-only: skip entries that were already there before this import.
    const duplicate = db.prepare(`SELECT 1 FROM gold_transactions WHERE user_id = ? AND jenis_aktivitas = ?
                                  AND gramasi = ? AND nominal = ? AND waktu_transaksi = ? AND id <= ?`)
      .get(userId, jenis_aktivitas, Math.round(Number(gramasi) * 10000) / 10000 || 0, Number(nominal) || 0, waktu, ctx.ledgerHead);
    if (duplicate) return enriched ? 'updated' : 'skipped';
    transactions.createRecord({ user_id: userId, jenis_aktivitas, gramasi, nominal }, ctx.actor, ctx.requestId, { waktu });
    return 'inserted';
  });
}

function importRow(item, ctx) {
  if (item.cluster === 'transactions') return importTransaction(item, ctx);
  try {
    REPOS[item.cluster].handle({ method: 'POST', segments: ['employees'], query: new URLSearchParams(), body: item.body, actor: ctx.actor });
    return 'inserted';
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

export function runImport(buffer, { commit = false, actor, requestId = null, mapping = null }) {
  const { format, rows } = parseUpload(buffer);
  const sourceColumns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) sourceColumns.add(c);
  applyMapping(rows, mapping);
  const columns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) columns.add(c);

  const kept = new Set(); // unknown columns that were stored as customer data_tambahan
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

  const open = [];
  try {
    for (const c of CLUSTERS) { getDb(c).exec('BEGIN IMMEDIATE'); open.push(getDb(c)); }
    const ctx = {
      actor, requestId,
      ledgerHead: getDb('transactions').prepare('SELECT COALESCE(MAX(id), 0) AS id FROM gold_transactions').get().id,
    };
    const known = knownTypes();
    for (const row of rows) {
      const item = classify(row.record, known);
      if (item.error) { result.unclassified++; report(row, null, item.error); continue; }
      const tally = result.clusters[item.cluster];
      try {
        const outcome = importRow(item, ctx);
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
          let value = String(item.body[name] ?? '').trim().replace(/\s+/g, ' ');
          if (!value) continue;
          const bucket = (tally.categories[name] ??= new Map());
          bucket.set(value, (bucket.get(value) ?? 0) + 1);
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err; // unexpected: abort the whole import
        tally.failed++;
        report(row, item.cluster, Array.isArray(err.details) ? err.details.join('; ') : err.message);
      }
    }
    while (open.length) open.shift().exec(commit ? 'COMMIT' : 'ROLLBACK');
  } finally {
    for (const db of open) { try { db.exec('ROLLBACK'); } catch { /* already closed */ } }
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
