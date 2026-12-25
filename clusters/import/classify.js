// Maps a raw row (any column naming) to an employee or a customer / transaction, with the body that API expects.
const COLUMNS = {
  klaster: ['klaster', 'cluster'],
  nip: ['nip', 'id_karyawan', 'kode_karyawan'],
  nama: ['nama', 'nama_lengkap', 'nama_user', 'nama_nasabah', 'nama_karyawan', 'name', 'pelanggan', 'nama_pelanggan', 'full_name'],
  jenis_pekerjaan: ['jenis_pekerjaan'],
  divisi: ['divisi', 'departemen', 'department'],
  sub_divisi: ['sub_divisi', 'subdivisi'],
  jabatan: ['jabatan', 'posisi', 'pekerjaan', 'bagian', 'posisi_jabatan'],
  kategori_jabatan: ['kategori_jabatan', 'grade'],
  cabang_toko: ['cabang_toko', 'cabang', 'toko', 'outlet', 'branch'],
  perusahaan: ['perusahaan', 'company'],
  updated_at: ['updated_at'],
  provinsi: ['provinsi', 'propinsi', 'province'],
  kota: ['kota', 'kabupaten', 'kota_kabupaten', 'kabupaten_kota', 'kota_kab', 'kab_kota', 'city'],
  asal: ['asal_kota_kabupaten', 'asal_kota', 'asal_daerah', 'asal'],
  kecamatan: ['kecamatan', 'kec', 'district'],
  external_id: ['external_id', 'crm_id', 'kode_outlet', 'crm_cs_id', 'cs_id', 'product_id'],
  moncs_staff_id: ['moncs_staff_id'],
  email: ['email', 'email_cs'],
  outlet_external_id: ['outlet_external_id', 'outlet_id'],
  outlet_name: ['outlet_name'],
  sku: ['sku', 'kode_produk'],
  stocks: ['stocks', 'stock', 'stok'],
  referral_rate: ['referral_rate'],
  points_rate: ['points_rate'],
  category_id: ['category_id'],
  category_name: ['category_name', 'kategori', 'category'],
  description: ['description', 'deskripsi'],
  lat: ['lat', 'latitude'],
  long: ['long', 'lng', 'longitude'],
  city_id: ['city_id', 'area_id', 'id_kota'],
  city_name: ['city_name', 'nama_kota'],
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
  tanggal_masuk: ['tanggal_masuk', 'tgl_masuk', 'join_date'],
  masa_kerja: ['masa_kerja'],
  status_kerja: ['status_kerja', 'employment_status'],
  tanggal_berakhir_probation: ['tanggal_berakhir_probation', 'probation_end_date'],
  pendidikan_terakhir: ['pendidikan_terakhir', 'pendidikan', 'education'],
  gender: ['gender', 'jenis_kelamin'],
  tempat_lahir: ['tempat_lahir'],
  tanggal_lahir: ['tanggal_lahir', 'tgl_lahir', 'birth_date'],
  usia: ['usia', 'umur', 'age'],
  kode_pos: ['kode_pos', 'kodepos', 'postal_code'],
  ptkp: ['ptkp'],
};
const LOOKUP = new Map(Object.entries(COLUMNS).flatMap(([field, names]) => names.map((n) => [n, field])));
const SENSITIVE = ['nik', 'alamat', 'no_rekening', 'npwp', 'gaji', 'no_telepon', 'email', 'tempat_lahir', 'tanggal_lahir', 'ptkp'];
const EMPLOYEE_PROFILE = ['tanggal_masuk', 'masa_kerja', 'status_kerja', 'tanggal_berakhir_probation', 'pendidikan_terakhir', 'gender', 'usia', 'kode_pos'];
const INACTIVE_WORK_STATUS_RE = /\b(resign|keluar|non[\s_-]?aktif|tidak[\s_-]?aktif|phk|terminate|terminated|berhenti|pensiun)\b/i;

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

// Some employee APIs put head office units in `cabang`. Those are divisions, not branches: as a cabang_toko they
// would also be visible to API keys.
const HQ_UNITS = new Set([
  'finance', 'hrga', 'operational', 'marketing & creative', 'rci',
  'gudang citra', 'host live', 'produksi lm', 'top level management', 'pengawas project',
]);
const CLUSTER_ALIAS = {
  karyawan: 'karyawan', frontoffice: 'karyawan', backoffice: 'karyawan',
  transactions: 'transactions', transaksi: 'transactions',
  outlets: 'outlets', outlet: 'outlets', cabang: 'outlets',
  customer_services: 'customer_services', customer_service: 'customer_services', cs: 'customer_services',
  products: 'products', product: 'products', produk: 'products',
};

/** Comparison key of a jabatan / divisi value: "Kepala  Toko", "kepala_toko" and "KEPALA TOKO" are the same type. */
export const typeKey = (v) => key(v).replace(/_/g, ' ');

/**
 * Returns { cluster, body, waktu? } or { error }.
 * Order: explicit target override -> explicit "klaster" column -> employee columns -> transaction fields.
 */
