// Deleting data on purpose. Reachable only from the dashboard (never through the public gateway) and only
// after the dashboard has re-checked the admin's password.
//
//  - "nasabah" removes customers AND their ledger rows (a transaction without its customer is meaningless).
//    The ledger is append-only, so its trigger is disabled and enabled again inside ONE transaction:
//    if anything fails everything rolls back, the trigger included.
//  - audit_trail is never deleted. It holds hashes, not personal data, and a hash chain that can be
//    erased proves nothing. The deletion itself is appended to it.
//  - Optionally the rows are copied to a SQLite file first (private columns still encrypted with the master
//    key). scripts/pulihkan-cadangan.js puts them back.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { get, run, transaction } from './dbManager.js';
import { writeBackup } from './sqliteStore.js';
import { DATA_DIR } from '../shared/secrets.js';
import { HttpError } from './handlers/common.js';
import { appendAudit } from './handlers/transactionRepo.js';

export const CLEAR_DATASETS = ['frontoffice', 'backoffice', 'nasabah', 'semua'];

// tables: deleted in this order; backup: { table: rows to keep a copy of }
const PARTS = {
  frontoffice: { tables: ['frontoffice_employees'], backup: { karyawan: "klaster = 'frontoffice'" } },
  backoffice: { tables: ['backoffice_employees'], backup: { karyawan: "klaster = 'backoffice'" } },
  nasabah: { tables: ['gold_transactions', 'transaction_users'], backup: { transaction_users: 'TRUE', gold_transactions: 'TRUE' } },
};

const partsFor = (dataset) => {
  if (!CLEAR_DATASETS.includes(dataset)) throw new HttpError(400, 'INVALID_DATASET', `dataset must be one of ${CLEAR_DATASETS.join(', ')}`);
  return dataset === 'semua' ? Object.entries(PARTS) : [[dataset, PARTS[dataset]]];
};

async function countsFor(parts) {
  const out = {};
  for (const [, { tables }] of parts) for (const t of tables) out[t] = (await get(`SELECT COUNT(*) AS n FROM ${t}`)).n;
  return out;
}

async function backupRows(parts) {
  const dir = join(DATA_DIR, 'cadangan', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = {};
  for (const [, { backup }] of parts) for (const [t, where] of Object.entries(backup)) rows[t] = rows[t] ? `(${rows[t]} OR ${where})` : where;
  await writeBackup(join(dir, 'rapig.db'), rows);
  return dir;
}

/** dryRun only counts. Returns { deleted: {table: rows}, backup: dir|null }. */
export async function clearData(dataset, { dryRun = false, backup = true, actor, requestId } = {}) {
  const parts = partsFor(dataset);
  if (dryRun) return { dryRun: true, deleted: await countsFor(parts), backup: null };
  // One transaction with writers locked out: the backup holds exactly the rows that are deleted.
  return transaction(async () => {
    await run('LOCK TABLE karyawan IN SHARE ROW EXCLUSIVE MODE');
    const deleted = await countsFor(parts);
    const dir = backup ? await backupRows(parts) : null;
    for (const [name, { tables }] of parts) {
      if (name === 'nasabah') await run('ALTER TABLE gold_transactions DISABLE TRIGGER trg_gt_append_only');
      for (const t of tables) await run(`DELETE FROM ${t}`);
      if (name !== 'nasabah') continue;
      await run('ALTER TABLE gold_transactions ENABLE TRIGGER trg_gt_append_only'); // append-only again
      await run('DELETE FROM rollup_users');
      await run('DELETE FROM rollup_ledger');
      await appendAudit([{
        action: 'DATA_CLEAR', entity: 'transaction_users', entityId: null, payload: { deleted: Object.fromEntries(tables.map((t) => [t, deleted[t]])) },
      }], { requestId, actor });
    }
    return { dryRun: false, deleted, backup: dir };
  }, { ledger: true });
}
