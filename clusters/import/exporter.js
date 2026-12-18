// Rows for download, using column names the importer understands, so an export can be re-imported.
// Without `sensitive`, phone numbers are masked and backoffice private data is left out
// (such a file is for reporting; it cannot restore the database).
import { getDb, schemaOf } from '../dbManager.js';
import { decrypt, decryptJson, PURPOSE } from '../cryptoVault.js';
import { HttpError } from '../handlers/common.js';
import { isPrivateColumn } from './classify.js';

const yesNo = (v) => (v ? 'ya' : 'tidak');
const tbl = (schema, name) => `"${schemaOf(schema)}".${name}`;

/** Free customer columns, flattened back into ordinary columns. */
const extra = (r, sensitive) => (r.data_tambahan_enc
  ? Object.fromEntries(Object.entries(decryptJson(r.data_tambahan_enc, PURPOSE.CUSTOMER_EXTRA)).filter(([k]) => sensitive || !isPrivateColumn(k)))
  : {});

const DATASETS = {
  frontoffice: async () => (await getDb('frontoffice').all(`SELECT * FROM ${tbl('frontoffice', 'frontoffice_employees')} ORDER BY id`))
    .map((r) => ({
      klaster: 'frontoffice', nip: r.nip, nama: r.nama_lengkap, jabatan: r.jenis_pekerjaan, cabang: r.cabang_toko,
      perusahaan: r.perusahaan ?? '', sub_divisi: r.sub_divisi ?? '', kategori_jabatan: r.kategori_jabatan ?? '',
      provinsi: r.provinsi, kota: r.kota, kecamatan: r.kecamatan, status: r.status_aktif ? 'aktif' : 'nonaktif',
    })),
  backoffice: async (sensitive) => (await getDb('backoffice').all(`SELECT * FROM ${tbl('backoffice', 'backoffice_employees')} ORDER BY id`))
    .map((r) => ({
      klaster: 'backoffice', nip: r.nip, nama: r.nama_lengkap, divisi: r.divisi, asal_kota: r.asal_kota_kabupaten,
      perusahaan: r.perusahaan ?? '', jabatan: r.jabatan ?? '',
      ...(sensitive && r.data_sensitif_enc ? decryptJson(r.data_sensitif_enc, PURPOSE.BACKOFFICE_PII) : {}),
    })),
  nasabah: async (sensitive) => (await getDb('transactions').all(`SELECT * FROM ${tbl('transactions', 'transaction_users')} ORDER BY id`))
    .map((r) => ({
      klaster: 'transaksi', nama: r.nama_user, cabang: r.cabang_toko ?? '',
      no_telepon: sensitive ? decrypt(r.no_telepon, PURPOSE.CUSTOMER_PHONE) : r.no_telepon_mask,
      provinsi: r.provinsi, kota: r.kota_kabupaten, kecamatan: r.kecamatan,
      pernah_jual: yesNo(r.status_jual), pernah_beli: yesNo(r.status_beli), status_transaksi: yesNo(r.transaksi_lama),
      tanggal_daftar: r.created_at,
      ...extra(r, sensitive),
    })),
  transaksi: async (sensitive) => (await getDb('transactions').all(`
      SELECT u.nama_user, u.cabang_toko, u.no_telepon, u.no_telepon_mask, u.provinsi, u.kota_kabupaten, u.kecamatan,
             t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi
      FROM ${tbl('transactions', 'gold_transactions')} t
      JOIN ${tbl('transactions', 'transaction_users')} u ON u.id = t.user_id
      WHERE t.jenis_aktivitas <> 'HANYA_DAFTAR' ORDER BY t.id`))
    .map((r) => ({
      klaster: 'transaksi', nama: r.nama_user, cabang: r.cabang_toko ?? '',
      no_telepon: sensitive ? decrypt(r.no_telepon, PURPOSE.CUSTOMER_PHONE) : r.no_telepon_mask,
      provinsi: r.provinsi, kota: r.kota_kabupaten, kecamatan: r.kecamatan,
      jenis_transaksi: r.jenis_aktivitas, gramasi: r.gramasi, nominal: r.nominal, tanggal: r.waktu_transaksi,
    })),
};

/** { name: rows[] } for one dataset, or all of them ("semua"; customers come before their transactions). */
export async function exportData(dataset, { sensitive = false } = {}) {
  const names = dataset === 'semua' ? Object.keys(DATASETS) : [dataset];
  if (!names.every((n) => Object.hasOwn(DATASETS, n))) {
    throw new HttpError(400, 'INVALID_DATASET', `dataset must be one of ${Object.keys(DATASETS).join(', ')}, semua`);
  }
  const entries = await Promise.all(names.map(async (n) => [n, await DATASETS[n](sensitive)]));
  return Object.fromEntries(entries);
}