export function classify(record, target = null) {
  const f = normalize(record);
  const jabatan = f.jenis_pekerjaan ?? f.jabatan ?? f.kategori_jabatan;
  const isEmployee = Boolean(f.jenis_pekerjaan || f.divisi || f.sub_divisi
    || (jabatan && (f.nip || f.cabang_toko || f.kecamatan || f.kota || f.asal))
    || (f.perusahaan && (f.cabang_toko || f.kecamatan)));
  const isTx = Boolean(f.jenis_aktivitas || f.gramasi || (f.no_telepon && !f.nip));

  const forced = target ? CLUSTER_ALIAS[key(target)] : null;
  if (target && !forced) return { error: `tujuan data "${target}" tidak dikenal` };
  const cluster = forced ?? (f.klaster ? CLUSTER_ALIAS[key(f.klaster)] : (isEmployee ? 'karyawan' : isTx ? 'transactions' : null));
  if (!cluster) {
    return { error: f.klaster ? 'nilai kolom klaster tidak dikenal'
      : 'tidak cocok dengan kategori mana pun (karyawan perlu divisi atau jabatan; transaksi perlu aktivitas/no_telepon; atau pilih tujuan data Outlet)' };
  }

  if (cluster === 'products') {
    const rawId = record.id ?? record.product_id;
    const externalId = f.external_id ?? (rawId !== undefined && rawId !== null && typeof rawId !== 'object' ? String(rawId).trim() : undefined);
    const rawCreated = record.created_at;
    const crmCreated = (rawCreated !== undefined && rawCreated !== null && typeof rawCreated !== 'object' ? String(rawCreated).trim() : undefined) || f.tanggal_daftar;
    const rawOutletId = record.outlet_id;
    const outletExt = f.outlet_external_id ?? (rawOutletId !== undefined && rawOutletId !== null && typeof rawOutletId !== 'object' ? String(rawOutletId).trim() : undefined);
    return {
      cluster,
      body: {
        external_id: externalId || undefined,
        name: f.nama,
        sku: f.sku,
        stocks: f.stocks,
        referral_rate: f.referral_rate,
        points_rate: f.points_rate,
        category_id: f.category_id,
        category_name: f.category_name,
        outlet_external_id: outletExt || undefined,
        outlet_name: f.outlet_name ?? f.cabang_toko,
        description: f.description,
        crm_created_at: crmCreated || undefined,
        status_aktif: f.status_aktif !== undefined ? (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif) : undefined,
      },
    };
  }

  if (cluster === 'customer_services') {
    const rawId = record.id;
    const externalId = f.external_id ?? (rawId !== undefined && rawId !== null && typeof rawId !== 'object' ? String(rawId).trim() : undefined);
    const rawCreated = record.created_at;
    const crmCreated = (rawCreated !== undefined && rawCreated !== null && typeof rawCreated !== 'object' ? String(rawCreated).trim() : undefined) || f.tanggal_daftar;
    const rawOutletId = record.outlet_id;
    const outletExt = f.outlet_external_id ?? (rawOutletId !== undefined && rawOutletId !== null && typeof rawOutletId !== 'object' ? String(rawOutletId).trim() : undefined);
    const outletName = f.outlet_name ?? f.cabang_toko;
    return {
      cluster,
      body: {
        external_id: externalId || undefined,
        moncs_staff_id: f.moncs_staff_id,
        nip: f.nip,
        name: f.nama,
        email: f.email,
        outlet_external_id: outletExt || undefined,
        outlet_name: outletName,
        crm_created_at: crmCreated || undefined,
        status_aktif: f.status_aktif !== undefined ? (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif) : undefined,
      },
    };
  }

  if (cluster === 'outlets') {
    const rawId = record.id ?? record.outlet_id;
    const externalId = f.external_id ?? (rawId !== undefined && rawId !== null && typeof rawId !== 'object' ? String(rawId).trim() : undefined);
    const rawCreated = record.created_at;
    const crmCreated = (rawCreated !== undefined && rawCreated !== null && typeof rawCreated !== 'object' ? String(rawCreated).trim() : undefined) || f.tanggal_daftar;
    return {
      cluster,
      body: {
        external_id: externalId || undefined,
        name: f.nama ?? f.cabang_toko,
        phone: f.no_telepon,
        address: f.alamat,
        lat: f.lat,
        long: f.long,
        city_id: f.city_id,
        city_name: f.city_name ?? f.kota,
        province: f.provinsi,
        crm_created_at: crmCreated || undefined,
        status_aktif: f.status_aktif !== undefined ? (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif) : undefined,
      },
    };
  }

  if (cluster === 'karyawan') {
    const headOffice = HQ_UNITS.has((f.cabang_toko ?? '').toLowerCase());
    const secret = Object.fromEntries(SENSITIVE.filter((k) => f[k]).map((k) => [k, f[k]]));
    const profil = Object.fromEntries(EMPLOYEE_PROFILE.filter((k) => f[k]).map((k) => [k, f[k]]));
    const statusAktif = f.status_aktif !== undefined
      ? (STATUS_ALIAS[key(f.status_aktif)] ?? f.status_aktif)
      : (f.status_kerja ? (INACTIVE_WORK_STATUS_RE.test(f.status_kerja) ? 0 : 1) : undefined);
    return {
      cluster,
      body: {
        nip: f.nip, nama_lengkap: f.nama, jabatan,
        divisi: f.divisi ?? f.sub_divisi ?? (headOffice ? f.cabang_toko : undefined),
        kategori_jabatan: f.kategori_jabatan,
        cabang_toko: headOffice ? undefined : f.cabang_toko,
        perusahaan: f.perusahaan, provinsi: f.provinsi, kota: f.kota ?? f.asal, kecamatan: f.kecamatan,
        status_aktif: statusAktif,
        profil_json: Object.keys(profil).length ? profil : undefined,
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
