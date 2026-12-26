// Customer Services master data (from CRM IONBIT / REI, ready to link with Monitoring CS staff.crm_cs_id & nip).
//  - API keys are strictly read-only (GET only).
//  - Admins (Dashboard / JWT role=admin) may create, update, deactivate, or import.
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import { HttpError, validate, parseId, notFound, forbidden, nowIso } from './common.js';

const SPEC = {
  external_id: { type: 'string', max: 64 },
  moncs_staff_id: { type: 'string', max: 64 },
  nip: { type: 'string', max: 64 },
  name: { type: 'string', required: true, max: 160 },
  email: { type: 'string', max: 160 },
  outlet_external_id: { type: 'string', max: 64 },
  outlet_name: { type: 'string', max: 160 },
  jabatan: { type: 'string', max: 80 },
  role: { type: 'string', max: 40 },
  karyawan_id: { type: 'int', min: 1 },
  crm_created_at: { type: 'string', max: 64 },
  status_aktif: { type: 'bool' },
};

const INSERT_TYPES = {
  external_id: 'text',
  moncs_staff_id: 'text',
  nip: 'text',
  name: 'text',
  email: 'text',
  outlet_external_id: 'text',
  outlet_name: 'text',
  jabatan: 'text',
  role: 'text',
  karyawan_id: 'bigint',
  crm_created_at: 'text',
  status_aktif: 'smallint',
};

const UPDATABLE_COLS = ['external_id', 'moncs_staff_id', 'nip', 'name', 'email', 'outlet_external_id', 'outlet_name', 'jabatan', 'role', 'karyawan_id', 'crm_created_at', 'status_aktif'];

function asStr(v) {
  if (v === undefined || v === null || v === '') return undefined;
  return String(v).trim();
}

function normalizeInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  if (body.outlet && typeof body.outlet === 'object' && !Array.isArray(body.outlet)) {
    if (out.outlet_external_id === undefined && body.outlet.id !== undefined) out.outlet_external_id = body.outlet.id;
    if (out.outlet_name === undefined && body.outlet.name !== undefined) out.outlet_name = body.outlet.name;
  }
  for (const k of ['external_id', 'moncs_staff_id', 'nip', 'email', 'outlet_external_id', 'crm_created_at']) {
    if (out[k] !== undefined) out[k] = asStr(out[k]);
  }
  return out;
}

export function buildCustomerService(body, { partial = false } = {}) {
  const v = validate(normalizeInput(body), SPEC, { partial });
  if (!partial) {
    return {
      external_id: v.external_id ?? null,
      moncs_staff_id: v.moncs_staff_id ?? null,
      nip: v.nip ?? null,
      name: v.name,
      email: v.email ?? null,
      outlet_external_id: v.outlet_external_id ?? null,
      outlet_name: v.outlet_name ?? null,
      jabatan: v.jabatan ?? null,
      role: v.role ?? null,
      karyawan_id: v.karyawan_id ?? null,
      crm_created_at: v.crm_created_at ?? null,
      status_aktif: v.status_aktif ?? 1,
    };
  }
  return v;
}

