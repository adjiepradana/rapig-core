// Cluster 3 — Data Transaksi Emas.
// - transaction_users: customer profile; phone number encrypted (AES-256-GCM) + blind index.
// - gold_transactions: append-only ledger (JUAL_EMAS / BELI_EMAS / HANYA_DAFTAR).
// - audit_trail: append-only, SHA-256 hash-chained; every write lands in the same SQL
//   transaction as its audit entry, so there is never a write without an audit record.
import { createHash } from 'node:crypto';
import { all, get, run, bulkInsert, nextIds, transaction, isUniqueViolation } from '../dbManager.js';
import { encrypt, decrypt, encryptJson, decryptJson, blindIndex, PURPOSE } from '../cryptoVault.js';
import { extraColumnName, isPrivateColumn } from '../import/classify.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, notFound, forbidden, nowIso,
} from './common.js';

export const JENIS_AKTIVITAS = ['JUAL_EMAS', 'BELI_EMAS', 'HANYA_DAFTAR'];
const GENESIS = '0'.repeat(64);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const USER_SPEC = {
  nama_user: { type: 'string', required: true, max: 120 },
  no_telepon: { type: 'string', required: true, max: 20 },
  provinsi: { type: 'string', required: true, max: 80 },
  kota_kabupaten: { type: 'string', required: true, max: 80 },
  kecamatan: { type: 'string', required: true, max: 80 },
  cabang_toko: { type: 'string', max: 120 },
};
const RECORD_SPEC = {
  user_id: { type: 'int', required: true, min: 1 },
  jenis_aktivitas: { type: 'string', required: true, upper: true, enum: ['JUAL_EMAS', 'BELI_EMAS'] },
  gramasi: { type: 'number', required: true, min: 0.001, max: 100000 },
  nominal: { type: 'int', required: true, min: 1, max: 1e13 },
};

const MAX_EXTRA_COLUMNS = 50;
const MAX_EXTRA_VALUE = 500;
const invalid = (message) => new HttpError(422, 'VALIDATION_FAILED', 'validation failed', [message]);

/** Free-form columns -> { name: string | null }. null (or "") means "remove this column" in a PATCH. */
function cleanExtra(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('data_tambahan must be an object');
  const out = new Map();
  for (const [column, raw] of Object.entries(input)) {
    const name = extraColumnName(column);
    if (!name) throw invalid(`data_tambahan.${column} is not a usable column name`);
    if (name.length > 50) throw invalid(`nama kolom terlalu panjang (maks. 50): ${name.slice(0, 50)}`);
    if (raw !== null && !['string', 'number', 'boolean'].includes(typeof raw)) throw invalid(`data_tambahan.${name} must be text or a number`);
    const value = raw === null ? '' : String(raw).trim();
    if (value.length > MAX_EXTRA_VALUE) throw invalid(`isi kolom ${name} terlalu panjang (maks. ${MAX_EXTRA_VALUE})`);
    out.set(name, value === '' ? null : value);
  }
  return Object.fromEntries(out);
}

const readExtra = (row) => (row.data_tambahan_enc ? decryptJson(row.data_tambahan_enc, PURPOSE.CUSTOMER_EXTRA) : {});

/** Drops empty columns and returns the value to store (NULL when nothing is left). */
function sealExtra(extra) {
  const entries = Object.entries(extra).filter(([, v]) => v !== null);
  if (entries.length > MAX_EXTRA_COLUMNS) throw invalid(`maksimal ${MAX_EXTRA_COLUMNS} kolom tambahan per nasabah`);
  return entries.length ? encryptJson(Object.fromEntries(entries), PURPOSE.CUSTOMER_EXTRA) : null;
}

/** Import: fills in columns a customer does not have yet (never overwrites). null when there is nothing to add. */
export function addMissingColumns(row, input) {
  const extra = cleanExtra(input);
  const stored = readExtra(row);
  const added = Object.keys(extra).filter((k) => extra[k] !== null && !Object.hasOwn(stored, k));
  if (!added.length) return null;
  return { added, sealed: sealExtra({ ...stored, ...Object.fromEntries(added.map((k) => [k, extra[k]])) }) };
}

/** Normalizes Indonesian phone numbers to 08xxxxxxxx form. */
export function normalizePhone(raw) {
  let p = String(raw).replace(/[\s\-().]/g, '');
  if (p.startsWith('+62')) p = '0' + p.slice(3);
  else if (p.startsWith('62')) p = '0' + p.slice(2);
  if (!/^08\d{7,12}$/.test(p)) throw new HttpError(422, 'VALIDATION_FAILED', 'validation failed', ['no_telepon must be a valid Indonesian mobile number']);
  return p;
}
export const maskPhone = (p) => `${p.slice(0, 4)}${'*'.repeat(Math.max(p.length - 8, 2))}${p.slice(-4)}`;

