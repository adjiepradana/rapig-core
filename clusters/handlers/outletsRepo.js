// Outlets master data (bastion -> CRM consumer).
//  - API keys are strictly read-only (GET only). Branch-bound keys only see their own cabang_toko.
//  - Admins (Dashboard / JWT role=admin) may create, update, deactivate, or import outlets.
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import { HttpError, validate, parseId, notFound, forbidden, nowIso } from './common.js';

const SPEC = {
  external_id: { type: 'string', max: 64 },
  name: { type: 'string', required: true, max: 160 },
  phone: { type: 'string', max: 40 },
  address: { type: 'string', max: 500 },
  lat: { type: 'string', max: 32 },
  long: { type: 'string', max: 32 },
  city_id: { type: 'int', min: 1 },
  city_name: { type: 'string', max: 120 },
  province: { type: 'string', max: 80 },
  crm_created_at: { type: 'string', max: 64 },
  status_aktif: { type: 'bool' },
};

const INSERT_TYPES = {
  external_id: 'text',
  name: 'text',
  phone: 'text',
  address: 'text',
  lat: 'text',
  long: 'text',
  city_id: 'bigint',
  city_name: 'text',
  province: 'text',
  crm_created_at: 'text',
  status_aktif: 'smallint',
};

const UPDATABLE_COLS = ['external_id', 'name', 'phone', 'address', 'lat', 'long', 'city_id', 'city_name', 'province', 'crm_created_at', 'status_aktif'];
const NON_STORE_NAMES = ['shopee', 'tiktok', 'tiktok shop', 'tokopedia', 'lazada', 'event', 'app rei', 'admin sistem'];
const NON_STORE_SET = new Set(NON_STORE_NAMES);
const SOURCE_TYPES = ['linked', 'ionbit_only', 'moncs_only', 'non_store', 'manual'];

export function classifySource(row) {
  const hasExt = Boolean(row.external_id);
  const hasMoncs = Boolean(row.moncs_branch_id);
  if (hasExt && hasMoncs) return 'linked';
  if (hasExt && !hasMoncs) {
    return NON_STORE_SET.has(String(row.name ?? '').trim().toLowerCase()) ? 'non_store' : 'ionbit_only';
  }
  if (!hasExt && hasMoncs) return 'moncs_only';
  return 'manual';
}

const SOURCE_SQL = `CASE
  WHEN external_id IS NOT NULL AND moncs_branch_id IS NOT NULL THEN 'linked'
  WHEN external_id IS NOT NULL AND moncs_branch_id IS NULL AND lower(trim(name)) = ANY(:non_store_names) THEN 'non_store'
  WHEN external_id IS NOT NULL AND moncs_branch_id IS NULL THEN 'ionbit_only'
  WHEN external_id IS NULL AND moncs_branch_id IS NOT NULL THEN 'moncs_only'
  ELSE 'manual'
END`;

function asStr(v) {
  if (v === undefined || v === null || v === '') return undefined;
  return String(v).trim();
}

function normalizeInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  if (body.city && typeof body.city === 'object' && !Array.isArray(body.city)) {
    if (out.city_id === undefined && body.city.id !== undefined) out.city_id = body.city.id;
    if (out.city_name === undefined && body.city.name !== undefined) out.city_name = body.city.name;
  }
  for (const k of ['external_id', 'phone', 'lat', 'long', 'crm_created_at']) {
    if (out[k] !== undefined) out[k] = asStr(out[k]);
  }
  return out;
}

export function buildOutlet(body, { partial = false } = {}) {
  const v = validate(normalizeInput(body), SPEC, { partial });
  if (!partial) {
    return {
      external_id: v.external_id ?? null,
      name: v.name,
      phone: v.phone ?? null,
      address: v.address ?? null,
      lat: v.lat ?? null,
      long: v.long ?? null,
      city_id: v.city_id ?? null,
      city_name: v.city_name ?? null,
      province: v.province ?? null,
      crm_created_at: v.crm_created_at ?? null,
      status_aktif: v.status_aktif ?? 1,
    };
  }
  return v;
}

