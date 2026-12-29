// Rows for download, using column names the importer understands, so an export can be re-imported.
// Without `sensitive`, phone numbers are masked and private employee data is left out
// (such a file is for reporting; it cannot restore the database).
import { all, get } from '../dbManager.js';
import { decrypt, decryptJson, PURPOSE } from '../cryptoVault.js';
import { csvLine } from '../../shared/csv.js';
import { HttpError } from '../handlers/common.js';
import { isPrivateColumn } from './classify.js';

const yesNo = (v) => (v ? 'ya' : 'tidak');
const DEFAULT_BATCH_SIZE = 1000;

/** Free customer columns, flattened back into ordinary columns. */
const extra = (r, sensitive) => (r.data_tambahan_enc
  ? Object.fromEntries(Object.entries(decryptJson(r.data_tambahan_enc, PURPOSE.CUSTOMER_EXTRA)).filter(([k]) => sensitive || !isPrivateColumn(k)))
  : {});

const mapKaryawan = (r, sensitive) => ({
  klaster: 'karyawan', nip: r.nip, nama: r.nama_lengkap, divisi: r.divisi ?? '', jabatan: r.jabatan ?? '',
  kategori_jabatan: r.kategori_jabatan ?? '', cabang: r.cabang_toko ?? '', perusahaan: r.perusahaan ?? '',
  provinsi: r.provinsi ?? '', kota: r.kota ?? '', kecamatan: r.kecamatan ?? '', status: r.status_aktif ? 'aktif' : 'nonaktif',
  ...(sensitive && r.data_sensitif_enc ? decryptJson(r.data_sensitif_enc, PURPOSE.EMPLOYEE_PII) : {}),
});

const mapNasabah = (r, sensitive) => ({
  klaster: 'transaksi', nama: r.nama_user, cabang: r.cabang_toko ?? '',
  no_telepon: sensitive ? decrypt(r.no_telepon, PURPOSE.CUSTOMER_PHONE) : r.no_telepon_mask,
  provinsi: r.provinsi, kota: r.kota_kabupaten, kecamatan: r.kecamatan,
  pernah_jual: yesNo(r.status_jual), pernah_beli: yesNo(r.status_beli), status_transaksi: yesNo(r.transaksi_lama),
  tanggal_daftar: r.created_at,
  ...extra(r, sensitive),
});

const mapTransaksi = (r, sensitive) => ({
  klaster: 'transaksi', nama: r.nama_user, cabang: r.cabang_toko ?? '',
  no_telepon: sensitive ? decrypt(r.no_telepon, PURPOSE.CUSTOMER_PHONE) : r.no_telepon_mask,
  provinsi: r.provinsi, kota: r.kota_kabupaten, kecamatan: r.kecamatan,
  jenis_transaksi: r.jenis_aktivitas, gramasi: r.gramasi, nominal: r.nominal, tanggal: r.waktu_transaksi,
});

const DATASETS = {
  karyawan: async (sensitive) => (await all('SELECT * FROM karyawan ORDER BY id')).map((r) => mapKaryawan(r, sensitive)),
  nasabah: async (sensitive) => (await all('SELECT * FROM transaction_users ORDER BY id')).map((r) => mapNasabah(r, sensitive)),
  transaksi: async (sensitive) => (await all(`
      SELECT u.nama_user, u.cabang_toko, u.no_telepon, u.no_telepon_mask, u.provinsi, u.kota_kabupaten, u.kecamatan,
             t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi
      FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id
      WHERE t.jenis_aktivitas <> 'HANYA_DAFTAR' ORDER BY t.id`)).map((r) => mapTransaksi(r, sensitive)),
};

const CORE_COLUMNS = {
  karyawan: ['klaster', 'nip', 'nama', 'divisi', 'jabatan', 'kategori_jabatan', 'cabang', 'perusahaan', 'provinsi', 'kota', 'kecamatan', 'status'],
  nasabah: ['klaster', 'nama', 'cabang', 'no_telepon', 'provinsi', 'kota', 'kecamatan', 'pernah_jual', 'pernah_beli', 'status_transaksi', 'tanggal_daftar'],
  transaksi: ['klaster', 'nama', 'cabang', 'no_telepon', 'provinsi', 'kota', 'kecamatan', 'jenis_transaksi', 'gramasi', 'nominal', 'tanggal'],
};

const BATCH_QUERIES = {
  karyawan: (lastId, limit) => all('SELECT * FROM karyawan WHERE id > ? ORDER BY id LIMIT ?', [lastId, limit]),
  nasabah: (lastId, limit) => all('SELECT * FROM transaction_users WHERE id > ? ORDER BY id LIMIT ?', [lastId, limit]),
  transaksi: (lastId, limit) => all(`
    SELECT t.id, u.nama_user, u.cabang_toko, u.no_telepon, u.no_telepon_mask, u.provinsi, u.kota_kabupaten, u.kecamatan,
           t.jenis_aktivitas, t.gramasi, t.nominal, t.waktu_transaksi
    FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id
    WHERE t.id > ? AND t.jenis_aktivitas <> 'HANYA_DAFTAR'
    ORDER BY t.id LIMIT ?`, [lastId, limit]),
};

const MAPPERS = { karyawan: mapKaryawan, nasabah: mapNasabah, transaksi: mapTransaksi };

