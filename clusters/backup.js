// Backups made before data is deleted (see clear.js): a copy of the rows in a schema of its own, in the same
// PostgreSQL database. pg_dump therefore includes them, and a deletion that is rolled back leaves no backup.
// Sensitive columns stay encrypted with the master key.
import { all, get, run, transaction } from './dbManager.js';
import { advanceSequences } from './firstRun.js';

const TABLES = ['karyawan', 'transaction_users', 'gold_transactions']; // customers before their ledger
const NAME = /^cadangan_\d{8}_\d{9}$/;

/** Copies these tables into a new schema and returns its name. Runs inside the caller's transaction. */
export async function writeBackup(tables) {
  const name = `cadangan_${new Date().toISOString().replace(/[-:.Z]/g, '').replace('T', '_')}`;
  await run(`CREATE SCHEMA ${name}`);
  for (const t of tables) await run(`CREATE TABLE ${name}.${t} AS SELECT * FROM ${t}`);
  return name;
}

export const listBackups = async () => (await all('SELECT nspname AS name FROM pg_namespace ORDER BY nspname'))
  .map((r) => r.name).filter((n) => NAME.test(n));

const columnsOf = async (schema, table) => (await all(
  'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = ?', [schema, table],
)).map((c) => c.name);

/** Puts a backup back. Refuses when that kind of data is already present, so nothing is mixed or overwritten. */
export async function restoreBackup(name, onRestored) {
  if (!(await listBackups()).includes(name)) throw new Error(`cadangan ${name} tidak ditemukan`);
  return transaction(async () => {
    const report = {};
    const { schema } = await get('SELECT current_schema() AS schema');
    await run('LOCK TABLE karyawan IN SHARE ROW EXCLUSIVE MODE');
    for (const t of TABLES) {
      const saved = await columnsOf(name, t);
      if (!saved.length) continue; // not part of this backup
      if (await get(`SELECT 1 AS ada FROM ${t} LIMIT 1`)) throw new Error(`database sudah berisi data ${t}; pemulihan dibatalkan`);
      const columns = (await columnsOf(schema, t)).filter((c) => saved.includes(c)).join(', ');
      report[t] = await run(`INSERT INTO ${t} (${columns}) SELECT ${columns} FROM ${name}.${t} ORDER BY id`);
    }
    await advanceSequences();
    await onRestored(report);
    return report;
  }, { ledger: true });
}
