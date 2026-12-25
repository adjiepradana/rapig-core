// PostgreSQL access for all services: one database, one connection pool per process.
// Queries take ? or :name placeholders. Inside transaction() every query of the same async call chain
// automatically uses the transaction's connection, so repositories need not pass it around.
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { SCHEMA, OUTLETS, OUTLETS_MONCS_MIGRATION, MONCS_FOUNDATION, MONCS_PHASE2, MONCS_PHASE3, PRODUCTS, LMS, MONCS_IONBIT_VISITS, KARYAWAN_PROFIL_MIGRATION, IONBIT_TX_META, WEBSITE_OUTLETS, CS_ROLE_MIGRATION, KARYAWAN_RESIGN, SCHEMA_VERSION } from './schema.js';
import { upgradeFrom1 } from './mergeEmployees.js';

// COUNT / SUM / BIGINT / NUMERIC as JS numbers: all amounts here are far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

const LEDGER_LOCK = 720_001;
const SCHEMA_LOCK = 720_002;
const LOCK_TIMEOUT_MS = 5000; // then the caller gets 503 DB_BUSY

let pool = null;
const current = new AsyncLocalStorage(); // the open transaction: { client, ledger }

const yes = (v) => /^(1|true|yes)$/i.test(v ?? '');
const no = (v) => /^(0|false|no)$/i.test(v ?? '');

/** DATABASE_URL, or the separate PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD variables. */
function connectionConfig() {
  const { DATABASE_URL, PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD, PGSSL, PGSSL_REJECT_UNAUTHORIZED } = process.env;
  const ssl = yes(PGSSL) ? { ssl: { rejectUnauthorized: !no(PGSSL_REJECT_UNAUTHORIZED) } } : {};
  if (DATABASE_URL) return { connectionString: DATABASE_URL, ...ssl };
  if (!PGHOST && !PGPASSWORD) throw new Error('koneksi database belum diisi: set DATABASE_URL, mis. postgres://rapig:password@127.0.0.1:5432/rapig_core');
  return { host: PGHOST || '127.0.0.1', port: Number(PGPORT || 5432), database: PGDATABASE || 'rapig_core', user: PGUSER || 'rapig', password: PGPASSWORD ?? '', ...ssl };
}

function getPool() {
  if (pool) return pool;
  pool = new pg.Pool({
    ...connectionConfig(),
    max: Math.max(Number(process.env.PGPOOL_MAX) || 10, 2),
    connectionTimeoutMillis: 5000,
    application_name: `rapig-core:${process.env.RAPIG_SERVICE || 'main'}`,
  });
  pool.on('error', (err) => console.error('[db] idle connection lost:', err.message)); // the pool reconnects by itself
  return pool;
}

/* ------------------------------------------------------------------ queries */

const compiled = new Map();
/** ? and :name -> $1, $2, ... (leaves 'string literals' and ::casts alone). */
function compile(sql) {
  let c = compiled.get(sql);
  if (c) return c;
  const names = [];
  let positional = 0;
  const text = sql.replace(/'(?:[^']|'')*'|::|:([a-z_]\w*)|\?/gi, (m, name) => {
    if (m === '?') return `$${++positional}`;
    if (!name) return m;
    if (!names.includes(name)) names.push(name);
    return `$${names.indexOf(name) + 1}`;
  });
  c = { text, names };
  if (compiled.size >= 500) compiled.delete(compiled.keys().next().value); // filter combinations are unbounded
  compiled.set(sql, c);
  return c;
}

/** PostgreSQL text cannot hold NUL characters. */
const clean = (v) => {
  if (typeof v === 'string') return v.includes('\0') ? v.replaceAll('\0', '\uFFFD') : v;
  return Array.isArray(v) ? v.map(clean) : v;
};

function query(sql, params) {
  const { text, names } = compile(sql);
  const values = (Array.isArray(params) ? params : names.map((n) => params[n])).map(clean);
  return (current.getStore()?.client ?? getPool()).query(text, values);
}

export const all = async (sql, params = []) => (await query(sql, params)).rows;
export const get = async (sql, params = []) => (await query(sql, params)).rows[0];
/** Returns the number of affected rows. */
export const run = async (sql, params = []) => (await query(sql, params)).rowCount;

/** Inserts many rows with one statement. columns: { name: sqlType }; missing values become NULL. */
export async function bulkInsert(table, columns, rows, suffix = '') {
  if (!rows.length) return 0;
  const names = Object.keys(columns);
  return run(
    `INSERT INTO ${table} (${names.join(', ')}) SELECT * FROM unnest(${names.map((n) => `?::${columns[n]}[]`).join(', ')}) ${suffix}`,
    names.map((n) => rows.map((r) => r[n] ?? null)),
  );
}

/* ------------------------------------------------------------------ transactions */

/**
 * Runs fn in a transaction (joins the open one, if any).
 * ledger: also take the lock that serializes every write to customers, ledger and audit trail. The audit
 * trail is a hash chain, so two writers must never append to it at the same time. Always taken first, which
 * also rules out deadlocks between those tables.
 */