export function present(row) {
  if (!row) return row;
  return {
    id: row.id,
    external_id: row.external_id ?? null,
    name: row.name,
    phone: row.phone ?? null,
    address: row.address ?? null,
    lat: row.lat ?? null,
    long: row.long ?? null,
    city: row.city_id !== null || row.city_name ? { id: row.city_id ?? null, name: row.city_name ?? null } : null,
    city_id: row.city_id ?? null,
    city_name: row.city_name ?? null,
    province: row.province ?? null,
    status_aktif: row.status_aktif,
    crm_created_at: row.crm_created_at ?? null,
    moncs_branch_id: row.moncs_branch_id ?? null,
    rei_branch_id: row.rei_branch_id ?? null,
    code: row.code ?? null,
    opening_hours: row.opening_hours ?? null,
    opening_note: row.opening_note ?? null,
    maps_url: row.maps_url ?? null,
    gold_price_per_gram: row.gold_price_per_gram ?? null,
    gold_price_updated_at: row.gold_price_updated_at ?? null,
    counter_count: row.counter_count ?? null,
    moncs_synced_at: row.moncs_synced_at ?? null,
    source_type: classifySource(row),
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.karyawan_count !== undefined ? { karyawan_count: row.karyawan_count } : {}),
  };
}

export const insertOutlets = (rows, suffix = '') => bulkInsert('outlets', INSERT_TYPES, rows, suffix);

export async function updateOutletRows(rows) {
  if (!rows.length) return 0;
  const now = nowIso();
  return run(
    `UPDATE outlets o SET
       external_id = COALESCE(d.external_id, o.external_id),
       name = d.name,
       phone = d.phone,
       address = d.address,
       lat = d.lat,
       long = d.long,
       city_id = d.city_id,
       city_name = d.city_name,
       province = d.province,
       crm_created_at = COALESCE(d.crm_created_at, o.crm_created_at),
       status_aktif = d.status_aktif,
       updated_at = ?
     FROM unnest(
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[],
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::smallint[]
     ) AS d (id, external_id, name, phone, address, lat, long, city_id, city_name, province, crm_created_at, status_aktif)
     WHERE o.id = d.id`,
    [
      now,
      rows.map((r) => r.id),
      rows.map((r) => r.external_id ?? null),
      rows.map((r) => r.name),
      rows.map((r) => r.phone ?? null),
      rows.map((r) => r.address ?? null),
      rows.map((r) => r.lat ?? null),
      rows.map((r) => r.long ?? null),
      rows.map((r) => r.city_id ?? null),
      rows.map((r) => r.city_name ?? null),
      rows.map((r) => r.province ?? null),
      rows.map((r) => r.crm_created_at ?? null),
      rows.map((r) => r.status_aktif ?? 1),
    ],
  );
}

export function outletChanged(existing, incoming) {
  return UPDATABLE_COLS.some((c) => {
    if ((c === 'external_id' || c === 'crm_created_at') && incoming[c] === null) return false;
    return (existing[c] ?? null) !== (incoming[c] ?? null);
  });
}

function parseListPaging(query) {
  const perPage = query.get('per_page');
  const page = query.get('page');
  if (perPage !== null || page !== null) {
    const limit = Math.min(Math.max(parseInt(perPage ?? '50', 10) || 50, 1), 500);
    const p = Math.max(parseInt(page ?? '1', 10) || 1, 1);
    return { limit, offset: (p - 1) * limit };
  }
  const limit = Math.min(Math.max(parseInt(query.get('limit') ?? '50', 10) || 50, 1), 500);
  const offset = Math.max(parseInt(query.get('offset') ?? '0', 10) || 0, 0);
  return { limit, offset };
}

function assertAdmin(actor) {
  if (actor.type === 'apikey') throw forbidden('outlets API is read-only for API keys');
  if (actor.role !== 'admin') throw forbidden('only admin may modify outlets');
}

