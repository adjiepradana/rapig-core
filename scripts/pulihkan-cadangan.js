// Mengembalikan data dari cadangan yang dibuat sebelum penghapusan (Dashboard -> Data -> Hapus data).
//   DATABASE_URL=... node scripts/pulihkan-cadangan.js data/cadangan/<waktu>/rapig.db
// Dibatalkan bila database sudah berisi data sejenis. Kunci enkripsinya harus sama dengan saat cadangan dibuat.
import { existsSync } from 'node:fs';
import { closeDb, initDb } from '../clusters/dbManager.js';
import { restoreBackup } from '../clusters/sqliteStore.js';
import { appendAudit } from '../clusters/handlers/transactionRepo.js';

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.error('Pemakaian: node scripts/pulihkan-cadangan.js <folder cadangan>/rapig.db');
  process.exit(2);
}
try {
  await initDb();
  const restored = await restoreBackup(file, (payload) => appendAudit(
    [{ action: 'DATA_RESTORE', entity: 'cadangan', entityId: null, payload }], { actor: { id: 'system:restore', type: 'system' } }));
  console.log('Dipulihkan:', restored);
} catch (err) {
  console.error('Gagal:', err.message);
  process.exitCode = 1;
} finally { await closeDb(); }
