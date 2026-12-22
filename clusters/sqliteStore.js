// Reads the four SQLite databases of earlier versions and moves them into PostgreSQL, once. Nothing is ever
// written to SQLite. Can be removed when no installation of those versions is left.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { all, bulkInsert, transaction } from './dbManager.js';
import { convertScopes, createStaging, dropStaging, mergeEmployees, STAGING } from './mergeEmployees.js';

const BATCH = 2000;
const emptyToNull = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === '' ? null : v]));

// Order matters: customers before their ledger.
const OLD_DATABASES = {
  control: [
    ...['api_keys', 'revoked_sessions', 'audit_logs', 'used_nonces'].map((t) => ({ from: t, to: t })),
    { from: 'admin_users', to: 'admin_users', map: (r) => ({ ...r, role: r.role === 'backoffice' ? 'karyawan' : r.role }) },
  ],
  frontoffice: [{
    from: 'frontoffice_employees', to: STAGING,
    map: ({ jenis_pekerjaan, sub_divisi, ...r }) => ({ ...emptyToNull({ ...r, divisi: sub_divisi }), klaster: 'frontoffice', jabatan: jenis_pekerjaan }),
  }],
  backoffice: [{
    from: 'backoffice_employees', to: STAGING,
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
export async function migrateOldDatabases(dir, advanceSequences) {
  return transaction(async () => {
    const report = {};
    await createStaging();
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
    Object.assign(report, await mergeEmployees(STAGING));
    await dropStaging();
    await convertScopes();
    await advanceSequences();
    return report;
  }, { ledger: true });
}
