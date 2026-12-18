// Cluster 3 — Data Transaksi Emas. Schema: transactions
// - transaction_users: customer profile; phone number encrypted (AES-256-GCM) + blind index.
// - gold_transactions: append-only ledger (JUAL_EMAS / BELI_EMAS / HANYA_DAFTAR).
// - audit_trail: append-only, SHA-256 hash-chained; every write lands in the same SQL
//   transaction as its audit entry under an advisory lock so the chain never forks.
import { createHash } from 'node:crypto';
import { getDb, withTransaction, schemaOf } from '../dbManager.js';
import { encrypt, decrypt, encryptJson, decryptJson, blindIndex, PURPOSE } from '../cryptoVault.js';
import { extraColumnName, isPrivateColumn } from '../import/classify.js';
import {
  HttpError, validate, pagination, buildWhere, parseId, isUniqueViolation, notFound, forbidden, nowIso,
} from './common.js';

export const JENIS_AKTIVITAS = ['JUAL_EMAS', 'BELI_EMAS', 'HANYA_DAFTAR'];
const GENESIS = '0'.repeat(64);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const txSchema = () => schemaOf('transactions');
const tbl = (name) => `"${txSchema()}".${name}`;
const db = (client = null) => getDb('transactions', client);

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

function sealExtra(extra) {
  const entries = Object.entries(extra).filter(([, v]) => v !== null);
  if (entries.length > MAX_EXTRA_COLUMNS) throw invalid(`maksimal ${MAX_EXTRA_COLUMNS} kolom tambahan per nasabah`);
  return entries.length ? encryptJson(Object.fromEntries(entries), PURPOSE.CUSTOMER_EXTRA) : null;
}

