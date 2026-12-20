// One-off correction: trades whose weight was unknown at the source were exported with a made-up weight of
// 0.001 g. Sets those to 0 (= unknown). Run by scripts/koreksi-gramasi.js.
//
// The ledger is append-only, so its trigger is disabled and enabled again inside ONE transaction, like in
// clear.js. The rollups have no UPDATE trigger and are corrected here. The original rows stay in a backup.
import { get, run, transaction } from './dbManager.js';
import { writeBackup } from './backup.js';
import { appendAudit } from './handlers/transactionRepo.js';

const FALLBACK = 0.001;
// Rp 100,000 for 0.001 g = Rp 100 million per gram: no real trade. Cheaper rows could be real and are only reported.
const MIN_NOMINAL = 100_000;
const CANDIDATE = `t.jenis_aktivitas IN ('JUAL_EMAS', 'BELI_EMAS') AND t.gramasi = ${FALLBACK}`;
const WRONG = `${CANDIDATE} AND t.nominal >= ${MIN_NOMINAL}`;

const survey = () => get(`
  SELECT COUNT(*) FILTER (WHERE t.nominal >= ${MIN_NOMINAL}) AS dikoreksi,
         COUNT(*) FILTER (WHERE t.nominal < ${MIN_NOMINAL}) AS dilewati_nominal_kecil,
         COUNT(*) FILTER (WHERE t.nominal >= ${MIN_NOMINAL} AND EXISTS (
           SELECT 1 FROM gold_transactions o WHERE o.user_id = t.user_id AND o.jenis_aktivitas = t.jenis_aktivitas
             AND o.nominal = t.nominal AND o.waktu_transaksi = t.waktu_transaksi AND o.gramasi = 0)) AS sudah_ada_versi_tanpa_berat
  FROM gold_transactions t WHERE ${CANDIDATE}`);

/** dryRun only counts. Returns the counts and the name of the backup (null when nothing was changed). */
export async function fixFallbackGram({ dryRun = true, actor } = {}) {
  if (dryRun) return { ...await survey(), cadangan: null };
  return transaction(async () => {
    const found = await survey();
    if (!found.dikoreksi) return { ...found, cadangan: null };
    const cadangan = await writeBackup(['transaction_users', 'gold_transactions']); // both: a ledger needs its customers
    await run(`
      UPDATE rollup_ledger r SET gramasi = r.gramasi - d.gramasi
      FROM (SELECT COALESCE(u.cabang_toko, '') AS cabang, u.provinsi, t.jenis_aktivitas AS jenis, SUM(t.gramasi) AS gramasi
            FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id WHERE ${WRONG} GROUP BY 1, 2, 3) d
      WHERE (r.cabang, r.provinsi, r.jenis) = (d.cabang, d.provinsi, d.jenis)`);
    await run('ALTER TABLE gold_transactions DISABLE TRIGGER trg_gt_append_only');
    const changed = await run(`UPDATE gold_transactions t SET gramasi = 0 WHERE ${WRONG}`);
    await run('ALTER TABLE gold_transactions ENABLE TRIGGER trg_gt_append_only'); // append-only again
    if (changed !== found.dikoreksi) throw new Error(`jumlah baris berubah (${found.dikoreksi} -> ${changed}); koreksi dibatalkan`);
    await appendAudit([{
      action: 'GRAMASI_CORRECTION', entity: 'gold_transactions', entityId: null,
      payload: { dari: FALLBACK, menjadi: 0, jumlah: changed, cadangan },
    }], { actor });
    return { ...found, cadangan };
  }, { ledger: true });
}