function buildFilters(query, actor) {
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push('lower(o.name) = lower(:actor_cabang)');
    params.actor_cabang = actor.cabang;
  }
  if (actor.type === 'apikey') {
    clauses.push('o.status_aktif = 1');
  } else {
    const status = query.get('status_aktif');
    if (status === '0' || status === '1') {
      clauses.push('o.status_aktif = :status_aktif');
      params.status_aktif = Number(status);
    }
  }
  const q = (query.get('q') ?? query.get('search') ?? '').trim();
  if (q) {
    clauses.push("(o.name ILIKE :q ESCAPE '\\' OR o.phone ILIKE :q ESCAPE '\\' OR o.address ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const cityId = query.get('city_id') ?? query.get('area_id');
  if (cityId !== null && cityId !== '') {
    if (!/^\d{1,15}$/.test(cityId)) throw new HttpError(400, 'INVALID_VALUE', 'city_id / area_id must be a positive integer');
    clauses.push('o.city_id = :city_id');
    params.city_id = Number(cityId);
  }
  const province = (query.get('province') ?? query.get('provinsi') ?? '').trim();
  if (province) {
    clauses.push('lower(o.province) = lower(:province)');
    params.province = province;
  }
  const sourceType = (query.get('source_type') ?? '').trim();
  if (sourceType) {
    if (!SOURCE_TYPES.includes(sourceType)) {
      throw new HttpError(400, 'INVALID_VALUE', `source_type must be one of ${SOURCE_TYPES.join(', ')}`);
    }
    const expr = SOURCE_SQL.replaceAll('external_id', 'o.external_id').replaceAll('moncs_branch_id', 'o.moncs_branch_id').replaceAll('name)', 'o.name)');
    clauses.push(`(${expr}) = :source_type`);
    params.source_type = sourceType;
    params.non_store_names = NON_STORE_NAMES;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

async function list(query, actor) {
  const { where, params } = buildFilters(query, actor);
  const { limit, offset } = parseListPaging(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM outlets o ${where}`, params);
  const rows = await all(
    `SELECT o.* FROM outlets o ${where} ORDER BY lower(o.name), o.id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  if (rows.length) {
    const names = rows.map((r) => r.name.toLowerCase());
    const counts = await all(
      `SELECT lower(cabang_toko) AS k, COUNT(*) AS n FROM karyawan
       WHERE status_aktif = 1 AND cabang_toko IS NOT NULL AND lower(cabang_toko) = ANY(?)
       GROUP BY 1`,
      [names],
    );
    const byName = new Map(counts.map((c) => [c.k, c.n]));
    for (const r of rows) r.karyawan_count = byName.get(r.name.toLowerCase()) ?? 0;
  }
  return { data: rows.map(present), total, limit, offset };
}

async function findOwn(id, actor) {
  const row = await get('SELECT * FROM outlets WHERE id = ?', [id]);
  if (!row) throw notFound('outlet');
  if (actor.type === 'apikey' && row.status_aktif !== 1) throw notFound('outlet');
  if (actor.cabang && row.name.toLowerCase() !== actor.cabang.toLowerCase()) throw notFound('outlet');
  return row;
}

async function detail(id, query, actor) {
  const row = await findOwn(id, actor);
  const csDivisi = (query.get('cs_divisi') ?? 'Frontliner').trim();
  const csParams = { name: row.name };
  let csFilter = '';
  if (csDivisi && csDivisi.toLowerCase() !== 'all') {
    csFilter = 'AND lower(divisi) = lower(:cs_divisi)';
    csParams.cs_divisi = csDivisi;
  }
  const customerServices = await all(
    `SELECT id, nama_lengkap AS name, divisi, jabatan
     FROM karyawan
     WHERE status_aktif = 1 AND cabang_toko IS NOT NULL AND lower(cabang_toko) = lower(:name) ${csFilter}
     ORDER BY lower(nama_lengkap), id`,
    csParams,
  );
  const txAgg = await get(
    `SELECT COALESCE(SUM(n), 0) AS count, COALESCE(SUM(nominal), 0) AS total_nominal
     FROM rollup_ledger
     WHERE lower(cabang) = lower(?) AND jenis IN ('JUAL_EMAS', 'BELI_EMAS')`,
    [row.name],
  );
  const custAgg = await get(
    'SELECT COALESCE(SUM(users), 0) AS total FROM rollup_users WHERE lower(cabang) = lower(?)',
    [row.name],
  );
  const lastRow = await get(
    `SELECT MAX(t.waktu_transaksi) AS last_ts
     FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id
     WHERE lower(u.cabang_toko) = lower(?) AND t.jenis_aktivitas IN ('JUAL_EMAS', 'BELI_EMAS')`,
    [row.name],
  );
  const { n: karyawanCount } = await get(
    'SELECT COUNT(*) AS n FROM karyawan WHERE status_aktif = 1 AND lower(cabang_toko) = lower(?)',
    [row.name],
  );
  return {
    data: {
      ...present({ ...row, karyawan_count: karyawanCount }),
      customer_services: customerServices,
      transactions_summary: {
        count: txAgg.count,
        total_nominal: txAgg.total_nominal,
        customers_count: custAgg.total,
        last_date: lastRow?.last_ts ? String(lastRow.last_ts).slice(0, 10) : null,
      },
    },
  };
}

async function stats(actor) {
  const onlyActive = actor.type === 'apikey';
  const where = onlyActive ? 'WHERE status_aktif = 1' : '';
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
            COUNT(DISTINCT province) FILTER (WHERE province IS NOT NULL) AS "provinsiCount"
     FROM outlets ${where}`,
  );
  const byProvinsi = await all(
    `SELECT COALESCE(province, 'Tidak diketahui') AS key, COUNT(*) AS total, SUM(status_aktif) AS aktif
     FROM outlets ${where} GROUP BY 1 ORDER BY total DESC, key`,
  );
  const bySourceRows = await all(
    `SELECT (${SOURCE_SQL}) AS key, COUNT(*) AS total
     FROM outlets ${where} GROUP BY 1`,
    { non_store_names: NON_STORE_NAMES },
  );
  const bySource = Object.fromEntries(SOURCE_TYPES.map((k) => [k, 0]));
  for (const r of bySourceRows) bySource[r.key] = r.total;
  const krCabang = await all(
    `SELECT MIN(cabang_toko) AS cabang, COUNT(*) AS karyawan
     FROM karyawan WHERE cabang_toko IS NOT NULL GROUP BY lower(cabang_toko) ORDER BY karyawan DESC, cabang`,
  );
  const outletNames = new Set((await all('SELECT lower(name) AS k FROM outlets')).map((r) => r.k));
  const unmatchedCabang = krCabang.filter((r) => !outletNames.has(r.cabang.toLowerCase()));
  return {
    ...totals,
    bySource,
    byProvinsi,
    matchedCabangCount: krCabang.length - unmatchedCabang.length,
    unmatchedCabangCount: unmatchedCabang.length,
    ...(onlyActive ? {} : { unmatchedCabang }),
  };
}

async function create(body, actor) {
  assertAdmin(actor);
  const v = buildOutlet(body);
  let row;
  try {
    row = await get(
      `INSERT INTO outlets (external_id, name, phone, address, lat, long, city_id, city_name, province, crm_created_at, status_aktif)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [v.external_id, v.name, v.phone, v.address, v.lat, v.long, v.city_id, v.city_name, v.province, v.crm_created_at, v.status_aktif],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_OUTLET', `outlet external_id "${v.external_id}" already exists`);
    throw err;
  }
  return { status: 201, body: { data: present(row) } };
}

async function update(id, body, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  const v = buildOutlet(body, { partial: true });
  const sets = Object.keys(v).map((k) => `${k} = :${k}`);
  let row;
  try {
    row = await get(
      `UPDATE outlets SET ${sets.join(', ')}, updated_at = :now WHERE id = :id RETURNING *`,
      { ...v, now: nowIso(), id },
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_OUTLET', 'outlet external_id already exists');
    throw err;
  }
  return { data: present(row) };
}

async function remove(id, query, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  if (query.get('permanen') === '1') {
    await run('DELETE FROM outlets WHERE id = ?', [id]);
    return { deleted: id };
  }
  const row = await get('UPDATE outlets SET status_aktif = 0, updated_at = ? WHERE id = ? RETURNING *', [nowIso(), id]);
  return { data: present(row) };
}

async function listWebsiteOutlets(query) {
  const clauses = [];
  const params = {};
  const q = (query.get('q') ?? query.get('search') ?? '').trim();
  if (q) {
    clauses.push("(nama_outlet ILIKE :q ESCAPE '\\' OR alamat ILIKE :q ESCAPE '\\' OR hp_whatsapp ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const linked = query.get('linked');
  if (linked === '1' || linked === 'true') clauses.push('outlet_id IS NOT NULL');
  else if (linked === '0' || linked === 'false') clauses.push('outlet_id IS NULL');
  if (query.get('incomplete') === '1' || query.get('incomplete') === 'true') {
    clauses.push('(hp_whatsapp IS NULL OR jam_operasional IS NULL OR catatan IS NULL OR maps_url IS NULL)');
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(parseInt(query.get('limit') ?? query.get('per_page') ?? '200', 10) || 200, 1), 500);
  const offset = query.get('page') !== null
    ? (Math.max(parseInt(query.get('page') ?? '1', 10) || 1, 1) - 1) * limit
    : Math.max(parseInt(query.get('offset') ?? '0', 10) || 0, 0);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM website_outlets ${where}`, params);
  const rows = await all(
    `SELECT * FROM website_outlets ${where} ORDER BY nomor ASC LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  const st = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE hp_whatsapp IS NOT NULL) AS with_hp,
            COUNT(*) FILTER (WHERE jam_operasional IS NOT NULL) AS with_hours,
            COUNT(*) FILTER (WHERE catatan IS NOT NULL) AS with_note,
            COUNT(*) FILTER (WHERE maps_url IS NOT NULL) AS with_maps,
            COUNT(*) FILTER (WHERE outlet_id IS NOT NULL) AS linked_count,
            MAX(synced_at) AS last_synced_at
     FROM website_outlets`,
  );
  const syncState = await get("SELECT last_status, last_error, last_finished_at FROM sync_state WHERE source = 'website' AND resource = 'outlets'");
  return {
    data: rows,
    total,
    limit,
    offset,
    stats: {
      total: st?.total ?? 0,
      with_hp: st?.with_hp ?? 0,
      with_hours: st?.with_hours ?? 0,
      with_note: st?.with_note ?? 0,
      with_maps: st?.with_maps ?? 0,
      linked_count: st?.linked_count ?? 0,
      last_synced_at: st?.last_synced_at ?? null,
      last_status: syncState?.last_status ?? 'never',
      last_error: syncState?.last_error ?? null,
    },
  };
}

export async function handle({ method, segments, query, body, actor }) {
  const [resource, extra] = segments;
  if (extra !== undefined) throw notFound('route');
  if (!resource) {
    if (method === 'GET') return list(query, actor);
    if (method === 'POST') return create(body, actor);
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
  }
  if (resource === 'stats') {
    if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
    return stats(actor);
  }
  if (resource === 'website') {
    if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'website outlets API is read-only');
    return listWebsiteOutlets(query);
  }
  const id = parseId(resource);
  if (method === 'GET') return detail(id, query, actor);
  if (method === 'PATCH' || method === 'PUT') return update(id, body, actor);
  if (method === 'DELETE') return remove(id, query, actor);
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
}