export async function transaction(fn, { ledger = false } = {}) {
  const open = current.getStore();
  if (open) {
    if (ledger && !open.ledger) throw new Error('the ledger lock must be taken by the outermost transaction');
    return fn();
  }
  const client = await getPool().connect();
  const ignore = () => {}; // a connection lost between two queries: the next query reports it
  client.on('error', ignore);
  let broken;
  try {
    await client.query(`BEGIN; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS};${ledger ? ` SELECT pg_advisory_xact_lock(${LEDGER_LOCK});` : ''}`);
    const out = await current.run({ client, ledger }, fn);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { broken = e; }
    throw err;
  } finally {
    client.off('error', ignore);
    client.release(broken);
  }
}

/** The next n ids of a ledger table. Gapless, also after a rolled back import; safe because of the ledger lock. */
export async function nextIds(table, n) {
  if (!current.getStore()?.ledger) throw new Error('nextIds needs the ledger lock');
  const { id } = await get(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`);
  return Array.from({ length: n }, (_, i) => id + i + 1);
}

/* ------------------------------------------------------------------ errors */

export const isUniqueViolation = (err) => err?.code === '23505';
/** A value PostgreSQL cannot read as the column's type, e.g. user_id=abc, or one that is out of range. */
export const isBadInput = (err) => ['22P02', '22003', '22007', '22008'].includes(err?.code);
/** Locked, overloaded, restarting or unreachable: worth a retry. */
export const isUnavailable = (err) => /^(55P03|40P01|40001|53\d{3}|57P0[1-5]|08\w{3}|ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)$/.test(err?.code ?? '')
  || /timeout exceeded when trying to connect|Connection terminated/i.test(err?.message ?? '');

/* ------------------------------------------------------------------ lifecycle */

/** Waits for the server (it may still be starting), then creates or upgrades the schema if needed. */
export async function initDb({ waitMs = 60_000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { await get('SELECT 1'); break; }
    catch (err) {
      if (!isUnavailable(err) || Date.now() > deadline) throw err;
      console.log(`[db] menunggu PostgreSQL: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await transaction(async () => {
    await run(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`);
    await run('CREATE TABLE IF NOT EXISTS skema (versi INTEGER NOT NULL)');
    const versi = (await get('SELECT versi FROM skema'))?.versi;
    if (versi === SCHEMA_VERSION) return;
    if (versi === 1) {
      await upgradeFrom1();
      await current.getStore().client.query(OUTLETS);
      await current.getStore().client.query(OUTLETS_MONCS_MIGRATION);
      await current.getStore().client.query(MONCS_FOUNDATION);
      await current.getStore().client.query(MONCS_PHASE2);
      await current.getStore().client.query(MONCS_PHASE3);
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 2) {
      await current.getStore().client.query(OUTLETS);
      await current.getStore().client.query(OUTLETS_MONCS_MIGRATION);
      await current.getStore().client.query(MONCS_FOUNDATION);
      await current.getStore().client.query(MONCS_PHASE2);
      await current.getStore().client.query(MONCS_PHASE3);
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 3) {
      await current.getStore().client.query(OUTLETS_MONCS_MIGRATION);
      await current.getStore().client.query(MONCS_FOUNDATION);
      await current.getStore().client.query(MONCS_PHASE2);
      await current.getStore().client.query(MONCS_PHASE3);
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 4) {
      await current.getStore().client.query(MONCS_PHASE2);
      await current.getStore().client.query(MONCS_PHASE3);
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 5) {
      await current.getStore().client.query(MONCS_PHASE3);
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 6) {
      await current.getStore().client.query(PRODUCTS);
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 7) {
      await current.getStore().client.query(LMS);
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 8) {
      await current.getStore().client.query(MONCS_IONBIT_VISITS);
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 9) {
      await current.getStore().client.query(KARYAWAN_PROFIL_MIGRATION);
      await current.getStore().client.query(IONBIT_TX_META);
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 10) {
      await current.getStore().client.query(WEBSITE_OUTLETS);
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 11) {
      await current.getStore().client.query(CS_ROLE_MIGRATION);
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi === 12) {
      await current.getStore().client.query(KARYAWAN_RESIGN);
      await grantAdminScopes(['outlets', 'customer_services', 'monitoring_cs', 'products', 'lms']);
      await run('UPDATE skema SET versi = ?', [SCHEMA_VERSION]);
      return;
    }
    if (versi !== undefined) throw new Error(`skema database versi ${versi}, aplikasi ini butuh versi ${SCHEMA_VERSION}`);
    await current.getStore().client.query(SCHEMA);
    await run('INSERT INTO skema (versi) VALUES (?)', [SCHEMA_VERSION]);
  });
}

async function grantAdminScopes(required) {
  const admins = await all("SELECT id, scopes FROM admin_users WHERE role = 'admin'");
  for (const a of admins) {
    let scopes;
    try { scopes = JSON.parse(a.scopes); } catch { continue; }
    if (!Array.isArray(scopes)) continue;
    let changed = false;
    for (const s of required) {
      if (!scopes.includes(s)) { scopes.push(s); changed = true; }
    }
    if (changed) await run('UPDATE admin_users SET scopes = ? WHERE id = ?', [JSON.stringify(scopes), a.id]);
  }
}

export async function closeDb() {
  const p = pool;
  pool = null;
  await p?.end();
}