/** Validates export dataset names before starting a streaming HTTP response. */
export function resolveExportDatasets(dataset) {
  const names = dataset === 'semua' ? Object.keys(DATASETS) : [dataset];
  if (!names.every((n) => Object.hasOwn(DATASETS, n))) {
    throw new HttpError(400, 'INVALID_DATASET', `dataset must be one of ${Object.keys(DATASETS).join(', ')}, semua`);
  }
  return names;
}

/** Collects extra JSON keys in constant memory when a table has encrypted dynamic columns. */
async function collectColumns(name, sensitive, batchSize, isAborted) {
  const cols = [...CORE_COLUMNS[name]];
  const seen = new Set(cols);
  const addKeys = (obj) => {
    for (const k of Object.keys(obj)) {
      if (!seen.has(k)) { seen.add(k); cols.push(k); }
    }
  };
  if (name === 'karyawan' && sensitive) {
    const has = await get('SELECT 1 AS ok FROM karyawan WHERE data_sensitif_enc IS NOT NULL LIMIT 1');
    if (!has) return cols;
    let lastId = 0;
    while (!isAborted()) {
      const rows = await all('SELECT id, data_sensitif_enc FROM karyawan WHERE id > ? AND data_sensitif_enc IS NOT NULL ORDER BY id LIMIT ?', [lastId, batchSize]);
      if (!rows.length) break;
      for (const r of rows) addKeys(decryptJson(r.data_sensitif_enc, PURPOSE.EMPLOYEE_PII));
      lastId = rows.at(-1).id;
    }
  } else if (name === 'nasabah') {
    const has = await get('SELECT 1 AS ok FROM transaction_users WHERE data_tambahan_enc IS NOT NULL LIMIT 1');
    if (!has) return cols;
    let lastId = 0;
    while (!isAborted()) {
      const rows = await all('SELECT id, data_tambahan_enc FROM transaction_users WHERE id > ? AND data_tambahan_enc IS NOT NULL ORDER BY id LIMIT ?', [lastId, batchSize]);
      if (!rows.length) break;
      for (const r of rows) addKeys(extra(r, sensitive));
      lastId = rows.at(-1).id;
    }
  }
  return cols;
}

/** Streams a dataset as UTF-8 CSV (with BOM) using keyset batches — bounded RAM even at millions of rows. */
export async function streamExportCsv(dataset, writeChunk, { sensitive = false, batchSize = DEFAULT_BATCH_SIZE, isAborted = () => false } = {}) {
  const [name] = resolveExportDatasets(dataset);
  if (dataset === 'semua') throw new HttpError(422, 'INVALID_FORMAT', 'export semua data hanya dalam format JSON');
  const limit = Math.min(Math.max(Number(batchSize) || DEFAULT_BATCH_SIZE, 100), 5000);
  const columns = await collectColumns(name, sensitive, limit, isAborted);
  if (isAborted()) return { rowCount: 0, aborted: true };
  await writeChunk(`\uFEFF${csvLine(columns)}`);

  const mapRow = MAPPERS[name];
  const fetchBatch = BATCH_QUERIES[name];
  let lastId = 0;
  let rowCount = 0;
  while (!isAborted()) {
    const rows = await fetchBatch(lastId, limit);
    if (!rows.length) break;
    const chunk = rows.map((r) => {
      const mapped = mapRow(r, sensitive);
      return csvLine(columns.map((c) => mapped[c]));
    }).join('');
    await writeChunk(chunk);
    rowCount += rows.length;
    lastId = rows.at(-1).id;
  }
  return { rowCount, aborted: isAborted() };
}

/** Streams one or all datasets as JSON using keyset batches — avoids JSON.stringify OOM on large tables. */
export async function streamExportJson(dataset, writeChunk, { sensitive = false, batchSize = DEFAULT_BATCH_SIZE, isAborted = () => false } = {}) {
  const names = resolveExportDatasets(dataset);
  const limit = Math.min(Math.max(Number(batchSize) || DEFAULT_BATCH_SIZE, 100), 5000);
  const counts = {};
  await writeChunk('{');
  for (let i = 0; i < names.length; i++) {
    if (isAborted()) return { counts, aborted: true };
    const name = names[i];
    await writeChunk(`${i > 0 ? ',' : ''}${JSON.stringify(name)}:[`);
    const mapRow = MAPPERS[name];
    const fetchBatch = BATCH_QUERIES[name];
    let lastId = 0;
    let first = true;
    let n = 0;
    while (!isAborted()) {
      const rows = await fetchBatch(lastId, limit);
      if (!rows.length) break;
      let buf = '';
      for (const r of rows) {
        buf += `${first ? '' : ','}${JSON.stringify(mapRow(r, sensitive))}`;
        first = false;
      }
      await writeChunk(buf);
      n += rows.length;
      lastId = rows.at(-1).id;
    }
    counts[name] = n;
    await writeChunk(']');
  }
  await writeChunk('}');
  return { counts, aborted: isAborted() };
}

/** { name: rows[] } for one dataset, or all of them ("semua"; customers come before their transactions). */
export async function exportData(dataset, { sensitive = false } = {}) {
  const names = resolveExportDatasets(dataset);
  const out = {};
  for (const n of names) out[n] = await DATASETS[n](sensitive);
  return out;
}