/* ------------------------------------------------------------------ writes (single and bulk) */
// Everything below that writes must run inside transaction(..., { ledger: true }).

const USER_TYPES = {
  id: 'bigint', nama_user: 'text', no_telepon: 'text', no_telepon_idx: 'text', no_telepon_mask: 'text',
  status_jual: 'smallint', status_beli: 'smallint', transaksi_lama: 'smallint',
  provinsi: 'text', kota_kabupaten: 'text', kecamatan: 'text', cabang_toko: 'text', data_tambahan_enc: 'text',
  created_at: 'text', updated_at: 'text',
};
const RECORD_TYPES = {
  id: 'bigint', user_id: 'bigint', jenis_aktivitas: 'text', gramasi: 'numeric', nominal: 'bigint', waktu_transaksi: 'text', request_id: 'text',
};
const AUDIT_TYPES = {
  id: 'bigint', ts: 'text', request_id: 'text', actor: 'text', actor_type: 'text', action: 'text', entity: 'text',
  entity_id: 'bigint', payload_hash: 'text', prev_hash: 'text', hash: 'text',
};

/** Validates and encrypts a new customer. Returns the row (without id) and what the audit trail records. */
export function buildUser(body, actor, waktu = null) {
  const v = validate(body, USER_SPEC);
  const phone = normalizePhone(v.no_telepon);
  const extra = cleanExtra(body.data_tambahan);
  const now = nowIso();
  return {
    row: {
      nama_user: v.nama_user, no_telepon: encrypt(phone, PURPOSE.CUSTOMER_PHONE),
      no_telepon_idx: blindIndex(phone, PURPOSE.CUSTOMER_PHONE), no_telepon_mask: maskPhone(phone),
      status_jual: 0, status_beli: 0, transaksi_lama: 0,
      provinsi: v.provinsi, kota_kabupaten: v.kota_kabupaten, kecamatan: v.kecamatan,
      cabang_toko: actor.cabang ?? v.cabang_toko ?? null, data_tambahan_enc: sealExtra(extra),
      created_at: waktu ?? now, updated_at: now,
    },
    payload: { ...v, no_telepon: phone, data_tambahan: extra },
  };
}

/**
 * Validates a BELI_EMAS / JUAL_EMAS entry. Imports may lack the weight (blank or 0), because some sources do not
 * record it: it is stored as 0, which means unknown. Never substitute a small weight, it ruins price per gram.
 */
export function buildRecord(body, { allowUnknownGram = false } = {}) {
  const unknown = allowUnknownGram && (body.gramasi === undefined || body.gramasi === null || Number(body.gramasi) === 0);
  const { gramasi, ...rest } = RECORD_SPEC;
  const v = validate(body, unknown ? rest : RECORD_SPEC);
  if (unknown) return { ...v, gramasi: 0 };
  v.gramasi = Math.round(v.gramasi * 10000) / 10000;
  return v;
}
export const FLAG_OF = { JUAL_EMAS: 'status_jual', BELI_EMAS: 'status_beli' };

/** Both assign row.id. */
export async function insertUsers(rows) {
  const ids = await nextIds('transaction_users', rows.length);
  rows.forEach((r, i) => { r.id = ids[i]; });
  await bulkInsert('transaction_users', USER_TYPES, rows);
}
export async function insertRecords(rows) {
  const ids = await nextIds('gold_transactions', rows.length);
  rows.forEach((r, i) => { r.id = ids[i]; });
  await bulkInsert('gold_transactions', RECORD_TYPES, rows);
}

/** Appends entries to the hash chain, in order. entries: { action, entity, entityId, payload } */
export async function appendAudit(entries, { requestId, actor }) {
  if (!entries.length) return;
  const ids = await nextIds('audit_trail', entries.length); // also proves that the ledger lock is held
  let prev = (await get('SELECT hash FROM audit_trail ORDER BY id DESC LIMIT 1'))?.hash ?? GENESIS;
  await bulkInsert('audit_trail', AUDIT_TYPES, entries.map(({ action, entity, entityId, payload }, i) => {
    const row = {
      id: ids[i], ts: nowIso(), request_id: requestId ?? null, actor: actor.id, actor_type: actor.type, action, entity,
      entity_id: entityId ?? null, payload_hash: sha256(JSON.stringify(payload ?? null)), prev_hash: prev,
    };
    row.hash = prev = chainHash(row);
    return row;
  }));
}

