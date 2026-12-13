// Deleting data on purpose. Reachable only from the dashboard (never through the public gateway) and only
// after the dashboard has re-checked the admin's password.
//
//  - "nasabah" removes customers AND their ledger rows (a transaction without its customer is meaningless).
//    The ledger is append-only, so its delete trigger is dropped and recreated inside ONE transaction:
//    if anything fails everything rolls back, triggers included.
//  - audit_trail is never deleted. It holds hashes, not personal data, and a hash chain that can be
//    erased proves nothing. The deletion itself is appended to it.
//  - Optionally a copy of each database is written first (still encrypted with the master key).
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from './dbManager.js';
import { DATA_DIR } from '../shared/secrets.js';
import { HttpError } from './handlers/common.js';
import { appendAudit } from './handlers/transactionRepo.js';

export const CLEAR_DATASETS = ['frontoffice', 'backoffice', 'nasabah', 'semua'];

const PARTS = {
  frontoffice: { db: 'frontoffice', tables: ['frontoffice_employees'] },
  backoffice: { db: 'backoffice', tables: ['backoffice_employees'] },
  nasabah: { db: 'transactions', tables: ['gold_transactions', 'transaction_users'] },
};

const partsFor = (dataset) => {
  if (!CLEAR_DATASETS.includes(dataset)) throw new HttpError(400, 'INVALID_DATASET', `dataset must be one of ${CLEAR_DATASETS.join(', ')}`);
  return dataset === 'semua' ? Object.entries(PARTS) : [[dataset, PARTS[dataset]]];
};

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function countsFor(parts) {
  const out = {};
  for (const [, { db, tables }] of parts) for (const t of tables) out[t] = count(getDb(db), t);
  return out;
}

function backupDatabases(parts) {
  const dir = join(DATA_DIR, 'cadangan', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [, { db }] of parts) {
    const file = join(dir, `${db}.db`);
    getDb(db).exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    chmodSync(file, 0o600);
  }
  return dir;
}

function wipe(name, { db, tables }, actor, requestId, before) {
  const d = getDb(db);
  d.exec('BEGIN IMMEDIATE');
  try {
    if (name === 'nasabah') {
      const trigger = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_gt_no_delete'").get();
      if (!trigger) throw new Error('append-only trigger missing; refusing to continue');
      d.exec('DROP TRIGGER trg_gt_no_delete');
      for (const t of tables) d.exec(`DELETE FROM ${t}`);
      d.exec(trigger.sql); // append-only again
      d.exec('DELETE FROM rollup_users; DELETE FROM rollup_ledger;');
      appendAudit(d, { requestId, actor, action: 'DATA_CLEAR', entity: 'transaction_users', entityId: null, payload: { deleted: before } });
    } else {
      for (const t of tables) d.exec(`DELETE FROM ${t}`);
    }
    d.exec('COMMIT');
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  }
  try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); d.exec('VACUUM'); } catch { /* space is reclaimed later */ }
}

/** dryRun only counts. Returns { deleted: {table: rows}, backup: dir|null }. */
export function clearData(dataset, { dryRun = false, backup = true, actor, requestId } = {}) {
  const parts = partsFor(dataset);
  const before = countsFor(parts);
  if (dryRun) return { dryRun: true, deleted: before, backup: null };
  const dir = backup ? backupDatabases(parts) : null;
  for (const [name, part] of parts) {
    wipe(name, part, actor, requestId, Object.fromEntries(part.tables.map((t) => [t, before[t]])));
  }
  return { dryRun: false, deleted: before, backup: dir };
}
