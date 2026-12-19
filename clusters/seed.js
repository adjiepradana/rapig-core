// Demo data (deterministic PRNG) so the dashboard has something to show on first run.
// Runs only when the cluster tables are empty. Opt in with SEED_DEMO=1.
import { get, transaction } from './dbManager.js';
import { insertEmployees as insertFrontoffice } from './handlers/frontofficeRepo.js';
import { buildEmployee, insertEmployees as insertBackoffice } from './handlers/backofficeRepo.js';
import { appendAudit, buildUser, insertRecords, insertUsers, FLAG_OF } from './handlers/transactionRepo.js';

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
// Demo values only: the API accepts any jabatan / divisi.
const DIVISI = ['HRD', 'FINANCE', 'AUDIT', 'IT', 'LEGAL'];
const ASAL = ['Kota Bandung', 'Kabupaten Bogor', 'Kota Depok', 'Kota Tangerang', 'Kabupaten Sleman', 'Kota Surabaya', 'Kabupaten Sidoarjo', 'Kota Medan', 'Kabupaten Garut', 'Kota Padang', 'Kota Palembang', 'Kabupaten Banyumas'];

const isEmpty = async (table) => (await get(`SELECT COUNT(*) AS n FROM ${table}`)).n === 0;

export const seedDemoData = () => transaction(async () => {
  const rnd = prng(20261211);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const name = () => `${pick(FIRST)} ${pick(LAST)}`;
  const report = {};

  if (await isEmpty('frontoffice_employees')) {
    const rows = [];
    for (const [provinsi, kota, kecs] of WILAYAH) for (const kecamatan of kecs) {
      for (const jenis_pekerjaan of ['kepala_toko', 'kasir', 'kasir', 'penaksir', 'penaksir']) {
        rows.push({
          nip: `FO${String(rows.length + 1).padStart(5, '0')}`, nama_lengkap: name(), jenis_pekerjaan,
          cabang_toko: `Raja Emas ${kecamatan}`, provinsi, kota, kecamatan, status_aktif: rnd() < 0.94 ? 1 : 0,
        });
      }
    }
    report.frontoffice = await insertFrontoffice(rows);
  }

  if (await isEmpty('backoffice_employees')) {
    report.backoffice = await insertBackoffice(Array.from({ length: 40 }, (_, i) => buildEmployee({
      nip: `BO${String(i + 1).padStart(5, '0')}`, nama_lengkap: name(), divisi: DIVISI[i % DIVISI.length], asal_kota_kabupaten: pick(ASAL),
      data_sensitif: {
        nik: `32${String(Math.floor(rnd() * 1e14)).padStart(14, '0')}`,
        alamat: `Jl. ${pick(LAST)} No. ${1 + Math.floor(rnd() * 120)}`,
        no_rekening: String(Math.floor(rnd() * 1e10)).padStart(10, '0'),
      },
    })));
  }

  if (await isEmpty('transaction_users')) {
    const actor = { id: 'system:seed', type: 'system' };
    const now = Date.now();
    const users = [];
    const records = [];
    for (let i = 1; i <= 120; i++) {
      const [provinsi, kota_kabupaten, kecs] = pick(WILAYAH);
      let t = now - Math.floor(rnd() * 30 * 86400_000);
      const waktu = new Date(t).toISOString();
      const { row: user } = buildUser({
        nama_user: name(), no_telepon: `08${String(1100000000 + i * 7919).slice(0, 10)}`, provinsi, kota_kabupaten, kecamatan: pick(kecs),
      }, actor, waktu);
      users.push(user);
      records.push({ user, jenis_aktivitas: 'HANYA_DAFTAR', gramasi: 0, nominal: 0, waktu_transaksi: waktu, request_id: 'seed' });
      for (let k = Math.floor(rnd() * 5); k > 0; k--) { // 0 => hanya daftar
        const jenis_aktivitas = rnd() < 0.55 ? 'BELI_EMAS' : 'JUAL_EMAS';
        t += Math.floor(rnd() * (now - t) * 0.5);
        const gramasi = pick([0.5, 1, 2, 5, 10, 25]);
        const price = jenis_aktivitas === 'BELI_EMAS' ? 2_450_000 : 2_310_000;
        user[FLAG_OF[jenis_aktivitas]] = 1;
        records.push({
          user, jenis_aktivitas, gramasi, nominal: Math.round(gramasi * price * (0.98 + rnd() * 0.04)),
          waktu_transaksi: new Date(t).toISOString(), request_id: 'seed',
        });
      }
    }
    await insertUsers(users);
    for (const r of records) r.user_id = r.user.id;
    await insertRecords(records);
    await appendAudit(records.map((r) => ({
      action: r.jenis_aktivitas, entity: 'gold_transactions', entityId: r.id, payload: { uid: r.user_id, gram: r.gramasi, nominal: r.nominal },
    })), { requestId: 'seed', actor });
    report.transactionUsers = users.length;
    report.goldTransactions = records.length;
  }
  return report;
}, { ledger: true });