const chainHash = (r) => sha256([r.prev_hash, r.ts, r.request_id ?? '', r.actor, r.actor_type, r.action, r.entity, r.entity_id ?? '', r.payload_hash].join('|'));

export async function verifyAuditChain() {
  let prev = GENESIS;
  let checked = 0;
  let last = 0;
  for (;;) {
    const rows = await all('SELECT * FROM audit_trail WHERE id > ? ORDER BY id LIMIT 5000', [last]);
    if (!rows.length) return { valid: true, checked, head: prev };
    for (const r of rows) {
      if (r.prev_hash !== prev || r.hash !== chainHash(r)) return { valid: false, brokenAtId: r.id, checked };
      prev = r.hash;
      last = r.id;
      checked++;
    }
  }
}

export function presentUser(row, reveal) {
  if (!row) return row;
  const { no_telepon, no_telepon_idx, no_telepon_mask, data_tambahan_enc, ...rest } = row;
  rest.no_telepon = no_telepon_mask;
  try {
    rest.data_tambahan = Object.fromEntries(Object.entries(readExtra(row)).filter(([k]) => reveal || !isPrivateColumn(k)));
  } catch { rest.data_tambahan_error = 'decryption failed'; }
  rest.pernah_transaksi = Boolean(rest.status_jual || rest.status_beli || rest.transaksi_lama);
  if (reveal) {
    try { rest.no_telepon = decrypt(no_telepon, PURPOSE.CUSTOMER_PHONE); } catch { rest.no_telepon_error = 'decryption failed'; }
  }
  return rest;
}

export function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read customer identity');
  return true;
}

const getUser = (id) => get('SELECT * FROM transaction_users WHERE id = ?', [id]);

/** A branch-bound key only reaches customers of its own branch; others look like they do not exist. */
async function ownUser(id, actor) {
  const row = await getUser(id);
  if (!row || (actor.cabang && row.cabang_toko !== actor.cabang)) throw notFound('user');
  return row;
}