export function present(row) {
  if (!row) return row;
  const profil = row.kr_profil_json ?? null;
  return {
    id: row.id,
    external_id: row.external_id ?? null,
    moncs_staff_id: row.moncs_staff_id ?? null,
    nip: row.nip ?? null,
    name: row.name,
    email: row.email ?? null,
    outlet: row.outlet_external_id !== null || row.outlet_name
      ? { id: row.outlet_external_id && /^\d+$/.test(row.outlet_external_id) ? Number(row.outlet_external_id) : row.outlet_external_id, name: row.outlet_name ?? null }
      : null,
    outlet_external_id: row.outlet_external_id ?? null,
    outlet_name: row.outlet_name ?? null,
    jabatan: row.jabatan ?? null,
    jabatan_karyawan: row.kr_jabatan ?? row.jabatan ?? null,
    role: row.role ?? null,
    divisi: row.kr_divisi ?? null,
    grade: row.kr_kategori_jabatan ?? null,
    kategori_jabatan: row.kr_kategori_jabatan ?? null,
    cabang_toko: row.kr_cabang_toko ?? row.outlet_name ?? null,
    perusahaan: row.kr_perusahaan ?? null,
    provinsi: row.kr_provinsi ?? null,
    kota: row.kr_kota ?? null,
    kecamatan: row.kr_kecamatan ?? null,
    tanggal_masuk: profil?.tanggal_masuk ?? null,
    masa_kerja: profil?.masa_kerja ?? null,
    status_kerja: profil?.status_kerja ?? null,
    tanggal_berakhir_probation: profil?.tanggal_berakhir_probation ?? null,
    karyawan_id: row.karyawan_id ?? null,
    crm_created_at: row.crm_created_at ?? null,
    status_aktif: row.status_aktif,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const insertCustomerServices = (rows, suffix = '') => bulkInsert('customer_services', INSERT_TYPES, rows, suffix);

export async function updateCustomerServiceRows(rows) {
  if (!rows.length) return 0;
  const now = nowIso();
  return run(
    `UPDATE customer_services cs SET
       external_id = COALESCE(d.external_id, cs.external_id),
       moncs_staff_id = COALESCE(d.moncs_staff_id, cs.moncs_staff_id),
       nip = COALESCE(d.nip, cs.nip),
       name = d.name,
       email = COALESCE(d.email, cs.email),
       outlet_external_id = COALESCE(d.outlet_external_id, cs.outlet_external_id),
       outlet_name = COALESCE(d.outlet_name, cs.outlet_name),
       jabatan = COALESCE(d.jabatan, cs.jabatan),
       role = COALESCE(d.role, cs.role),
       karyawan_id = COALESCE(d.karyawan_id, cs.karyawan_id),
       crm_created_at = COALESCE(d.crm_created_at, cs.crm_created_at),
       status_aktif = d.status_aktif,
       updated_at = ?
     FROM unnest(
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::bigint[], ?::text[], ?::smallint[]
     ) AS d (id, external_id, moncs_staff_id, nip, name, email, outlet_external_id, outlet_name, jabatan, role, karyawan_id, crm_created_at, status_aktif)
     WHERE cs.id = d.id`,
    [
      now,
      rows.map((r) => r.id),
      rows.map((r) => r.external_id ?? null),
      rows.map((r) => r.moncs_staff_id ?? null),
      rows.map((r) => r.nip ?? null),
      rows.map((r) => r.name),
      rows.map((r) => r.email ?? null),
      rows.map((r) => r.outlet_external_id ?? null),
      rows.map((r) => r.outlet_name ?? null),
      rows.map((r) => r.jabatan ?? null),
      rows.map((r) => r.role ?? null),
      rows.map((r) => r.karyawan_id ?? null),
      rows.map((r) => r.crm_created_at ?? null),
      rows.map((r) => r.status_aktif ?? 1),
    ],
  );
}

export function customerServiceChanged(existing, incoming) {
  return UPDATABLE_COLS.some((c) => {
    if (incoming[c] === null && c !== 'name' && c !== 'status_aktif') return false;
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
  if (actor.type === 'apikey') throw forbidden('customer-services API is read-only for API keys');
  if (actor.role !== 'admin') throw forbidden('only admin may modify customer services');
}

async function list(query, actor) {
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push('lower(COALESCE(cs.outlet_name, k.cabang_toko)) = lower(:actor_cabang)');
    params.actor_cabang = actor.cabang;
  }
  if (actor.type === 'apikey') {
    clauses.push('cs.status_aktif = 1');
  } else {
    const status = query.get('status_aktif');
    if (status === '0' || status === '1') {
      clauses.push('cs.status_aktif = :status_aktif');
      params.status_aktif = Number(status);
    }
  }
  const q = (query.get('q') ?? query.get('search') ?? '').trim();
  if (q) {
    clauses.push("(cs.name ILIKE :q ESCAPE '\\' OR cs.email ILIKE :q ESCAPE '\\' OR cs.nip ILIKE :q ESCAPE '\\' OR cs.outlet_name ILIKE :q ESCAPE '\\' OR k.cabang_toko ILIKE :q ESCAPE '\\' OR k.jabatan ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const email = (query.get('email') ?? '').trim();
  if (email) {
    clauses.push('lower(cs.email) = lower(:email)');
    params.email = email;
  }
  const role = (query.get('role') ?? '').trim().toLowerCase();
  if (role) {
    clauses.push('lower(cs.role) = :role');
    params.role = role;
  }
  const jabatan = (query.get('jabatan') ?? '').trim();
  if (jabatan) {
    clauses.push("(cs.jabatan ILIKE :jabatan ESCAPE '\\' OR k.jabatan ILIKE :jabatan ESCAPE '\\')");
    params.jabatan = `%${jabatan.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const cabang = (query.get('cabang') ?? query.get('cabang_toko') ?? query.get('outlet_name') ?? '').trim();
  if (cabang) {
    clauses.push("(cs.outlet_name ILIKE :cabang ESCAPE '\\' OR k.cabang_toko ILIKE :cabang ESCAPE '\\')");
    params.cabang = `%${cabang.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  for (const [paramKey, col] of [
    ['divisi', 'k.divisi'],
    ['grade', 'k.kategori_jabatan'],
    ['kategori_jabatan', 'k.kategori_jabatan'],
    ['perusahaan', 'k.perusahaan'],
    ['provinsi', 'k.provinsi'],
    ['kota', 'k.kota'],
    ['kecamatan', 'k.kecamatan'],
  ]) {
    const val = (query.get(paramKey) ?? '').trim();
    if (val) {
      clauses.push(`${col} ILIKE :${paramKey} ESCAPE '\\'`);
      params[paramKey] = `%${val.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    }
  }
  const outletId = (query.get('outlet_id') ?? query.get('outlet_external_id') ?? '').trim();
  if (outletId) {
    clauses.push('cs.outlet_external_id = :outlet_external_id');
    params.outlet_external_id = outletId;
  }
  const hasOutlet = query.get('has_outlet');
  if (hasOutlet === '1' || hasOutlet === 'true') {
    clauses.push("(cs.outlet_external_id IS NOT NULL OR (cs.outlet_name IS NOT NULL AND cs.outlet_name <> ''))");
  } else if (hasOutlet === '0' || hasOutlet === 'false') {
    clauses.push("(cs.outlet_external_id IS NULL AND (cs.outlet_name IS NULL OR cs.outlet_name = ''))");
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = parseListPaging(query);
  const { n: total } = await get(
    `SELECT COUNT(*) AS n FROM customer_services cs LEFT JOIN karyawan k ON k.id = cs.karyawan_id ${where}`,
    params,
  );
  const rows = await all(
    `SELECT cs.*,
            k.divisi AS kr_divisi,
            k.jabatan AS kr_jabatan,
            k.kategori_jabatan AS kr_kategori_jabatan,
            k.cabang_toko AS kr_cabang_toko,
            k.perusahaan AS kr_perusahaan,
            k.provinsi AS kr_provinsi,
            k.kota AS kr_kota,
            k.kecamatan AS kr_kecamatan,
            k.profil_json AS kr_profil_json
     FROM customer_services cs
     LEFT JOIN karyawan k ON k.id = cs.karyawan_id
     ${where}
     ORDER BY lower(cs.name) ASC, cs.id ASC LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map(present), total, limit, offset };
}

async function findOwn(id, actor) {
  const row = await get(
    `SELECT cs.*,
            k.divisi AS kr_divisi,
            k.jabatan AS kr_jabatan,
            k.kategori_jabatan AS kr_kategori_jabatan,
            k.cabang_toko AS kr_cabang_toko,
            k.perusahaan AS kr_perusahaan,
            k.provinsi AS kr_provinsi,
            k.kota AS kr_kota,
            k.kecamatan AS kr_kecamatan,
            k.profil_json AS kr_profil_json
     FROM customer_services cs
     LEFT JOIN karyawan k ON k.id = cs.karyawan_id
     WHERE cs.id = ?`,
    [id],
  );
  if (!row) throw notFound('customer service');
  if (actor.type === 'apikey' && row.status_aktif !== 1) throw notFound('customer service');
  const branchName = row.outlet_name ?? row.kr_cabang_toko ?? '';
  if (actor.cabang && branchName.toLowerCase() !== actor.cabang.toLowerCase()) throw notFound('customer service');
  return row;
}

async function stats() {
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
            COUNT(*) FILTER (WHERE outlet_external_id IS NOT NULL OR (outlet_name IS NOT NULL AND outlet_name <> '')) AS "linkedOutlet",
            COUNT(*) FILTER (WHERE outlet_external_id IS NULL AND (outlet_name IS NULL OR outlet_name = '')) AS "withoutOutlet",
            COUNT(*) FILTER (WHERE email IS NULL OR email = '') AS "withoutEmail",
            COUNT(*) FILTER (WHERE moncs_staff_id IS NOT NULL) AS "linkedMoncs"
     FROM customer_services`,
  );
  const roleRows = await all(
    `SELECT COALESCE(lower(role), 'lainnya') AS key,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif
     FROM customer_services GROUP BY 1`,
  );
  const byRole = { cs: 0, koordinator: 0, vice_head: 0, headstore: 0, finance: 0, checker: 0, lainnya: 0 };
  const byRoleAktif = { cs: 0, koordinator: 0, vice_head: 0, headstore: 0, finance: 0, checker: 0, lainnya: 0 };
  for (const r of roleRows) {
    if (r.key in byRole) {
      byRole[r.key] = r.total;
      byRoleAktif[r.key] = r.aktif;
    } else {
      byRole.lainnya += r.total;
      byRoleAktif.lainnya += r.aktif;
    }
  }
  return { ...totals, byRole, byRoleAktif };
}

async function create(body, actor) {
  assertAdmin(actor);
  const v = buildCustomerService(body);
  let row;
  try {
    row = await get(
      `INSERT INTO customer_services (external_id, moncs_staff_id, nip, name, email, outlet_external_id, outlet_name, jabatan, role, karyawan_id, crm_created_at, status_aktif)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [v.external_id, v.moncs_staff_id, v.nip, v.name, v.email, v.outlet_external_id, v.outlet_name, v.jabatan, v.role, v.karyawan_id, v.crm_created_at, v.status_aktif],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_CS', 'customer service external_id or moncs_staff_id already exists');
    throw err;
  }
  return { status: 201, body: { data: present(row) } };
}

async function update(id, body, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  const v = buildCustomerService(body, { partial: true });
  const sets = Object.keys(v).map((k) => `${k} = :${k}`);
  let row;
  try {
    row = await get(
      `UPDATE customer_services SET ${sets.join(', ')}, updated_at = :now WHERE id = :id RETURNING *`,
      { ...v, now: nowIso(), id },
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_CS', 'customer service external_id or moncs_staff_id already exists');
    throw err;
  }
  return { data: present(row) };
}

async function remove(id, query, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  if (query.get('permanen') === '1') {
    await run('DELETE FROM customer_services WHERE id = ?', [id]);
    return { deleted: id };
  }
  const row = await get('UPDATE customer_services SET status_aktif = 0, updated_at = ? WHERE id = ? RETURNING *', [nowIso(), id]);
  return { data: present(row) };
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
    return stats();
  }
  const id = parseId(resource);
  if (method === 'GET') return { data: present(await findOwn(id, actor)) };
  if (method === 'PATCH' || method === 'PUT') return update(id, body, actor);
  if (method === 'DELETE') return remove(id, query, actor);
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`);
}