/** Import: fills in columns a customer does not have yet (never overwrites). Returns true if changed. */
export async function addExtraColumns(id, input, actor, requestId, client = null) {
  const extra = cleanExtra(input);
  const d = db(client);
  const row = await d.one(`SELECT data_tambahan_enc FROM ${tbl('transaction_users')} WHERE id = $1`, [id]);
  const stored = readExtra(row);
  const added = Object.keys(extra).filter((k) => extra[k] !== null && !Object.hasOwn(stored, k));
  if (!added.length) return false;
  const merged = { ...stored, ...Object.fromEntries(added.map((k) => [k, extra[k]])) };
  await d.run(`UPDATE ${tbl('transaction_users')} SET data_tambahan_enc = $1, updated_at = $2 WHERE id = $3`, [sealExtra(merged), nowIso(), id]);
  await appendAudit(client, { requestId, actor, action: 'USER_ADD_COLUMNS', entity: 'transaction_users', entityId: id, payload: added });
  return true;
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

export async function appendAudit(client, { requestId, actor, action, entity, entityId, payload }) {
  const d = db(client);
  // Serialize audit chain tip updates across concurrent connections in Postgres.
  await d.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${txSchema()}.audit_trail`]);
  const prev = (await d.one(`SELECT hash FROM ${tbl('audit_trail')} ORDER BY id DESC LIMIT 1`))?.hash ?? GENESIS;
  const ts = nowIso();
  const payloadHash = sha256(JSON.stringify(payload ?? null));
  const hash = sha256([prev, ts, requestId ?? '', actor.id, actor.type, action, entity, entityId ?? '', payloadHash].join('|'));
  await d.run(
    `INSERT INTO ${tbl('audit_trail')} (ts, request_id, actor, actor_type, action, entity, entity_id, payload_hash, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [ts, requestId ?? null, actor.id, actor.type, action, entity, entityId ?? null, payloadHash, prev, hash],
  );
}

/** Migration: raises "has transacted" flags on a customer (never lowers them). Returns true if changed. */
export async function markTransacted(id, flags, actor, requestId, client = null) {
  const d = db(client);
  const row = await d.one(`SELECT status_jual, status_beli, transaksi_lama FROM ${tbl('transaction_users')} WHERE id = $1`, [id]);
  const raised = Object.keys(flags).filter((k) => flags[k] === 1 && row[k] === 0 && ['status_jual', 'status_beli', 'transaksi_lama'].includes(k));
  if (!raised.length) return false;
  await d.run(
    `UPDATE ${tbl('transaction_users')} SET ${raised.map((k) => `${k} = 1`).join(', ')}, updated_at = $1 WHERE id = $2`,
    [nowIso(), id],
  );
  await appendAudit(client, { requestId, actor, action: 'USER_MIGRATE_FLAGS', entity: 'transaction_users', entityId: id, payload: raised });
  return true;
}

export async function verifyAuditChain() {
  const d = db();
  let prev = GENESIS;
  let count = 0;
  let lastId = 0;
  for (;;) {
    const rows = await d.all(`SELECT * FROM ${tbl('audit_trail')} WHERE id > $1 ORDER BY id LIMIT 1000`, [lastId]);
    if (!rows.length) break;
    for (const r of rows) {
      const expect = sha256([prev, r.ts, r.request_id ?? '', r.actor, r.actor_type, r.action, r.entity, r.entity_id ?? '', r.payload_hash].join('|'));
      if (r.prev_hash !== prev || r.hash !== expect) return { valid: false, brokenAtId: r.id, checked: count };
      prev = r.hash;
      count++;
      lastId = r.id;
    }
  }
  return { valid: true, checked: count, head: prev };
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

const getUser = (id, client = null) => db(client).one(`SELECT * FROM ${tbl('transaction_users')} WHERE id = $1`, [id]);

/** A branch-bound key only reaches customers of its own branch; others look like they do not exist. */
async function ownUser(id, actor, client = null) {
  const row = await getUser(id, client);
  if (!row || (actor.cabang && row.cabang_toko !== actor.cabang)) throw notFound('user');
  return row;
}

async function listUsers(query, actor) {
  const reveal = wantsReveal(query, actor);
  const extra = actor.cabang ? [[(p) => `cabang_toko = ${p}`, actor.cabang]] : [];
  const phone = query.get('no_telepon');
  if (phone) extra.push([(p) => `no_telepon_idx = ${p}`, blindIndex(normalizePhone(phone), PURPOSE.CUSTOMER_PHONE)]);
  const { where, params } = buildWhere(query, ['provinsi', 'kota_kabupaten', 'kecamatan', 'status_jual', 'status_beli'], { like: ['nama_user'], extra });
  const { limit, offset } = pagination(query);
  const total = (await db().one(`SELECT COUNT(*) AS n FROM ${tbl('transaction_users')} ${where}`, params)).n;
  const rows = await db().all(
    `SELECT * FROM ${tbl('transaction_users')} ${where} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { data: rows.map((r) => presentUser(r, reveal)), total, limit, offset };
}

export async function registerUser(body, actor, requestId, { waktu = null, tx = null } = {}) {
  const v = validate(body, USER_SPEC);
  const phone = normalizePhone(v.no_telepon);
  const extra = cleanExtra(body.data_tambahan);
  try {
    return await withTransaction(async (client) => {
      const user = await db(client).one(`
        INSERT INTO ${tbl('transaction_users')} (nama_user, no_telepon, no_telepon_idx, no_telepon_mask, provinsi, kota_kabupaten, kecamatan, cabang_toko, data_tambahan_enc)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *`, [
        v.nama_user, encrypt(phone, PURPOSE.CUSTOMER_PHONE), blindIndex(phone, PURPOSE.CUSTOMER_PHONE), maskPhone(phone),
        v.provinsi, v.kota_kabupaten, v.kecamatan, actor.cabang ?? v.cabang_toko ?? null, sealExtra(extra),
      ]);
      const userId = user.id;
      if (waktu) await db(client).run(`UPDATE ${tbl('transaction_users')} SET created_at = $1 WHERE id = $2`, [waktu, userId]);
      const txRow = await db(client).one(
        `INSERT INTO ${tbl('gold_transactions')} (user_id, jenis_aktivitas, gramasi, nominal, request_id, waktu_transaksi)
         VALUES ($1, 'HANYA_DAFTAR', 0, 0, $2, $3) RETURNING id`,
        [userId, requestId ?? null, waktu ?? nowIso()],
      );
      await appendAudit(client, { requestId, actor, action: 'USER_REGISTER', entity: 'transaction_users', entityId: userId, payload: { ...v, no_telepon: phone, data_tambahan: extra } });
      await appendAudit(client, { requestId, actor, action: 'HANYA_DAFTAR', entity: 'gold_transactions', entityId: txRow.id, payload: { userId } });
      return { status: 201, body: { data: presentUser(await getUser(userId, client), false) } };
    }, tx);
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PHONE', 'a user with this phone number already exists');
    throw err;
  }
}

async function updateUser(id, body, actor, requestId) {
  const extra = cleanExtra(body?.data_tambahan);
  const hasExtra = Object.keys(extra).length > 0;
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
    return await withTransaction(async (client) => {
      const row = await ownUser(id, actor, client);
      if (hasExtra) cols.data_tambahan_enc = sealExtra({ ...readExtra(row), ...extra });
      const entries = Object.entries(cols);
      const sets = [...entries.map(([k], i) => `${k} = $${i + 1}`), `updated_at = $${entries.length + 1}`].join(', ');
      const vals = [...entries.map(([, val]) => val), nowIso(), id];
      const updated = await db(client).one(
        `UPDATE ${tbl('transaction_users')} SET ${sets} WHERE id = $${vals.length} RETURNING *`,
        vals,
      );
      await appendAudit(client, { requestId, actor, action: 'USER_UPDATE', entity: 'transaction_users', entityId: id, payload: hasExtra ? { ...v, data_tambahan: extra } : v });
      return { data: presentUser(updated, false) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PHONE', 'a user with this phone number already exists');
    throw err;
  }
}

async function listRecords(query, actor) {
  const extra = actor.cabang ? [[(p) => `u.cabang_toko = ${p}`, actor.cabang]] : [];
  const from = query.get('from');
  const to = query.get('to');
  if (from) extra.push([(p) => `t.waktu_transaksi >= ${p}`, from]);
  if (to) extra.push([(p) => `t.waktu_transaksi < ${p}`, to]);
  for (const [col, key] of [['t.user_id', 'user_id'], ['t.jenis_aktivitas', 'jenis_aktivitas'], ['u.provinsi', 'provinsi'], ['u.kota_kabupaten', 'kota_kabupaten']]) {
    const v = query.get(key);
    if (v) extra.push([(p) => `${col} = ${p}`, key === 'jenis_aktivitas' ? v.toUpperCase() : v]);
  }
  const { where, params } = buildWhere(new URLSearchParams(), [], { extra });
  const { limit, offset } = pagination(query, { defLimit: 100, maxLimit: 1000 });
  const base = `FROM ${tbl('gold_transactions')} t JOIN ${tbl('transaction_users')} u ON u.id = t.user_id ${where}`;
  const total = await countRecords(query, actor, base, where, params);
  const data = await db().all(`
    SELECT t.id, t.user_id, u.nama_user, u.provinsi, u.kota_kabupaten, u.kecamatan,
           t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi,
           CASE WHEN t.gramasi > 0 THEN ROUND(t.nominal::numeric / t.gramasi::numeric)::bigint END AS harga_per_gram
    ${base} ORDER BY t.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
  [...params, limit, offset]);
  return { data, total, limit, offset };
}

/** Counting a large ledger row by row is slow; the common filters are answered from the rollup. */
async function countRecords(query, actor, base, where, params) {
  if (['from', 'to', 'user_id', 'kota_kabupaten'].every((k) => !query.get(k))) {
    const clauses = [];
    const bound = [];
    const filter = (column, value) => {
      if (value) { bound.push(value); clauses.push(`${column} = $${bound.length}`); }
    };
    filter('cabang', actor.cabang);
    filter('provinsi', query.get('provinsi'));
    filter('jenis', query.get('jenis_aktivitas')?.toUpperCase());
    const only = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return (await db().one(`SELECT COALESCE(SUM(n), 0) AS n FROM ${tbl('rollup_ledger')} ${only}`, bound)).n;
  }
  const counted = where.includes('u.') ? base : `FROM ${tbl('gold_transactions')} t ${where}`;
  return (await db().one(`SELECT COUNT(*) AS n ${counted}`, params)).n;
}

export async function createRecord(body, actor, requestId, { waktu = null, tx = null } = {}) {
  const v = validate(body, RECORD_SPEC);
  v.gramasi = Math.round(v.gramasi * 10000) / 10000;
  return withTransaction(async (client) => {
    await ownUser(v.user_id, actor, client);
    const row = await db(client).one(
      `INSERT INTO ${tbl('gold_transactions')} (user_id, jenis_aktivitas, gramasi, nominal, request_id, waktu_transaksi)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [v.user_id, v.jenis_aktivitas, v.gramasi, v.nominal, requestId ?? null, waktu ?? nowIso()],
    );
    const flag = v.jenis_aktivitas === 'JUAL_EMAS' ? 'status_jual' : 'status_beli';
    await db(client).run(`UPDATE ${tbl('transaction_users')} SET ${flag} = 1, updated_at = $1 WHERE id = $2`, [nowIso(), v.user_id]);
    await appendAudit(client, { requestId, actor, action: v.jenis_aktivitas, entity: 'gold_transactions', entityId: row.id, payload: v });
    return { status: 201, body: { data: { ...row, harga_per_gram: Math.round(row.nominal / row.gramasi) } } };
  }, tx);
}

/** Reads the trigger-maintained rollups (see ../rollups.js), so the cost does not grow with the ledger. */
async function stats(actor) {
  const d = db();
  const params = actor?.cabang ? [actor.cabang] : [];
  const own = actor?.cabang ? 'WHERE cabang = $1' : '';
  const [byAktivitas, byProvinsi] = await Promise.all([
    d.all(`SELECT jenis AS key, SUM(n) AS count, ROUND(SUM(gramasi)::numeric, 4) AS gramasi, SUM(nominal) AS nominal
           FROM ${tbl('rollup_ledger')} ${own} GROUP BY jenis HAVING SUM(n) > 0`, params),
    d.all(`
      SELECT u.provinsi AS key, u.users, COALESCE(t.jual, 0) AS jual, COALESCE(t.beli, 0) AS beli,
             COALESCE(t.daftar, 0) AS daftar, COALESCE(t.gramasi, 0) AS gramasi, COALESCE(t.nominal, 0) AS nominal
      FROM (SELECT provinsi, SUM(users) AS users FROM ${tbl('rollup_users')} ${own} GROUP BY provinsi HAVING SUM(users) > 0) u
      LEFT JOIN (SELECT provinsi, SUM(CASE WHEN jenis = 'JUAL_EMAS' THEN n ELSE 0 END) AS jual,
                        SUM(CASE WHEN jenis = 'BELI_EMAS' THEN n ELSE 0 END) AS beli,
                        SUM(CASE WHEN jenis = 'HANYA_DAFTAR' THEN n ELSE 0 END) AS daftar,
                        ROUND(SUM(gramasi)::numeric, 4) AS gramasi, SUM(nominal) AS nominal
                 FROM ${tbl('rollup_ledger')} ${own} GROUP BY provinsi) t ON t.provinsi = u.provinsi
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
      const row = await db().one(`SELECT * FROM ${tbl('gold_transactions')} WHERE id = $1`, [parseId(idStr)]);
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
    return { data: await db().all(`SELECT * FROM ${tbl('audit_trail')} ORDER BY id DESC LIMIT $1 OFFSET $2`, [limit, offset]) };
  }
  throw notFound('route');
}

export async function summary() {
  const d = db();
  const [s, totUsers, totRecs, usersByStatus, last24h, recent] = await Promise.all([
    stats(),
    d.one(`SELECT COALESCE(SUM(users), 0) AS n FROM ${tbl('rollup_users')}`),
    d.one(`SELECT COALESCE(SUM(n), 0) AS n FROM ${tbl('rollup_ledger')}`),
    d.one(`SELECT COALESCE(SUM(status_jual), 0) AS pernah_jual, COALESCE(SUM(status_beli), 0) AS pernah_beli,
                  COUNT(*) FILTER (WHERE status_jual = 0 AND status_beli = 0) AS hanya_daftar
           FROM ${tbl('transaction_users')}`),
    d.all(`SELECT jenis_aktivitas AS key, COUNT(*) AS count, COALESCE(SUM(nominal), 0) AS nominal
           FROM ${tbl('gold_transactions')}
           WHERE waktu_transaksi >= now() - interval '1 day' GROUP BY jenis_aktivitas`),
    d.all(`SELECT t.id, u.nama_user, u.kota_kabupaten, t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi
           FROM ${tbl('gold_transactions')} t JOIN ${tbl('transaction_users')} u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 10`),
  ]);
  return {
    totalUsers: totUsers.n,
    totalRecords: totRecs.n,
    usersByStatus,
    byAktivitas: s.byAktivitas,
    byProvinsi: s.byProvinsi,
    last24h,
    recent,
  };
}
