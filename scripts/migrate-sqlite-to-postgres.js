// One-shot migration from the 4 SQLite databases (control, frontoffice, backoffice, transactions)
// into PostgreSQL schemas while preserving primary keys (id), encrypted blobs, and audit_trail hashes.
//
// Usage:
//   DATABASE_URL="postgres://rapig:secret@db-host:5432/rapig_core" node scripts/migrate-sqlite-to-postgres.js
//   Optional flags:
//     --source <dir>   Directory containing *.db files (default: RAPIG_DATA_DIR or ./data)
//     --truncate       Clear target PostgreSQL tables before importing
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { initAll, withTransaction, closeAll, schemaOf } from '../clusters/dbManager.js';
import { backfillRollups } from '../clusters/rollups.js';
import { verifyAuditChain } from '../clusters/handlers/transactionRepo.js';
import { DATA_DIR } from '../shared/secrets.js';

const args = process.argv.slice(2);
const flagVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const sourceDir = flagVal('--source') || DATA_DIR;
const truncateTarget = args.includes('--truncate');

const PLAN = [
  { db: 'control', table: 'api_keys', identity: true, cols: ['id', 'key_id', 'key_hash', 'hmac_secret_enc', 'label', 'cabang_toko', 'scopes', 'status', 'created_at', 'last_used_at', 'revoked_at'] },
  { db: 'control', table: 'admin_users', identity: true, cols: ['id', 'username', 'password_hash', 'role', 'scopes', 'disabled', 'session_version', 'created_at', 'last_login_at'] },
  { db: 'control', table: 'revoked_sessions', identity: false, cols: ['jti', 'expires_at'] },
  { db: 'control', table: 'audit_logs', identity: true, cols: ['id', 'ts', 'category', 'request_id', 'actor', 'actor_type', 'ip', 'cluster', 'method', 'path', 'status', 'latency_ms', 'bytes_in', 'bytes_out', 'detail'] },
  { db: 'control', table: 'used_nonces', identity: false, cols: ['nonce_key', 'expires_at'] },
  { db: 'frontoffice', table: 'frontoffice_employees', identity: true, cols: ['id', 'nip', 'nama_lengkap', 'jenis_pekerjaan', 'cabang_toko', 'perusahaan', 'sub_divisi', 'kategori_jabatan', 'provinsi', 'kota', 'kecamatan', 'status_aktif', 'created_at', 'updated_at'] },
  { db: 'backoffice', table: 'backoffice_employees', identity: true, cols: ['id', 'nip', 'nama_lengkap', 'divisi', 'asal_kota_kabupaten', 'perusahaan', 'jabatan', 'data_sensitif_enc', 'created_at', 'updated_at'] },
  { db: 'transactions', table: 'transaction_users', identity: true, cols: ['id', 'nama_user', 'no_telepon', 'no_telepon_idx', 'no_telepon_mask', 'status_jual', 'status_beli', 'transaksi_lama', 'provinsi', 'kota_kabupaten', 'kecamatan', 'cabang_toko', 'data_tambahan_enc', 'created_at', 'updated_at'] },
  { db: 'transactions', table: 'gold_transactions', identity: true, cols: ['id', 'user_id', 'jenis_aktivitas', 'gramasi', 'nominal', 'waktu_transaksi', 'request_id'] },
  { db: 'transactions', table: 'audit_trail', identity: true, cols: ['id', 'ts', 'request_id', 'actor', 'actor_type', 'action', 'entity', 'entity_id', 'payload_hash', 'prev_hash', 'hash'] },
];

function readSqliteTable(dbPath, table, expectedCols) {
  const sdb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const existing = new Set(sdb.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    const selectExpr = expectedCols.map((c) => (existing.has(c) ? `"${c}"` : `NULL AS "${c}"`)).join(', ');
    return sdb.prepare(`SELECT ${selectExpr} FROM "${table}"`).all();
  } finally {
    sdb.close();
  }
}

