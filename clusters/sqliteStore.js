// SQLite files next to the PostgreSQL database: the four databases of earlier versions (moved over once),
// and the backups written before data is deleted. Sensitive columns stay encrypted with the master key.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { all, bulkInsert, get, run, transaction } from './dbManager.js';

const BATCH = 2000;
const emptyToNull = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === '' ? null : v]));

// Order matters: customers before their ledger.
const OLD_DATABASES = {
  control: ['api_keys', 'admin_users', 'revoked_sessions', 'audit_logs', 'used_nonces'].map((t) => ({ from: t, to: t })),
  frontoffice: [{
    from: 'frontoffice_employees', to: 'karyawan',
    map: ({ jenis_pekerjaan, sub_divisi, ...r }) => ({ ...emptyToNull({ ...r, divisi: sub_divisi }), klaster: 'frontoffice', jabatan: jenis_pekerjaan }),
  }],
  backoffice: [{
    from: 'backoffice_employees', to: 'karyawan',
    map: ({ asal_kota_kabupaten, ...r }) => ({ ...emptyToNull(r), klaster: 'backoffice', kota: asal_kota_kabupaten }),
  }],
  transactions: ['transaction_users', 'gold_transactions', 'audit_trail'].map((t) => ({ from: t, to: t })),
};

/** Copies one SQLite table into PostgreSQL. Columns the source lacks keep their default. Returns the row count. */
async function copyTable(sqlite, { from, to, map = (r) => r }) {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(from)) return 0;
  const types = Object.fromEntries((await all(
    'SELECT column_name AS name, udt_name AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?', [to],
  )).map((c) => [c.name, c.type]));
  let copied = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const columns = Object.fromEntries(Object.keys(types).filter((c) => c in batch[0]).map((c) => [c, types[c]]));
    copied += await bulkInsert(to, columns, batch);
    batch = [];
  };
  for (const row of sqlite.prepare(`SELECT * FROM ${from}`).iterate()) {
    batch.push(map(row));
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  return copied;
}

/** Explicit ids were inserted: new rows must be numbered after them. */
export async function advanceSequences() {
  for (const t of ['api_keys', 'admin_users', 'audit_logs']) {
    await run(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${t}), false)`);
  }
  for (const k of ['frontoffice', 'backoffice']) {
    await run(`SELECT setval('karyawan_${k}_id_seq', (SELECT COALESCE(MAX(id), 0) + 1 FROM karyawan WHERE klaster = '${k}'), false)`);
  }
}

export const hasOldDatabases = (dir) => existsSync(join(dir, 'control.db'));

/** Do the old files hold employees, customers or transactions (not just accounts and logs)? */
export function oldDatabasesHoldData(dir) {
  for (const name of ['frontoffice', 'backoffice', 'transactions']) {
    const file = join(dir, `${name}.db`);
    if (!existsSync(file)) continue;
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try { if (OLD_DATABASES[name].some(({ from }) => sqlite.prepare(`SELECT 1 FROM ${from} LIMIT 1`).get())) return true; }
    finally { sqlite.close(); }
  }
  return false;
}

/** Moves the old databases into an empty PostgreSQL database, all or nothing. The old files are only read. */
export async function migrateOldDatabases(dir) {
  return transaction(async () => {
    const report = {};
    for (const [name, tables] of Object.entries(OLD_DATABASES)) {
      const file = join(dir, `${name}.db`);
      if (!existsSync(file)) continue;
      const sqlite = new DatabaseSync(file, { readOnly: true });
      try {
        for (const table of tables) report[table.from] = await copyTable(sqlite, table);
        for (const { from } of tables) {
          const exists = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(from);
          const n = exists ? sqlite.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get().n : 0;
          if (n !== report[from]) throw new Error(`${from}: ${n} baris di SQLite, ${report[from]} tersalin`);
        }
      } finally { sqlite.close(); }
    }
    await advanceSequences();
    return report;
  }, { ledger: true });
}

/* ------------------------------------------------------------------ backups */

/** Writes the rows of { table: where } to a new SQLite file, with the same column names as in PostgreSQL. */
export async function writeBackup(file, tables) {
  const sqlite = new DatabaseSync(file);
  chmodSync(file, 0o600);
  try {
    sqlite.exec('PRAGMA journal_mode = DELETE');
    for (const [table, where] of Object.entries(tables)) {
      const columns = (await all(`SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`, [table])).map((c) => c.name);
      sqlite.exec(`CREATE TABLE ${table} (${columns.join(', ')})`);
      const insert = sqlite.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => '?').join(', ')})`);
      const order = table === 'karyawan' ? ['klaster', 'id'] : ['id'];
      let last = null;
      for (;;) {
        const after = last ? `AND (${order.join(', ')}) > (${order.map(() => '?').join(', ')})` : '';
        const rows = await all(`SELECT * FROM ${table} WHERE ${where} ${after} ORDER BY ${order.join(', ')} LIMIT ${BATCH}`,
          last ? order.map((c) => last[c]) : []);
        if (!rows.length) break;
        sqlite.exec('BEGIN');
        for (const r of rows) insert.run(...columns.map((c) => r[c]));
        sqlite.exec('COMMIT');
        last = rows.at(-1);
      }
    }
  } finally { sqlite.close(); }
}

/** Puts a backup back. Refuses when that kind of data is already present, so nothing is mixed or overwritten. */
export async function restoreBackup(file, onRestored) {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  try {
    return await transaction(async () => {
      const report = {};
      const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
      const known = ['karyawan', 'transaction_users', 'gold_transactions'].filter((t) => tables.includes(t));
      if (!known.length) throw new Error('berkas ini bukan cadangan rapig-core');
      for (const table of known) {
        const groups = table === 'karyawan' ? sqlite.prepare('SELECT DISTINCT klaster FROM karyawan').all().map((r) => r.klaster) : [null];
        for (const g of groups) {
          if (await get(`SELECT 1 AS ada FROM ${table} ${g ? 'WHERE klaster = ?' : ''} LIMIT 1`, g ? [g] : [])) {
            throw new Error(`database sudah berisi data ${g ?? table}; pemulihan dibatalkan`);
          }
        }
        report[table] = await copyTable(sqlite, { from: table, to: table });
      }
      await advanceSequences();
      await onRestored(report);
      return report;
    }, { ledger: true });
  } finally { sqlite.close(); }
}
