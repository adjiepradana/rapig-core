// Demo data (deterministic PRNG) so the dashboard has something to show on first run.
// Runs only when the cluster tables are empty. Opt in with SEED_DEMO=1.
import { withTransaction, schemaOf } from './dbManager.js';
import { encrypt, encryptJson, blindIndex, PURPOSE } from './cryptoVault.js';
import { appendAudit, maskPhone } from './handlers/transactionRepo.js';

function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const WILAYAH = [
  ['DKI Jakarta', 'Jakarta Selatan', ['Kebayoran Baru', 'Tebet']],
  ['DKI Jakarta', 'Jakarta Timur', ['Jatinegara']],
  ['Jawa Barat', 'Kota Bandung', ['Coblong', 'Sumur Bandung']],
  ['Jawa Barat', 'Kota Bekasi', ['Bekasi Barat']],
  ['Jawa Barat', 'Kota Bogor', ['Bogor Tengah']],
  ['Jawa Tengah', 'Kota Semarang', ['Semarang Tengah']],
  ['Jawa Tengah', 'Kota Surakarta', ['Laweyan']],
  ['DI Yogyakarta', 'Kota Yogyakarta', ['Gondokusuman']],
  ['Jawa Timur', 'Kota Surabaya', ['Gubeng', 'Tegalsari']],
  ['Jawa Timur', 'Kota Malang', ['Klojen']],
  ['Sumatera Utara', 'Kota Medan', ['Medan Baru']],
  ['Bali', 'Kota Denpasar', ['Denpasar Selatan']],
  ['Sulawesi Selatan', 'Kota Makassar', ['Panakkukang']],
];
const FIRST = ['Andi', 'Budi', 'Citra', 'Dewi', 'Eko', 'Fitri', 'Gilang', 'Hendra', 'Indah', 'Joko', 'Kartika', 'Lestari', 'Made', 'Nur', 'Oki', 'Putri', 'Rizky', 'Sari', 'Teguh', 'Wahyu', 'Yuni', 'Agus', 'Bayu', 'Dian', 'Fajar', 'Ratna'];
const LAST = ['Pratama', 'Saputra', 'Wijaya', 'Santoso', 'Hidayat', 'Lestari', 'Kusuma', 'Nugroho', 'Siregar', 'Hutapea', 'Wulandari', 'Permana', 'Setiawan', 'Rahmawati', 'Gunawan', 'Putra', 'Sitompul', 'Daeng', 'Ardiansyah'];
const DIVISI = ['HRD', 'FINANCE', 'AUDIT', 'IT', 'LEGAL'];
const ASAL = ['Kota Bandung', 'Kabupaten Bogor', 'Kota Depok', 'Kota Tangerang', 'Kabupaten Sleman', 'Kota Surabaya', 'Kabupaten Sidoarjo', 'Kota Medan', 'Kabupaten Garut', 'Kota Padang', 'Kota Palembang', 'Kabupaten Banyumas'];