async function insertBatch(client, schema, table, cols, identity, rows) {
  if (!rows.length) return;
  const colList = cols.map((c) => `"${c}"`).join(', ');
  const override = identity ? 'OVERRIDING SYSTEM VALUE' : '';
  const chunkSize = 500;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const values = [];
    const tuples = chunk.map((row, idx) => {
      const base = idx * cols.length;
      for (const c of cols) values.push(row[c] ?? null);
      return `(${cols.map((_, j) => `$${base + j + 1}`).join(', ')})`;
    }).join(', ');
    await client.query(`INSERT INTO "${schema}".${table} (${colList}) ${override} VALUES ${tuples}`, values);
  }
}

await initAll();
const sqliteCounts = {};

try {
  for (const name of ['control', 'frontoffice', 'backoffice', 'transactions']) {
    const p = join(sourceDir, `${name}.db`);
    if (!existsSync(p)) throw new Error(`SQLite database not found: ${p}`);
  }

  await withTransaction(async (client) => {
    if (truncateTarget) {
      for (const item of [...PLAN].reverse()) {
        const s = schemaOf(item.db);
        if (item.table === 'gold_transactions' || item.table === 'audit_trail') {
          await client.query(`ALTER TABLE "${s}".${item.table} DISABLE TRIGGER USER`);
        }
        await client.query(`TRUNCATE TABLE "${s}".${item.table} CASCADE`);
        if (item.table === 'gold_transactions' || item.table === 'audit_trail') {
          await client.query(`ALTER TABLE "${s}".${item.table} ENABLE TRIGGER USER`);
        }
      }
    } else {
      for (const item of PLAN) {
        const n = (await client.query(`SELECT COUNT(*) AS n FROM "${schemaOf(item.db)}".${item.table}`)).rows[0].n;
        if (n > 0) throw new Error(`Target "${schemaOf(item.db)}".${item.table} is not empty (${n} rows). Pass --truncate to replace.`);
      }
    }

    const txS = schemaOf('transactions');
    await client.query(`ALTER TABLE "${txS}".transaction_users DISABLE TRIGGER USER`);
    await client.query(`ALTER TABLE "${txS}".gold_transactions DISABLE TRIGGER USER`);
    await client.query(`ALTER TABLE "${txS}".audit_trail DISABLE TRIGGER USER`);

    for (const item of PLAN) {
      const rows = readSqliteTable(join(sourceDir, `${item.db}.db`), item.table, item.cols);
      sqliteCounts[`${item.db}.${item.table}`] = rows.length;
      await insertBatch(client, schemaOf(item.db), item.table, item.cols, item.identity, rows);
      if (item.identity) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM "${schemaOf(item.db)}".${item.table}), 1), (SELECT COUNT(*) > 0 FROM "${schemaOf(item.db)}".${item.table}))`,
          [`"${schemaOf(item.db)}".${item.table}`],
        );
      }
    }

    await client.query(`ALTER TABLE "${txS}".transaction_users ENABLE TRIGGER USER`);
    await client.query(`ALTER TABLE "${txS}".gold_transactions ENABLE TRIGGER USER`);
    await client.query(`ALTER TABLE "${txS}".audit_trail ENABLE TRIGGER USER`);
    await backfillRollups(client, txS);
  });

  const verification = {};
  await withTransaction(async (client) => {
    for (const item of PLAN) {
      const pgCount = (await client.query(`SELECT COUNT(*) AS n FROM "${schemaOf(item.db)}".${item.table}`)).rows[0].n;
      const key = `${item.db}.${item.table}`;
      verification[key] = { sqlite: sqliteCounts[key], postgres: pgCount };
      if (pgCount !== sqliteCounts[key]) throw new Error(`Row count mismatch on ${key}: sqlite=${sqliteCounts[key]}, postgres=${pgCount}`);
    }
  });

  const auditCheck = await verifyAuditChain();
  if (!auditCheck.valid) throw new Error(`Audit chain invalid at id=${auditCheck.brokenAtId}`);

  console.log(JSON.stringify({ ok: true, sourceDir, counts: verification, auditChain: auditCheck }, null, 2));
} finally {
  await closeAll();
}
