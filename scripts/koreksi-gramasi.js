// Koreksi sekali jalan: transaksi jual/beli dengan gramasi pengganti 0,001 g menjadi 0 (= berat tidak diketahui).
//   node scripts/koreksi-gramasi.js                 hanya menghitung, tidak mengubah apa pun
//   node scripts/koreksi-gramasi.js --jalankan      membuat cadangan, lalu mengoreksi
// Butuh DATABASE_URL (atau variabel PG*). Jalankan SEBELUM mengimpor ulang berkas yang gramasinya sudah
// dikosongkan; kalau tidak, transaksi yang sama masuk dua kali.
import { closeDb, get, initDb } from '../clusters/dbManager.js';
import { fixFallbackGram } from '../clusters/fixGram.js';

const args = process.argv.slice(2);
try {
  if (args.some((a) => a !== '--jalankan')) throw new Error('argumen tidak dikenal; pakai --jalankan atau tanpa argumen');
  const dryRun = !args.length;
  await initDb();
  console.log('Database:', (await get('SELECT current_database() AS db')).db);
  const r = await fixFallbackGram({ dryRun, actor: { id: 'system:koreksi-gramasi', type: 'system' } });
  console.log(`${dryRun ? 'Akan dikoreksi' : 'Dikoreksi'}: ${r.dikoreksi} transaksi`);
  if (r.dilewati_nominal_kecil) console.log(`Dilewati: ${r.dilewati_nominal_kecil} transaksi 0,001 g dengan nominal di bawah Rp 100.000 (mungkin asli, periksa manual)`);
  if (r.sudah_ada_versi_tanpa_berat) console.log(`Perhatian: ${r.sudah_ada_versi_tanpa_berat} di antaranya sudah punya kembaran tanpa berat (terimpor dua kali); kembarannya tidak dihapus`);
  if (r.cadangan) console.log('Cadangan:', r.cadangan);
  if (dryRun) console.log('Belum ada yang diubah. Tambahkan --jalankan untuk mengoreksi.');
} catch (err) {
  console.error('Gagal:', err.message);
  process.exitCode = 1;
} finally { await closeDb(); }
