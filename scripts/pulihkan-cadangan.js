// Mengembalikan data dari cadangan yang dibuat sebelum penghapusan (Dashboard -> Data -> Hapus data).
//   node scripts/pulihkan-cadangan.js                     menampilkan daftar cadangan
//   node scripts/pulihkan-cadangan.js cadangan_<waktu>    memulihkan
// Butuh DATABASE_URL (atau variabel PG*). Dibatalkan bila database sudah berisi data sejenis. Kunci enkripsinya
// harus sama dengan saat cadangan dibuat.
import { closeDb, initDb } from '../clusters/dbManager.js';
import { listBackups, restoreBackup } from '../clusters/backup.js';
import { appendAudit } from '../clusters/handlers/transactionRepo.js';

const name = process.argv[2];
try {
  await initDb();
  if (name) {
    const restored = await restoreBackup(name, (payload) => appendAudit(
      [{ action: 'DATA_RESTORE', entity: 'cadangan', entityId: null, payload }], { actor: { id: 'system:restore', type: 'system' } }));
    console.log('Dipulihkan:', restored);
  } else console.log((await listBackups()).join('\n') || 'Belum ada cadangan.');
} catch (err) {
  console.error('Gagal:', err.message);
  process.exitCode = 1;
} finally { await closeDb(); }