export async function seedDemoData() {
  const rnd = prng(20261211);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const name = () => `${pick(FIRST)} ${pick(LAST)}`;
  const report = {};

  const foTbl = `"${schemaOf('frontoffice')}".frontoffice_employees`;
  const boTbl = `"${schemaOf('backoffice')}".backoffice_employees`;
  const tuTbl = `"${schemaOf('transactions')}".transaction_users`;
  const gtTbl = `"${schemaOf('transactions')}".gold_transactions`;

  await withTransaction(async (client) => {
    if ((await client.query(`SELECT COUNT(*) AS n FROM ${foTbl}`)).rows[0].n === 0) {
      let n = 0;
      for (const [prov, kota, kecs] of WILAYAH) for (const kec of kecs) {
        const cabang = `Raja Emas ${kec}`;
        for (const jenis of ['kepala_toko', 'kasir', 'kasir', 'penaksir', 'penaksir']) {
          n++;
          await client.query(
            `INSERT INTO ${foTbl} (nip, nama_lengkap, jenis_pekerjaan, cabang_toko, provinsi, kota, kecamatan, status_aktif)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [`FO${String(n).padStart(5, '0')}`, name(), jenis, cabang, prov, kota, kec, rnd() < 0.94 ? 1 : 0],
          );
        }
      }
      report.frontoffice = n;
    }

    if ((await client.query(`SELECT COUNT(*) AS n FROM ${boTbl}`)).rows[0].n === 0) {
      for (let i = 1; i <= 40; i++) {
        const pii = {
          nik: `32${String(Math.floor(rnd() * 1e14)).padStart(14, '0')}`,
          alamat: `Jl. ${pick(LAST)} No. ${1 + Math.floor(rnd() * 120)}`,
          no_rekening: String(Math.floor(rnd() * 1e10)).padStart(10, '0'),
        };
        await client.query(
          `INSERT INTO ${boTbl} (nip, nama_lengkap, divisi, asal_kota_kabupaten, data_sensitif_enc) VALUES ($1, $2, $3, $4, $5)`,
          [`BO${String(i).padStart(5, '0')}`, name(), DIVISI[i % DIVISI.length], pick(ASAL), encryptJson(pii, PURPOSE.BACKOFFICE_PII)],
        );
      }
      report.backoffice = 40;
    }

    if ((await client.query(`SELECT COUNT(*) AS n FROM ${tuTbl}`)).rows[0].n === 0) {
      const actor = { id: 'system:seed', type: 'system' };
      const now = Date.now();
      let records = 0;
      for (let i = 1; i <= 120; i++) {
        const [prov, kota, kecs] = pick(WILAYAH);
        const kec = pick(kecs);
        const phone = `08${String(1100000000 + i * 7919).slice(0, 10)}`;
        const regAt = now - Math.floor(rnd() * 30 * 86400_000);
        const ops = [];
        const k = Math.floor(rnd() * 5);
        for (let j = 0; j < k; j++) ops.push(rnd() < 0.55 ? 'BELI_EMAS' : 'JUAL_EMAS');
        const u = await client.query(
          `INSERT INTO ${tuTbl} (nama_user, no_telepon, no_telepon_idx, no_telepon_mask, status_jual, status_beli,
                                 provinsi, kota_kabupaten, kecamatan, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [name(), encrypt(phone, PURPOSE.CUSTOMER_PHONE), blindIndex(phone, PURPOSE.CUSTOMER_PHONE), maskPhone(phone),
            ops.includes('JUAL_EMAS') ? 1 : 0, ops.includes('BELI_EMAS') ? 1 : 0, prov, kota, kec, new Date(regAt).toISOString()],
        );
        const uid = u.rows[0].id;
        await client.query(
          `INSERT INTO ${gtTbl} (user_id, jenis_aktivitas, gramasi, nominal, waktu_transaksi, request_id)
           VALUES ($1, 'HANYA_DAFTAR', 0, 0, $2, 'seed')`,
          [uid, new Date(regAt).toISOString()],
        );
        await appendAudit(client, { requestId: 'seed', actor, action: 'HANYA_DAFTAR', entity: 'transaction_users', entityId: uid, payload: { uid } });
        records++;
        let t = regAt;
        for (const op of ops) {
          t += Math.floor(rnd() * (now - t) * 0.5);
          const gram = [0.5, 1, 2, 5, 10, 25][Math.floor(rnd() * 6)];
          const price = op === 'BELI_EMAS' ? 2_450_000 : 2_310_000;
          const nominal = Math.round(gram * price * (0.98 + rnd() * 0.04));
          const r = await client.query(
            `INSERT INTO ${gtTbl} (user_id, jenis_aktivitas, gramasi, nominal, waktu_transaksi, request_id)
             VALUES ($1, $2, $3, $4, $5, 'seed') RETURNING id`,
            [uid, op, gram, nominal, new Date(t).toISOString()],
          );
          await appendAudit(client, { requestId: 'seed', actor, action: op, entity: 'gold_transactions', entityId: r.rows[0].id, payload: { uid, gram, nominal } });
          records++;
        }
      }
      report.transactionUsers = 120;
      report.goldTransactions = records;
    }
  });
  return report;
}
