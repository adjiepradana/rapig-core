// node:sqlite connections + schema for control.db and the three cluster databases.
// Every file runs in WAL mode so heavy gold-transaction writes never block reads of
// employee data (they live in physically separate files anyway).
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { DATA_DIR } from '../shared/secrets.js';
import { setupRollups } from './rollups.js';

const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

const SCHEMAS = {
  control: `
    CREATE TABLE IF NOT EXISTS api_keys (
      id              INTEGER PRIMARY KEY,
      key_id          TEXT NOT NULL UNIQUE,
      key_hash        TEXT NOT NULL,              -- sha256(full key), hex
      hmac_secret_enc TEXT NOT NULL,              -- AES-256-GCM
      label           TEXT NOT NULL,
      cabang_toko     TEXT,                       -- branch binding (NULL = not branch-bound)
      scopes          TEXT NOT NULL,              -- JSON array of cluster names
      status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      created_at      TEXT NOT NULL DEFAULT ${NOW},
      last_used_at    TEXT,
      revoked_at      TEXT
    );
    CREATE TABLE IF NOT EXISTS admin_users (
      id            INTEGER PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,                -- scrypt$N$r$p$salt$hash
      role          TEXT NOT NULL CHECK (role IN ('admin','backoffice')),
      scopes        TEXT NOT NULL,
      disabled      INTEGER NOT NULL DEFAULT 0,
      session_version INTEGER NOT NULL DEFAULT 0, -- bumped to end every session of the account
      created_at    TEXT NOT NULL DEFAULT ${NOW},
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS revoked_sessions (
      jti        TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS audit_logs (
      id         INTEGER PRIMARY KEY,
      ts         TEXT NOT NULL DEFAULT ${NOW},
      category   TEXT NOT NULL CHECK (category IN ('gateway','admin','auth')),
      request_id TEXT,
      actor      TEXT,
      actor_type TEXT,
      ip         TEXT,
      cluster    TEXT,
      method     TEXT,
      path       TEXT,
      status     INTEGER,
      latency_ms REAL,
      bytes_in   INTEGER,
      bytes_out  INTEGER,
      detail     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts);
    CREATE INDEX IF NOT EXISTS idx_audit_cluster ON audit_logs(cluster, ts);
    CREATE TABLE IF NOT EXISTS used_nonces (
      nonce_key  TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_nonce_exp ON used_nonces(expires_at);
  `,
  frontoffice: `
    CREATE TABLE IF NOT EXISTS frontoffice_employees (
      id               INTEGER PRIMARY KEY,
      nip              TEXT NOT NULL UNIQUE,
      nama_lengkap     TEXT NOT NULL,
      jenis_pekerjaan  TEXT NOT NULL,             -- free text: follows the imported data
      cabang_toko      TEXT NOT NULL,
      perusahaan       TEXT,
      sub_divisi       TEXT,
      kategori_jabatan TEXT,
      provinsi         TEXT NOT NULL,
      kota             TEXT NOT NULL,
      kecamatan        TEXT NOT NULL,
      status_aktif     INTEGER NOT NULL DEFAULT 1 CHECK (status_aktif IN (0,1)),
      created_at       TEXT NOT NULL DEFAULT ${NOW},
      updated_at       TEXT NOT NULL DEFAULT ${NOW}
    );
    CREATE INDEX IF NOT EXISTS idx_fo_cabang ON frontoffice_employees(cabang_toko);
    CREATE INDEX IF NOT EXISTS idx_fo_wilayah ON frontoffice_employees(provinsi, kota, kecamatan);
    CREATE INDEX IF NOT EXISTS idx_fo_jenis ON frontoffice_employees(jenis_pekerjaan);
  `,
  backoffice: `
    CREATE TABLE IF NOT EXISTS backoffice_employees (
      id                  INTEGER PRIMARY KEY,
      nip                 TEXT NOT NULL UNIQUE,
      nama_lengkap        TEXT NOT NULL,
      divisi              TEXT NOT NULL,         -- free text: follows the imported data
      asal_kota_kabupaten TEXT NOT NULL,
      perusahaan          TEXT,
      jabatan             TEXT,
      data_sensitif_enc   TEXT,                  -- AES-256-GCM(JSON)
      created_at          TEXT NOT NULL DEFAULT ${NOW},
      updated_at          TEXT NOT NULL DEFAULT ${NOW}
    );
    CREATE INDEX IF NOT EXISTS idx_bo_divisi ON backoffice_employees(divisi);
    CREATE INDEX IF NOT EXISTS idx_bo_asal ON backoffice_employees(asal_kota_kabupaten);
  `,
  transactions: `
    CREATE TABLE IF NOT EXISTS transaction_users (
      id              INTEGER PRIMARY KEY,
      nama_user       TEXT NOT NULL,
      no_telepon      TEXT NOT NULL,             -- AES-256-GCM ciphertext
      no_telepon_idx  TEXT NOT NULL UNIQUE,      -- HMAC blind index for lookup/uniqueness
      no_telepon_mask TEXT NOT NULL,             -- e.g. 0812****7890 for display
      status_jual     INTEGER NOT NULL DEFAULT 0 CHECK (status_jual IN (0,1)),
      status_beli     INTEGER NOT NULL DEFAULT 0 CHECK (status_beli IN (0,1)),
      transaksi_lama  INTEGER NOT NULL DEFAULT 0 CHECK (transaksi_lama IN (0,1)), -- migrated "pernah transaksi" without detail
      provinsi        TEXT NOT NULL,
      kota_kabupaten  TEXT NOT NULL,
      kecamatan       TEXT NOT NULL,
      created_at      TEXT NOT NULL DEFAULT ${NOW},
      updated_at      TEXT NOT NULL DEFAULT ${NOW}
    );
    CREATE INDEX IF NOT EXISTS idx_tu_wilayah ON transaction_users(provinsi, kota_kabupaten, kecamatan);
    CREATE TABLE IF NOT EXISTS gold_transactions (
      id              INTEGER PRIMARY KEY,
      user_id         INTEGER NOT NULL REFERENCES transaction_users(id),
      jenis_aktivitas TEXT NOT NULL CHECK (jenis_aktivitas IN ('JUAL_EMAS','BELI_EMAS','HANYA_DAFTAR')),
      gramasi         REAL NOT NULL DEFAULT 0 CHECK (gramasi >= 0),
      nominal         INTEGER NOT NULL DEFAULT 0 CHECK (nominal >= 0),
      waktu_transaksi TEXT NOT NULL DEFAULT ${NOW},
      request_id      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gt_user ON gold_transactions(user_id, waktu_transaksi);
    CREATE INDEX IF NOT EXISTS idx_gt_jenis ON gold_transactions(jenis_aktivitas, waktu_transaksi);
    CREATE TABLE IF NOT EXISTS audit_trail (
      id           INTEGER PRIMARY KEY,
      ts           TEXT NOT NULL DEFAULT ${NOW},
      request_id   TEXT,
      actor        TEXT NOT NULL,
      actor_type   TEXT NOT NULL,
      action       TEXT NOT NULL,
      entity       TEXT NOT NULL,
      entity_id    INTEGER,
      payload_hash TEXT NOT NULL,
      prev_hash    TEXT NOT NULL,
      hash         TEXT NOT NULL UNIQUE          -- sha256 chain => tamper evident
    );
    -- Ledger & audit trail are append-only.
    CREATE TRIGGER IF NOT EXISTS trg_gt_no_update BEFORE UPDATE ON gold_transactions
      BEGIN SELECT RAISE(ABORT, 'gold_transactions is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_gt_no_delete BEFORE DELETE ON gold_transactions
      BEGIN SELECT RAISE(ABORT, 'gold_transactions is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_at_no_update BEFORE UPDATE ON audit_trail
      BEGIN SELECT RAISE(ABORT, 'audit_trail is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_at_no_delete BEFORE DELETE ON audit_trail
      BEGIN SELECT RAISE(ABORT, 'audit_trail is append-only'); END;
  `,
};

