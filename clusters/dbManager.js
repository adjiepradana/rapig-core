// PostgreSQL connection pool, schema DDL, and transaction helpers for all 4 clusters
// (control, frontoffice, backoffice, transactions) stored as 4 isolated schemas in 1 database.
import pg from 'pg';

const { Pool, types } = pg;

// Parse BIGINT (int8, OID 20) & NUMERIC (OID 1700) as JS numbers (nominal max is 1e13 < MAX_SAFE_INTEGER),
// and TIMESTAMPTZ (OID 1184) as ISO-8601 UTC strings to match API/dashboard formatting.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
types.setTypeParser(1184, (v) => (v === null ? null : new Date(v).toISOString()));

export const DB_NAMES = ['control', 'frontoffice', 'backoffice', 'transactions'];

const SCHEMA_PREFIX = (process.env.RAPIG_PG_SCHEMA_PREFIX || '').replace(/[^a-zA-Z0-9_]/g, '');
export const schemaOf = (name) => {
  if (!DB_NAMES.includes(name)) throw new Error(`unknown database schema "${name}"`);
  return `${SCHEMA_PREFIX}${name}`;
};

let pool = null;
let initPromise = null;

function poolConfig() {
  const max = Math.max(Number(process.env.PGPOOL_MAX || 10) || 10, 2);
  const ssl = /^(1|true|yes)$/i.test(process.env.PGSSL ?? '')
    ? { rejectUnauthorized: !/^(0|false|no)$/i.test(process.env.PGSSL_REJECT_UNAUTHORIZED ?? '1') }
    : undefined;
  const base = {
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(ssl ? { ssl } : {}),
  };
  if (process.env.DATABASE_URL) return { connectionString: process.env.DATABASE_URL, ...base };
  return {
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || 'rapig_core',
    user: process.env.PGUSER || 'rapig',
    password: process.env.PGPASSWORD ?? '',
    ...base,
  };
}

export function getPool() {
  if (!pool) pool = new Pool(poolConfig());
  return pool;
}

function wrapRunner(runner) {
  return {
    query: (sql, params = []) => runner.query(sql, params),
    all: async (sql, params = []) => (await runner.query(sql, params)).rows,
    one: async (sql, params = []) => (await runner.query(sql, params)).rows[0],
    run: async (sql, params = []) => {
      const res = await runner.query(sql, params);
      return { rowCount: res.rowCount ?? 0, rows: res.rows };
    },
    exec: (sql) => runner.query(sql),
  };
}

/** Returns a query helper (pool-backed when outside a transaction, or bound to a PoolClient). */
export function getDb(_name, client = null) {
  return wrapRunner(client || getPool());
}

/**
 * Runs fn(tx) inside BEGIN ... COMMIT (rolls back on throw).
 * When called with an existing tx client, uses a SAVEPOINT so nested failures don't abort the outer tx.
 */
