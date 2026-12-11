// Maps a raw row (any column naming) to one cluster + the body that cluster expects.
import { JENIS_PEKERJAAN } from '../handlers/frontofficeRepo.js';
import { DIVISI } from '../handlers/backofficeRepo.js';

const COLUMNS = {
  klaster: ['klaster', 'cluster'],
  nip: ['nip', 'id_karyawan', 'kode_karyawan'],
  nama: ['nama', 'nama_lengkap', 'nama_user', 'nama_nasabah', 'nama_karyawan', 'name', 'pelanggan', 'nama_pelanggan', 'full_name'],
  jenis_pekerjaan: ['jenis_pekerjaan'],
  divisi: ['divisi', 'departemen', 'department'],
  jabatan: ['jabatan', 'posisi', 'pekerjaan', 'bagian'],
  cabang_toko: ['cabang_toko', 'cabang', 'toko', 'outlet', 'branch'],
  provinsi: ['provinsi', 'propinsi', 'province'],
  kota: ['kota', 'kabupaten', 'kota_kabupaten', 'kabupaten_kota', 'kota_kab', 'kab_kota', 'city'],
  asal: ['asal_kota_kabupaten', 'asal_kota', 'asal_daerah', 'asal'],
  kecamatan: ['kecamatan', 'kec', 'district'],
  status_aktif: ['status_aktif', 'aktif', 'status'],
  no_telepon: ['no_telepon', 'telepon', 'no_telp', 'no_hp', 'nomor_hp', 'no_handphone', 'no_wa', 'whatsapp', 'hp', 'phone', 'phone_number', 'mobile'],
  jenis_aktivitas: ['jenis_aktivitas', 'aktivitas', 'jenis_transaksi', 'tipe_transaksi'],
  gramasi: ['gramasi', 'gram', 'berat', 'berat_gram'],
  nominal: ['nominal', 'total', 'total_harga', 'harga_total'],
  waktu: ['waktu_transaksi', 'tanggal_transaksi', 'tanggal', 'waktu'],
  status_jual: ['status_jual', 'pernah_jual'],
  status_beli: ['status_beli', 'pernah_beli'],
  transaksi: ['transaksi', 'status_transaksi', 'pernah_transaksi', 'sudah_transaksi', 'data_transaksi'],
  tanggal_daftar: ['tanggal_daftar', 'tanggal_registrasi'],
  nik: ['nik'],
  alamat: ['alamat', 'address'],
  no_rekening: ['no_rekening', 'rekening', 'nomor_rekening'],
  npwp: ['npwp'],
  gaji: ['gaji'],
};
const LOOKUP = new Map(Object.entries(COLUMNS).flatMap(([field, names]) => names.map((n) => [n, field])));
const SENSITIVE = ['nik', 'alamat', 'no_rekening', 'npwp', 'gaji', 'no_telepon'];

export const key = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export const fieldForColumn = (column) => LOOKUP.get(key(column)) ?? null;

// Fields a customer row already has a place for. Every other column is kept as a free "data_tambahan" column.
const CUSTOMER_FIELDS = new Set(['klaster', 'nama', 'cabang_toko', 'provinsi', 'kota', 'kecamatan', 'no_telepon',
  'jenis_aktivitas', 'gramasi', 'nominal', 'waktu', 'status_jual', 'status_beli', 'transaksi', 'tanggal_daftar']);
const PRIVATE_NAME = /(^|_)(nik|ktp|sim|paspor|npwp|gaji|penghasilan|email|lahir|ibu|password|pin|hp|wa|telp|telepon|phone)(_|\d|$)|rekening|alamat/;

/** Normalized name of a free customer column, or null when the column is one of the fixed fields. */
export function extraColumnName(column) {
  const name = key(column);
  return !name || name === 'data_tambahan' || CUSTOMER_FIELDS.has(LOOKUP.get(name)) ? null : name;
}

/** Private columns are only shown to admin (include_sensitive=1) and in sensitive exports. */
export const isPrivateColumn = (name) => SENSITIVE.includes(LOOKUP.get(name)) || PRIVATE_NAME.test(name);

