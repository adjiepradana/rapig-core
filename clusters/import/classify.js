// Maps a raw row (any column naming) to one cluster + the body that cluster expects.
const COLUMNS = {
  klaster: ['klaster', 'cluster'],
  nip: ['nip', 'id_karyawan', 'kode_karyawan'],
  nama: ['nama', 'nama_lengkap', 'nama_user', 'nama_nasabah', 'nama_karyawan', 'name', 'pelanggan', 'nama_pelanggan', 'full_name'],
  jenis_pekerjaan: ['jenis_pekerjaan'],
  divisi: ['divisi', 'departemen', 'department'],
  sub_divisi: ['sub_divisi', 'subdivisi'],
  jabatan: ['jabatan', 'posisi', 'pekerjaan', 'bagian', 'posisi_jabatan'],
  kategori_jabatan: ['kategori_jabatan'],
  cabang_toko: ['cabang_toko', 'cabang', 'toko', 'outlet', 'branch'],
  perusahaan: ['perusahaan', 'company'],
  updated_at: ['updated_at'],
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

/** The stored spelling of a known type, so "KASIR" joins the existing "Kasir" instead of making a new type. */
const canonical = (types, value) => (value === undefined ? value : types.get(typeKey(value)) ?? value.replace(/\s+/g, ' '));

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

const HQ_BRANCHES = new Set([
  'finance', 'hrga', 'operational', 'marketing & creative', 'rci',
  'gudang citra', 'host live', 'produksi lm', 'top level management', 'pengawas project',
]);
const STORE_SUB_DIVISI = new Set([
  'frontliner', 'security', 'satpam', 'komandan security', 'koordinator la', 'leader area',
]);

/** Comparison key of a jabatan / divisi value: "Kepala  Toko", "kepala_toko" and "KEPALA TOKO" are the same type. */
export const typeKey = (v) => key(v).replace(/_/g, ' ');

/**
 * Returns { cluster, body, waktu? } or { error }.
 * Order: explicit "klaster" column -> employee columns -> transaction fields.
 * known = { frontoffice: Map, backoffice: Map } of typeKey -> stored spelling of the jabatan / divisi
 * types already in the data. A plain "jabatan" that matches one side's types goes to that side and
 * takes its stored spelling; an unknown one is placed by its columns (a branch, cabang / kecamatan,
 * means frontoffice, otherwise backoffice) and becomes a new type there.
 * External employee APIs that put both branch and HQ units in `cabang` are split using HQ unit
 * names and store-floor `sub_divisi` values.
 */
export function classify(record, known = { frontoffice: new Map(), backoffice: new Map() }) {
  const f = normalize(record);
  const atBranch = Boolean(f.cabang_toko || f.kecamatan);
  const hasExternalMeta = Boolean(f.perusahaan || f.sub_divisi || f.kategori_jabatan || Object.keys(record).some((c) => key(c) === 'posisi_jabatan'));
  const cabangLower = (f.cabang_toko ?? '').trim().toLowerCase();
  const subLower = (f.sub_divisi ?? '').trim().toLowerCase();
  const externalSplit = hasExternalMeta && atBranch && !f.jenis_pekerjaan && !f.divisi;
  const externalFront = externalSplit && !HQ_BRANCHES.has(cabangLower) && (!subLower || STORE_SUB_DIVISI.has(subLower));
  const jabatan = f.jabatan ?? f.kategori_jabatan;
  const jabatanKey = jabatan && typeKey(jabatan);
  const knownFront = Boolean(jabatanKey && known.frontoffice.has(jabatanKey));
  const knownBack = Boolean(jabatanKey && known.backoffice.has(jabatanKey));
  const byColumns = knownFront === knownBack; // unknown jabatan, or a name used on both sides
  const isFront = externalSplit ? externalFront
    : Boolean(f.jenis_pekerjaan || (jabatan && !f.divisi && (byColumns ? atBranch : knownFront)));
  const isBack = externalSplit ? !externalFront
    : Boolean(f.divisi || (f.sub_divisi && !atBranch) || (jabatan && !f.jenis_pekerjaan && (byColumns ? !atBranch && (f.asal || f.kota) : knownBack)));
  const isTx = Boolean(f.jenis_aktivitas || f.gramasi || (f.no_telepon && !f.nip));

  let cluster = f.klaster ? { frontoffice: 'frontoffice', backoffice: 'backoffice', transactions: 'transactions', transaksi: 'transactions' }[key(f.klaster)] : null;
  if (f.klaster && !cluster) return { error: 'nilai kolom klaster tidak dikenal' };
  if (!cluster) {
    if (isFront && isBack) return { error: 'ambigu: cocok dengan frontoffice dan backoffice (tambahkan kolom klaster)' };
    if (isFront) cluster = 'frontoffice';
    else if (isBack) cluster = 'backoffice';
    else if (isTx) cluster = 'transactions';
    else return { error: 'tidak cocok dengan kategori mana pun (karyawan perlu jabatan + cabang, atau divisi/jabatan + asal kota; transaksi perlu aktivitas/no_telepon)' };
  }

  if (cluster === 'frontoffice') {
    const jenis = canonical(known.frontoffice, f.jenis_pekerjaan ?? f.jabatan ?? f.kategori_jabatan);
    return {
      cluster,
      body: {
        nip: f.nip, nama_lengkap: f.nama, jenis_pekerjaan: jenis,
        cabang_toko: f.cabang_toko,
        perusahaan: f.perusahaan, sub_divisi: f.sub_divisi, kategori_jabatan: f.kategori_jabatan,
        provinsi: f.provinsi ?? (hasExternalMeta ? 'Tidak diketahui' : undefined),
        kota: f.kota ?? (hasExternalMeta ? 'Tidak diketahui' : undefined),
        kecamatan: f.kecamatan ?? (hasExternalMeta ? 'Tidak diketahui' : undefined),
        status_aktif: f.status_aktif && (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif),
      },
    };
  }
  if (cluster === 'backoffice') {
    const divisi = canonical(known.backoffice, f.divisi ?? f.sub_divisi ?? f.cabang_toko ?? f.jabatan ?? f.kategori_jabatan);
    const secret = Object.fromEntries(SENSITIVE.filter((k) => f[k]).map((k) => [k, f[k]]));
    return {
      cluster,
      body: {
        nip: f.nip, nama_lengkap: f.nama, divisi,
        asal_kota_kabupaten: f.asal ?? f.kota ?? (hasExternalMeta ? 'Tidak diketahui' : undefined),
        perusahaan: f.perusahaan,
        jabatan: f.jabatan ?? f.kategori_jabatan ?? f.jenis_pekerjaan,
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