export async function withTransaction(fn, parentClient = null) {
  if (parentClient) {
    const sp = `sp_${Math.random().toString(36).slice(2, 10)}`;
    await parentClient.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(parentClient);
      await parentClient.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      try { await parentClient.query(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`); } catch { /* noop */ }
      throw err;
    }
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* noop */ }
    throw err;
  } finally {
    client.release();
  }
}

export function buildSchemaDdl() {
  const c = schemaOf('control');
  const fo = schemaOf('frontoffice');
  const bo = schemaOf('backoffice');
  const tx = schemaOf('transactions');
  return [
    `CREATE SCHEMA IF NOT EXISTS "${c}"`,
    `CREATE SCHEMA IF NOT EXISTS "${fo}"`,
    `CREATE SCHEMA IF NOT EXISTS "${bo}"`,
    `CREATE SCHEMA IF NOT EXISTS "${tx}"`,

    // ---- control ----
    `CREATE TABLE IF NOT EXISTS "${c}".api_keys (
      id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      key_id          TEXT NOT NULL UNIQUE,
      key_hash        TEXT NOT NULL,
      hmac_secret_enc TEXT NOT NULL,
      label           TEXT NOT NULL,
      cabang_toko     TEXT,
      scopes          TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at    TIMESTAMPTZ,
      revoked_at      TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS "${c}".admin_users (
      id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      username        TEXT NOT NULL,
      password_hash   TEXT NOT NULL,
      role            TEXT NOT NULL CHECK (role IN ('admin','backoffice')),
      scopes          TEXT NOT NULL,
      disabled        SMALLINT NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
      session_version INTEGER NOT NULL DEFAULT 0,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_login_at   TIMESTAMPTZ
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_username_lower ON "${c}".admin_users (LOWER(username))`,
    `CREATE TABLE IF NOT EXISTS "${c}".revoked_sessions (
      jti        TEXT PRIMARY KEY,
      expires_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS "${c}".audit_logs (
      id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ts         TIMESTAMPTZ NOT NULL DEFAULT now(),
      category   TEXT NOT NULL CHECK (category IN ('gateway','admin','auth')),
      request_id TEXT,
      actor      TEXT,
      actor_type TEXT,
      ip         TEXT,
      cluster    TEXT,
      method     TEXT,
      path       TEXT,
      status     INTEGER,
      latency_ms DOUBLE PRECISION,
      bytes_in   BIGINT,
      bytes_out  BIGINT,
      detail     TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_audit_ts ON "${c}".audit_logs(ts)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_cluster ON "${c}".audit_logs(cluster, ts)`,
    `CREATE TABLE IF NOT EXISTS "${c}".used_nonces (
      nonce_key  TEXT PRIMARY KEY,
      expires_at BIGINT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_nonce_exp ON "${c}".used_nonces(expires_at)`,

    // ---- frontoffice ----
    `CREATE TABLE IF NOT EXISTS "${fo}".frontoffice_employees (
      id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      nip              TEXT NOT NULL UNIQUE,
      nama_lengkap     TEXT NOT NULL,
      jenis_pekerjaan  TEXT NOT NULL,
      cabang_toko      TEXT NOT NULL,
      perusahaan       TEXT,
      sub_divisi       TEXT,
      kategori_jabatan TEXT,
      provinsi         TEXT NOT NULL,
      kota             TEXT NOT NULL,
      kecamatan        TEXT NOT NULL,
      status_aktif     SMALLINT NOT NULL DEFAULT 1 CHECK (status_aktif IN (0,1)),
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_fo_cabang ON "${fo}".frontoffice_employees(cabang_toko)`,
    `CREATE INDEX IF NOT EXISTS idx_fo_wilayah ON "${fo}".frontoffice_employees(provinsi, kota, kecamatan)`,
    `CREATE INDEX IF NOT EXISTS idx_fo_jenis ON "${fo}".frontoffice_employees(jenis_pekerjaan)`,

    // ---- backoffice ----
    `CREATE TABLE IF NOT EXISTS "${bo}".backoffice_employees (
      id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      nip                 TEXT NOT NULL UNIQUE,
      nama_lengkap        TEXT NOT NULL,
      divisi              TEXT NOT NULL,
      asal_kota_kabupaten TEXT NOT NULL,
      perusahaan          TEXT,
      jabatan             TEXT,
      data_sensitif_enc   TEXT,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_bo_divisi ON "${bo}".backoffice_employees(divisi)`,
    `CREATE INDEX IF NOT EXISTS idx_bo_asal ON "${bo}".backoffice_employees(asal_kota_kabupaten)`,

    // ---- transactions ----
    `CREATE TABLE IF NOT EXISTS "${tx}".transaction_users (
      id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      nama_user         TEXT NOT NULL,
      no_telepon        TEXT NOT NULL,
      no_telepon_idx    TEXT NOT NULL UNIQUE,
      no_telepon_mask   TEXT NOT NULL,
      status_jual       SMALLINT NOT NULL DEFAULT 0 CHECK (status_jual IN (0,1)),
      status_beli       SMALLINT NOT NULL DEFAULT 0 CHECK (status_beli IN (0,1)),
      transaksi_lama    SMALLINT NOT NULL DEFAULT 0 CHECK (transaksi_lama IN (0,1)),
      provinsi          TEXT NOT NULL,
      kota_kabupaten    TEXT NOT NULL,
      kecamatan         TEXT NOT NULL,
      cabang_toko       TEXT,
      data_tambahan_enc TEXT,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tu_wilayah ON "${tx}".transaction_users(provinsi, kota_kabupaten, kecamatan)`,
    `CREATE INDEX IF NOT EXISTS idx_tu_cabang ON "${tx}".transaction_users(cabang_toko)`,
    `CREATE INDEX IF NOT EXISTS idx_tu_kota_lower ON "${tx}".transaction_users(LOWER(kota_kabupaten), LOWER(kecamatan), status_jual, status_beli, transaksi_lama)`,
    `CREATE INDEX IF NOT EXISTS idx_tu_status ON "${tx}".transaction_users(status_jual, status_beli)`,

    `CREATE TABLE IF NOT EXISTS "${tx}".gold_transactions (
      id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id         BIGINT NOT NULL REFERENCES "${tx}".transaction_users(id),
      jenis_aktivitas TEXT NOT NULL CHECK (jenis_aktivitas IN ('JUAL_EMAS','BELI_EMAS','HANYA_DAFTAR')),
      gramasi         DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (gramasi >= 0),
      nominal         BIGINT NOT NULL DEFAULT 0 CHECK (nominal >= 0),
      waktu_transaksi TIMESTAMPTZ NOT NULL DEFAULT now(),
      request_id      TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gt_user ON "${tx}".gold_transactions(user_id, waktu_transaksi)`,
    `CREATE INDEX IF NOT EXISTS idx_gt_jenis ON "${tx}".gold_transactions(jenis_aktivitas, waktu_transaksi)`,
    `CREATE INDEX IF NOT EXISTS idx_gt_jenis_id ON "${tx}".gold_transactions(jenis_aktivitas)`,
    `CREATE INDEX IF NOT EXISTS idx_gt_waktu_cover ON "${tx}".gold_transactions(waktu_transaksi, jenis_aktivitas, nominal)`,

    `CREATE TABLE IF NOT EXISTS "${tx}".audit_trail (
      id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ts           TEXT NOT NULL,
      request_id   TEXT,
      actor        TEXT NOT NULL,
      actor_type   TEXT NOT NULL,
      action       TEXT NOT NULL,
      entity       TEXT NOT NULL,
      entity_id    BIGINT,
      payload_hash TEXT NOT NULL,
      prev_hash    TEXT NOT NULL,
      hash         TEXT NOT NULL UNIQUE
    )`,

    `CREATE OR REPLACE FUNCTION "${tx}".prevent_mutation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
    END;
    $$`,
    `DROP TRIGGER IF EXISTS trg_gt_no_update ON "${tx}".gold_transactions`,
    `CREATE TRIGGER trg_gt_no_update BEFORE UPDATE ON "${tx}".gold_transactions FOR EACH ROW EXECUTE FUNCTION "${tx}".prevent_mutation()`,
    `DROP TRIGGER IF EXISTS trg_gt_no_delete ON "${tx}".gold_transactions`,
    `CREATE TRIGGER trg_gt_no_delete BEFORE DELETE ON "${tx}".gold_transactions FOR EACH ROW EXECUTE FUNCTION "${tx}".prevent_mutation()`,
    `DROP TRIGGER IF EXISTS trg_at_no_update ON "${tx}".audit_trail`,
    `CREATE TRIGGER trg_at_no_update BEFORE UPDATE ON "${tx}".audit_trail FOR EACH ROW EXECUTE FUNCTION "${tx}".prevent_mutation()`,
    `DROP TRIGGER IF EXISTS trg_at_no_delete ON "${tx}".audit_trail`,
    `CREATE TRIGGER trg_at_no_delete BEFORE DELETE ON "${tx}".audit_trail FOR EACH ROW EXECUTE FUNCTION "${tx}".prevent_mutation()`,
  ];
}

export async function initAll() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const { setupRollups } = await import('./rollups.js');
    await withTransaction(async (client) => {
      // Advisory lock avoids concurrent DDL races when main/gateway/dashboard start together.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`rapig_init_${SCHEMA_PREFIX}`]);
      for (const stmt of buildSchemaDdl()) await client.query(stmt);
      await setupRollups(client, schemaOf('transactions'));
    });
  })().catch((err) => { initPromise = null; throw err; });
  return initPromise;
}

export async function closeAll() {
  initPromise = null;
  if (pool) {
    const p = pool;
    pool = null;
    await p.end().catch(() => {});
  }
}
