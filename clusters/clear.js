// Deleting data on purpose. Reachable only from the dashboard (never through the public gateway) and only
// after the dashboard has re-checked the admin's password.
//
//  - "nasabah" removes customers AND their ledger rows. The append-only delete trigger on
//    gold_transactions is temporarily disabled and re-enabled inside ONE PostgreSQL transaction.
//  - audit_trail is never deleted; the deletion itself is appended to it.
//  - Optionally a JSON snapshot (raw ciphertext kept intact) is written to cadangan/ first.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb, withTransaction, schemaOf } from './dbManager.js';
import { DATA_DIR } from '../shared/secrets.js';
import { HttpError } from './handlers/common.js';
import { appendAudit } from './handlers/transactionRepo.js';

export const CLEAR_DATASETS = ['frontoffice', 'backoffice', 'nasabah', 'semua'];

const PARTS = {
  frontoffice: { schema: 'frontoffice', tables: ['frontoffice_employees'] },
  backoffice: { schema: 'backoffice', tables: ['backoffice_employees'] },
  nasabah: { schema: 'transactions', tables: ['gold_transactions', 'transaction_users'] },
};

const partsFor = (dataset) => {
  if (!CLEAR_DATASETS.includes(dataset)) throw new HttpError(400, 'INVALID_DATASET', `dataset must be one of ${CLEAR_DATASETS.join(', ')}`);
  return dataset === 'semua' ? Object.entries(PARTS) : [[dataset, PARTS[dataset]]];
};

const tbl = (schema, table) => `"${schemaOf(schema)}".${table}`;

async function countsFor(parts, client = null) {
  const out = {};
  const d = getDb('control', client);
  for (const [, { schema, tables }] of parts) {
    for (const t of tables) out[t] = (await d.one(`SELECT COUNT(*) AS n FROM ${tbl(schema, t)}`)).n;
  }
  return out;
}

async function backupSnapshots(parts) {
  const dir = join(DATA_DIR, 'cadangan', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const [, { schema, tables }] of parts) {
      const dump = {};
      for (const t of tables) {
        dump[t] = (await client.query(`SELECT * FROM ${tbl(schema, t)} ORDER BY id`)).rows;
      }
      writeFileSync(join(dir, `${schema}.json`), JSON.stringify(dump, null, 2), { mode: 0o600 });
    }
  });
  return dir;
}

async function wipe(parts, actor, requestId, before) {
  const txSchema = schemaOf('transactions');
  await withTransaction(async (client) => {
    for (const [name, { schema, tables }] of parts) {
      if (name === 'nasabah') {
        const trig = await client.query(
          `SELECT 1 FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = 'gold_transactions' AND t.tgname = 'trg_gt_no_delete'`,
          [txSchema],
        );
        if (!trig.rowCount) throw new Error('append-only trigger missing; refusing to continue');
        await client.query(`ALTER TABLE ${tbl('transactions', 'gold_transactions')} DISABLE TRIGGER trg_gt_no_delete`);
        for (const t of tables) await client.query(`DELETE FROM ${tbl(schema, t)}`);
        await client.query(`ALTER TABLE ${tbl('transactions', 'gold_transactions')} ENABLE TRIGGER trg_gt_no_delete`);
        await client.query(`DELETE FROM ${tbl('transactions', 'rollup_users')}`);
        await client.query(`DELETE FROM ${tbl('transactions', 'rollup_ledger')}`);
        await appendAudit(client, {
          requestId, actor, action: 'DATA_CLEAR', entity: 'transaction_users', entityId: null,
          payload: { deleted: Object.fromEntries(tables.map((t) => [t, before[t]])) },
        });
      } else {
        for (const t of tables) await client.query(`DELETE FROM ${tbl(schema, t)}`);
      }
    }
  });
}

/** dryRun only counts. Returns { deleted: {table: rows}, backup: dir|null }. */
export async function clearData(dataset, { dryRun = false, backup = true, actor, requestId } = {}) {
  const parts = partsFor(dataset);
  const before = await countsFor(parts);
  if (dryRun) return { dryRun: true, deleted: before, backup: null };
  const dir = backup ? await backupSnapshots(parts) : null;
  await wipe(parts, actor, requestId, before);
  return { dryRun: false, deleted: before, backup: dir };
}