function extraColumns(record) {
  const nested = record.data_tambahan;
  const source = nested && typeof nested === 'object' && !Array.isArray(nested) ? { ...record, ...nested } : record;
  const out = new Map();
  for (const [column, raw] of Object.entries(source)) {
    const name = extraColumnName(column);
    if (!name || raw === null || raw === undefined || typeof raw === 'object') continue;
    const value = String(raw).trim();
    if (value !== '' && !out.has(name)) out.set(name, value);
  }
  return Object.fromEntries(out);
}

const PEKERJAAN_ALIAS = { kasir: 'kasir', penaksir: 'penaksir', kepala_toko: 'kepala_toko', kepala_cabang: 'kepala_toko' };
const DIVISI_ALIAS = { ...Object.fromEntries(DIVISI.map((d) => [key(d), d])), hr: 'HRD', keuangan: 'FINANCE', audit_internal: 'AUDIT', hukum: 'LEGAL' };
const AKTIVITAS_ALIAS = {
  jual_emas: 'JUAL_EMAS', jual: 'JUAL_EMAS', beli_emas: 'BELI_EMAS', beli: 'BELI_EMAS',
  hanya_daftar: 'HANYA_DAFTAR', daftar: 'HANYA_DAFTAR', registrasi: 'HANYA_DAFTAR',
};
const STATUS_ALIAS = { 1: 1, aktif: 1, ya: 1, true: 1, 0: 0, nonaktif: 0, non_aktif: 0, tidak_aktif: 0, tidak: 0, false: 0 };

const FLAG_ALIAS = {
  1: 1, ya: 1, y: 1, true: 1, sudah: 1, pernah: 1, transaksi: 1, sudah_transaksi: 1,
  0: 0, tidak: 0, t: 0, false: 0, belum: 0, belum_transaksi: 0, tidak_transaksi: 0,
};