export const DB_NAMES = Object.keys(SCHEMAS);
const handles = new Map();

/** Opens (or returns the cached) connection for one database and applies its schema. */
export function getDb(name) {
  if (!SCHEMAS[name]) throw new Error(`unknown database ${name}`);
  let db = handles.get(name);
  if (db) return db;
  mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(join(DATA_DIR, `${name}.db`));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -8192;      -- 8 MB (default 2 MB); kept small, the pod has 512 MB for all processes
    PRAGMA mmap_size = 268435456;
  `);
  if (name === 'frontoffice') dropFixedValues(db, 'frontoffice_employees', 'jenis_pekerjaan');
  if (name === 'backoffice') dropFixedValues(db, 'backoffice_employees', 'divisi');
  db.exec(SCHEMAS[name]);
  // Columns added after the first release.
  if (name === 'control') addColumn(db, 'admin_users', 'session_version INTEGER NOT NULL DEFAULT 0');
  if (name === 'frontoffice') {
    addColumn(db, 'frontoffice_employees', 'perusahaan TEXT');
    addColumn(db, 'frontoffice_employees', 'sub_divisi TEXT');
    addColumn(db, 'frontoffice_employees', 'kategori_jabatan TEXT');
  }
  if (name === 'backoffice') {
    addColumn(db, 'backoffice_employees', 'perusahaan TEXT');
    addColumn(db, 'backoffice_employees', 'jabatan TEXT');
  }
  if (name === 'transactions') {
    addColumn(db, 'transaction_users', 'transaksi_lama INTEGER NOT NULL DEFAULT 0 CHECK (transaksi_lama IN (0,1))');
    addColumn(db, 'transaction_users', 'cabang_toko TEXT'); // NULL = registered centrally; branch keys cannot see it
    addColumn(db, 'transaction_users', 'data_tambahan_enc TEXT'); // free-form customer columns, AES-256-GCM(JSON)
    db.exec('CREATE INDEX IF NOT EXISTS idx_tu_cabang ON transaction_users(cabang_toko)');
    setupRollups(db);
  }
  cacheStatements(db);
  // Databases hold PII / credentials: owner-only file permissions (incl. WAL & shared-memory files).
  for (const suffix of ['', '-wal', '-shm']) {
    const f = join(DATA_DIR, `${name}.db${suffix}`);
    try { if (existsSync(f)) chmodSync(f, 0o600); } catch { /* not fatal (e.g. Windows) */ }
  }
  handles.set(name, db);
  return db;
}

/**
 * The first release limited jabatan / divisi to a fixed list (CHECK ... IN (...)). SQLite cannot drop a
 * CHECK, so an old table is renamed away, recreated from the current schema, and its rows copied back.
 */
function dropFixedValues(db, table, column) {
  const old = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql;
  if (!old || !new RegExp(`CHECK\\s*\\(\\s*${column}\\s+IN`, 'i').test(old)) return;
  const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name).join(', ');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old`);
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(`${table}_old`)) {
      db.exec(`DROP INDEX ${name}`);
    }
    db.exec(SCHEMAS[table.startsWith('front') ? 'frontoffice' : 'backoffice']);
    db.exec(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_old; DROP TABLE ${table}_old;`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function addColumn(db, table, definition) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`); }
  catch (err) { if (!/duplicate column/i.test(err.message)) throw err; }
}

/** Compiling SQL costs more than running most of these queries, so each text is prepared once. */
function cacheStatements(db) {
  const cache = new Map();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = prepare(sql);
      if (cache.size >= 200) cache.delete(cache.keys().next().value); // filter combinations are unbounded
      cache.set(sql, stmt);
    }
    return stmt;
  };
}

export function initAll() {
  for (const name of DB_NAMES) getDb(name);
}

export function closeAll() {
  for (const [name, db] of handles) {
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); db.close(); } catch { /* ignore */ }
    handles.delete(name);
  }
}

/** Runs fn inside BEGIN IMMEDIATE ... COMMIT (rolls back on throw). */
export function withTransaction(db, fn) {
  // Nested inside an open transaction (bulk import) this becomes a savepoint.
  let nested = false;
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (err) {
    if (!/within a transaction/i.test(err.message)) throw err;
    nested = true;
    db.exec('SAVEPOINT nested');
  }
  try {
    const out = fn();
    db.exec(nested ? 'RELEASE nested' : 'COMMIT');
    return out;
  } catch (err) {
    try { db.exec(nested ? 'ROLLBACK TO nested; RELEASE nested' : 'ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}