async function listUsers(query, actor) {
  const reveal = wantsReveal(query, actor);
  const extra = actor.cabang ? [['cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const phone = query.get('no_telepon');
  if (phone) extra.push(['no_telepon_idx = :pidx', { pidx: blindIndex(normalizePhone(phone), PURPOSE.CUSTOMER_PHONE) }]);
  const { where, params } = buildWhere(query, ['provinsi', 'kota_kabupaten', 'kecamatan', 'status_jual', 'status_beli'], { like: ['nama_user'], extra });
  const { limit, offset } = pagination(query);
  const total = (await get(`SELECT COUNT(*) AS n FROM transaction_users ${where}`, params)).n;
  const rows = await all(`SELECT * FROM transaction_users ${where} ORDER BY id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });
  return { data: rows.map((r) => presentUser(r, reveal)), total, limit, offset };
}

async function registerUser(body, actor, requestId) {
  const { row, payload } = buildUser(body, actor);
  try {
    await transaction(async () => {
      await insertUsers([row]);
      const entry = { user_id: row.id, jenis_aktivitas: 'HANYA_DAFTAR', gramasi: 0, nominal: 0, waktu_transaksi: nowIso(), request_id: requestId };
      await insertRecords([entry]);
      await appendAudit([
        { action: 'USER_REGISTER', entity: 'transaction_users', entityId: row.id, payload },
        { action: 'HANYA_DAFTAR', entity: 'gold_transactions', entityId: entry.id, payload: { userId: row.id } },
      ], { requestId, actor });
    }, { ledger: true });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PHONE', 'a user with this phone number already exists');
    throw err;
  }
  return { status: 201, body: { data: presentUser(row, false) } };
}

async function updateUser(id, body, actor, requestId) {
  const extra = cleanExtra(body?.data_tambahan);
  const hasExtra = Object.keys(extra).length > 0;
  // A PATCH may change only free columns, which validate() does not know about.
  const onlyExtra = hasExtra && !Object.keys(USER_SPEC).some((k) => k in body);
  const v = onlyExtra ? {} : validate(body, USER_SPEC, { partial: true });
  if (actor.cabang && v.cabang_toko && v.cabang_toko !== actor.cabang) throw forbidden(`API key is bound to cabang "${actor.cabang}"`);
  const cols = {};
  for (const k of ['nama_user', 'provinsi', 'kota_kabupaten', 'kecamatan', 'cabang_toko']) if (k in v) cols[k] = v[k];
  if (v.no_telepon) {
    const phone = normalizePhone(v.no_telepon);
    Object.assign(cols, {
      no_telepon: encrypt(phone, PURPOSE.CUSTOMER_PHONE),
      no_telepon_idx: blindIndex(phone, PURPOSE.CUSTOMER_PHONE),
      no_telepon_mask: maskPhone(phone),
    });
  }
  try {
    return await transaction(async () => {
      const row = await ownUser(id, actor);
      if (hasExtra) cols.data_tambahan_enc = sealExtra({ ...readExtra(row), ...extra });
      const sets = [...Object.keys(cols).map((k) => `${k} = :${k}`), 'updated_at = :now'].join(', ');
      await run(`UPDATE transaction_users SET ${sets} WHERE id = :id`, { ...cols, now: nowIso(), id });
      await appendAudit([{ action: 'USER_UPDATE', entity: 'transaction_users', entityId: id, payload: hasExtra ? { ...v, data_tambahan: extra } : v }], { requestId, actor });
      return { data: presentUser(await getUser(id), false) };
    }, { ledger: true });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PHONE', 'a user with this phone number already exists');
    throw err;
  }
}

async function listRecords(query, actor) {
  const extra = actor.cabang ? [['u.cabang_toko = :actor_cabang', { actor_cabang: actor.cabang }]] : [];
  const from = query.get('from');
  const to = query.get('to');
  if (from) extra.push(['t.waktu_transaksi >= :from', { from }]);
  if (to) extra.push(['t.waktu_transaksi < :to', { to }]);
  for (const [col, key] of [['t.user_id', 'user_id'], ['t.jenis_aktivitas', 'jenis_aktivitas'], ['u.provinsi', 'provinsi'], ['u.kota_kabupaten', 'kota_kabupaten']]) {
    const v = query.get(key);
    if (v) extra.push([`${col} = :${key}`, { [key]: key === 'jenis_aktivitas' ? v.toUpperCase() : v }]);
  }
  const { where, params } = buildWhere(new URLSearchParams(), [], { extra });
  const { limit, offset } = pagination(query, { defLimit: 100, maxLimit: 1000 });
  const base = `FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id ${where}`;
  const total = await countRecords(query, actor, base, where, params);
  const data = await all(`
    SELECT t.id, t.user_id, u.nama_user, u.provinsi, u.kota_kabupaten, u.kecamatan,
           t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi,
           CASE WHEN t.gramasi > 0 THEN ROUND(t.nominal / t.gramasi) END AS harga_per_gram
    ${base} ORDER BY t.id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });
  return { data, total, limit, offset };
}

/** Counting a large ledger row by row is slow; the common filters are answered from the rollup. */
async function countRecords(query, actor, base, where, params) {
  if (['from', 'to', 'user_id', 'kota_kabupaten'].every((k) => !query.get(k))) {
    const clauses = [];
    const bound = {};
    const filter = (column, value) => { if (value) { clauses.push(`${column} = :${column}`); bound[column] = value; } };
    filter('cabang', actor.cabang);
    filter('provinsi', query.get('provinsi'));
    filter('jenis', query.get('jenis_aktivitas')?.toUpperCase());
    const only = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return (await get(`SELECT COALESCE(SUM(n), 0) AS n FROM rollup_ledger ${only}`, bound)).n;
  }
  // Every ledger row has a user, so the join only matters when filtering on user columns.
  const counted = where.includes('u.') ? base : `FROM gold_transactions t ${where}`;
  return (await get(`SELECT COUNT(*) AS n ${counted}`, params)).n;
}

async function createRecord(body, actor, requestId) {
  const v = buildRecord(body);
  return transaction(async () => {
    await ownUser(v.user_id, actor);
    const row = { ...v, waktu_transaksi: nowIso(), request_id: requestId ?? null };
    await insertRecords([row]);
    await run(`UPDATE transaction_users SET ${FLAG_OF[v.jenis_aktivitas]} = 1, updated_at = ? WHERE id = ?`, [nowIso(), v.user_id]);
    await appendAudit([{ action: v.jenis_aktivitas, entity: 'gold_transactions', entityId: row.id, payload: v }], { requestId, actor });
    return { status: 201, body: { data: { ...row, harga_per_gram: Math.round(row.nominal / row.gramasi) } } };
  }, { ledger: true });
}

/** Reads the trigger-maintained rollups (see ../schema.js), so the cost does not grow with the ledger. */
async function stats(actor) {
  const params = actor?.cabang ? { cabang: actor.cabang } : {};
  const own = actor?.cabang ? 'WHERE cabang = :cabang' : '';
  const [byAktivitas, byProvinsi] = await Promise.all([
    all(`SELECT jenis AS key, SUM(n) AS count, ROUND(SUM(gramasi), 4) AS gramasi, SUM(nominal) AS nominal
         FROM rollup_ledger ${own} GROUP BY jenis HAVING SUM(n) > 0 ORDER BY jenis`, params),
    all(`
      SELECT u.provinsi AS key, u.users, COALESCE(t.jual, 0) AS jual, COALESCE(t.beli, 0) AS beli,
             COALESCE(t.daftar, 0) AS daftar, COALESCE(t.gramasi, 0) AS gramasi, COALESCE(t.nominal, 0) AS nominal
      FROM (SELECT provinsi, SUM(users) AS users FROM rollup_users ${own} GROUP BY provinsi HAVING SUM(users) > 0) u
      LEFT JOIN (SELECT provinsi, SUM(CASE WHEN jenis = 'JUAL_EMAS' THEN n ELSE 0 END) AS jual,
                        SUM(CASE WHEN jenis = 'BELI_EMAS' THEN n ELSE 0 END) AS beli,
                        SUM(CASE WHEN jenis = 'HANYA_DAFTAR' THEN n ELSE 0 END) AS daftar,
                        ROUND(SUM(gramasi), 4) AS gramasi, SUM(nominal) AS nominal
                 FROM rollup_ledger ${own} GROUP BY provinsi) t ON t.provinsi = u.provinsi
      ORDER BY nominal DESC, key`, params),
  ]);
  return { byAktivitas, byProvinsi };
}

export async function handle({ method, segments, query, body, actor, requestId }) {
  const [resource, idStr, sub] = segments;
  if (resource === 'users') {
    if (!idStr) {
      if (method === 'GET') return listUsers(query, actor);
      if (method === 'POST') return registerUser(body, actor, requestId);
    } else {
      const id = parseId(idStr);
      if (method === 'GET' && sub === 'transactions') {
        await ownUser(id, actor);
        query.set('user_id', String(id));
        return listRecords(query, actor);
      }
      if (method === 'GET' && !sub) {
        return { data: presentUser(await ownUser(id, actor), wantsReveal(query, actor)) };
      }
      if ((method === 'PATCH' || method === 'PUT') && !sub) return updateUser(id, body, actor, requestId);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'records') {
    if (idStr) {
      if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'ledger is append-only');
      const row = await get('SELECT * FROM gold_transactions WHERE id = ?', [parseId(idStr)]);
      if (!row || (actor.cabang && (await getUser(row.user_id))?.cabang_toko !== actor.cabang)) throw notFound('transaction');
      return { data: row };
    }
    if (method === 'GET') return listRecords(query, actor);
    if (method === 'POST') return createRecord(body, actor, requestId);
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'ledger is append-only');
  }
  if (resource === 'stats' && method === 'GET') return stats(actor);
  if (resource === 'audit' && method === 'GET') {
    if (actor.role !== 'admin') throw forbidden('audit trail is admin-only');
    if (idStr === 'verify') return verifyAuditChain();
    const { limit, offset } = pagination(query, { defLimit: 100, maxLimit: 1000 });
    return { data: await all('SELECT * FROM audit_trail ORDER BY id DESC LIMIT ? OFFSET ?', [limit, offset]) };
  }
  throw notFound('route');
}

export async function summary() {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const [totalUsersRow, totalRecordsRow, usersByStatus, st, last24h, recent] = await Promise.all([
    get('SELECT COALESCE(SUM(users), 0) AS n FROM rollup_users'),
    get('SELECT COALESCE(SUM(n), 0) AS n FROM rollup_ledger'),
    get(`SELECT COALESCE(SUM(status_jual), 0) AS pernah_jual, COALESCE(SUM(status_beli), 0) AS pernah_beli,
                COUNT(*) FILTER (WHERE status_jual = 0 AND status_beli = 0) AS hanya_daftar FROM transaction_users`),
    stats(),
    all(`SELECT jenis_aktivitas AS key, COUNT(*) AS count, SUM(nominal) AS nominal FROM gold_transactions
         WHERE waktu_transaksi >= ? GROUP BY jenis_aktivitas`, [yesterday]),
    all(`SELECT t.id, u.nama_user, u.kota_kabupaten, t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi
         FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 10`),
  ]);
  return {
    totalUsers: totalUsersRow.n,
    totalRecords: totalRecordsRow.n,
    usersByStatus,
    ...st,
    last24h,
    recent,
  };
}