/** "Rp 2.450.000" / "2,450,000" -> 2450000. Anything unrecognised is returned unchanged for validation. */
export function parseRupiah(v) {
  if (typeof v !== 'string') return v;
  let s = v.replace(/rp\.?|\s/gi, '');
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replaceAll('.', '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replaceAll(',', '');
  const n = Number(s.replace(',', '.'));
  return s && Number.isFinite(n) ? Math.round(n) : v;
}

/** Grams use a decimal comma or point ("2,5" / "2.5"). */
export const parseGram = (v) => (typeof v === 'string' && /^\d+,\d+$/.test(v.trim()) ? Number(v.trim().replace(',', '.')) : v);

/** ISO-8601, "YYYY-MM-DD[ HH:mm]" or "DD/MM/YYYY[ HH:mm]". Times without a zone are WIB. Returns null if invalid. */
export function parseWaktu(v) {
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  let y, mo, d, hh, mm, ss, ms, zone;
  if (m) [, y, mo, d, hh, mm, ss, ms, zone] = m;
  else {
    m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?: (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (!m) return null;
    [, d, mo, y, hh, mm, ss] = m;
  }
  const pad = (x) => String(x ?? 0).padStart(2, '0');
  const day = new Date(Date.UTC(+y, +mo - 1, +d));
  if (day.getUTCMonth() !== +mo - 1 || day.getUTCDate() !== +d) return null; // e.g. 31/02
  const t = new Date(`${y}-${pad(mo)}-${pad(d)}T${pad(hh)}:${pad(mm)}:${pad(ss)}${ms ?? ''}${zone ?? '+07:00'}`);
  return Number.isNaN(t.getTime()) || t.getTime() > Date.now() + 86_400_000 ? null : t.toISOString();
}

function normalize(record) {
  const f = {};
  for (const [column, raw] of Object.entries(record)) {
    const field = fieldForColumn(column);
    if (!field || raw === null || raw === undefined || raw instanceof Uint8Array || typeof raw === 'object') continue;
    const value = String(raw).trim();
    if (value !== '') f[field] ??= value;
  }
  return f;
}

/**
 * Returns { cluster, body, waktu? } or { error }.
 * Order: explicit "klaster" column -> job/division category -> transaction fields.
 */
export function classify(record) {
  const f = normalize(record);
  const job = f.jabatan ? key(f.jabatan) : null;
  const isFront = Boolean(f.jenis_pekerjaan || (job && PEKERJAAN_ALIAS[job]));
  const isBack = Boolean(f.divisi || (job && DIVISI_ALIAS[job]));
  const isTx = Boolean(f.jenis_aktivitas || f.gramasi || (f.no_telepon && !f.nip));

  let cluster = f.klaster ? { frontoffice: 'frontoffice', backoffice: 'backoffice', transactions: 'transactions', transaksi: 'transactions' }[key(f.klaster)] : null;
  if (f.klaster && !cluster) return { error: 'nilai kolom klaster tidak dikenal' };
  if (!cluster) {
    if (isFront && isBack) return { error: 'ambigu: cocok dengan frontoffice dan backoffice (tambahkan kolom klaster)' };
    if (isFront) cluster = 'frontoffice';
    else if (isBack) cluster = 'backoffice';
    else if (isTx) cluster = 'transactions';
    else return { error: 'tidak cocok dengan kategori mana pun (jabatan/divisi/aktivitas tidak dikenali)' };
  }

  if (cluster === 'frontoffice') {
    const jenis = f.jenis_pekerjaan ?? f.jabatan;
    return {
      cluster,
      body: {
        nip: f.nip, nama_lengkap: f.nama, jenis_pekerjaan: jenis && (PEKERJAAN_ALIAS[key(jenis)] ?? jenis),
        cabang_toko: f.cabang_toko, provinsi: f.provinsi, kota: f.kota, kecamatan: f.kecamatan,
        status_aktif: f.status_aktif && (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif),
      },
    };
  }
  if (cluster === 'backoffice') {
    const divisi = f.divisi ?? f.jabatan;
    const secret = Object.fromEntries(SENSITIVE.filter((k) => f[k]).map((k) => [k, f[k]]));
    return {
      cluster,
      body: {
        nip: f.nip, nama_lengkap: f.nama, divisi: divisi && (DIVISI_ALIAS[key(divisi)] ?? divisi),
        asal_kota_kabupaten: f.asal ?? f.kota,
        data_sensitif: Object.keys(secret).length ? secret : undefined,
      },
    };
  }

  const aktivitas = f.jenis_aktivitas ? AKTIVITAS_ALIAS[key(f.jenis_aktivitas)] : (f.gramasi || f.nominal ? null : 'HANYA_DAFTAR');
  if (!aktivitas) return { error: 'jenis_aktivitas harus jual, beli, atau hanya daftar' };
  if (!f.no_telepon) return { error: 'no_telepon wajib untuk data transaksi' };
  const dated = f.waktu ?? (aktivitas === 'HANYA_DAFTAR' ? f.tanggal_daftar : undefined);
  const waktu = dated ? parseWaktu(dated) : null;
  if (dated && !waktu) return { error: 'tanggal transaksi tidak valid' };
  if (aktivitas !== 'HANYA_DAFTAR' && !waktu) return { error: 'tanggal transaksi wajib untuk jual/beli' };
  const flags = {};
  for (const [column, target] of [['status_jual', 'status_jual'], ['status_beli', 'status_beli'], ['transaksi', 'transaksi_lama']]) {
    if (!f[column]) continue;
    const flag = FLAG_ALIAS[key(f[column])];
    if (flag === undefined) return { error: `kolom ${column} harus ya atau tidak` };
    flags[target] = flag;
  }
  // Spreadsheets often drop the leading zero of phone numbers.
  const phone = /^8\d{8,11}$/.test(f.no_telepon) ? `0${f.no_telepon}` : f.no_telepon;
  return {
    cluster,
    waktu,
    flags,
    body: {
      nama_user: f.nama, cabang_toko: f.cabang_toko, no_telepon: phone, provinsi: f.provinsi ?? 'Tidak diketahui', kota_kabupaten: f.kota, kecamatan: f.kecamatan,
      jenis_aktivitas: aktivitas, gramasi: parseGram(f.gramasi), nominal: parseRupiah(f.nominal),
      data_tambahan: extraColumns(record),
    },
  };
}
