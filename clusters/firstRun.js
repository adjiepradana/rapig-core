// Fills a new, empty database from whatever an earlier version left behind.
import { get, run } from './dbManager.js';
import { hasOldDatabases, migrateOldDatabases, oldDatabasesHoldData } from './sqliteStore.js';
import { inspectOldSchemas, moveOldSchemas } from './oldSchemas.js';

export const isFirstRun = async () => (await get('SELECT COUNT(*) AS n FROM admin_users')).n === 0;

/** Explicit ids were inserted: new rows must be numbered after them. */
export async function advanceSequences() {
  for (const t of ['api_keys', 'admin_users', 'audit_logs', 'karyawan']) {
    await run(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${t}), false)`);
  }
}

/**
 * Sources: the four schemas of the first PostgreSQL release (newest), else the SQLite files before that.
 * When only the SQLite files hold employees or customers, the PostgreSQL release was started without moving
 * them: which accounts and API keys are the right ones is not ours to guess, so that needs RAPIG_PINDAH_DARI.
 */
export async function moveEarlierData(dataDir) {
  if (!await isFirstRun()) return;
  const schemas = await inspectOldSchemas();
  const sqlite = hasOldDatabases(dataDir);
  let from = process.env.RAPIG_PINDAH_DARI || null;
  if (from && !['postgres', 'sqlite'].includes(from)) throw new Error('RAPIG_PINDAH_DARI harus postgres atau sqlite');
  if ((from === 'postgres' && !schemas) || (from === 'sqlite' && !sqlite)) throw new Error(`RAPIG_PINDAH_DARI=${from}, tetapi data versi itu tidak ditemukan`);
  if (!from) {
    if (schemas && !schemas.hasData && sqlite && oldDatabasesHoldData(dataDir)) {
      throw new Error(`ada dua sumber data lama: skema PostgreSQL (hanya akun dan log) dan berkas SQLite di ${dataDir} (berisi karyawan/nasabah). `
        + 'Pilih dengan RAPIG_PINDAH_DARI=sqlite atau RAPIG_PINDAH_DARI=postgres');
    }
    from = schemas ? 'postgres' : sqlite ? 'sqlite' : null;
  }
  if (!from) return;
  console.log(`[main] database masih kosong; memindahkan data versi lama dari ${from === 'postgres' ? 'skema PostgreSQL' : `SQLite di ${dataDir}`} …`);
  const report = from === 'postgres' ? await moveOldSchemas(advanceSequences) : await migrateOldDatabases(dataDir, advanceSequences);
  console.log('[main] selesai, data lama tidak diubah:', report);
}
