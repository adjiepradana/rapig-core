// Products master data (from CRM IONBIT /api/v1/products).
//  - API keys are strictly read-only (GET only).
//  - Admins (Dashboard / JWT role=admin) may create, update, deactivate, or import.
import { all, get, run, bulkInsert, isUniqueViolation } from '../dbManager.js';
import { HttpError, validate, parseId, notFound, forbidden, nowIso } from './common.js';

const SPEC = {
  external_id: { type: 'string', max: 64 },
  name: { type: 'string', required: true, max: 200 },
  sku: { type: 'string', max: 80 },
  stocks: { type: 'int', min: 0 },
  referral_rate: { type: 'string', max: 32 },
  points_rate: { type: 'string', max: 32 },
  category_id: { type: 'int', min: 1 },
  category_name: { type: 'string', max: 120 },
  outlet_external_id: { type: 'string', max: 64 },
  outlet_name: { type: 'string', max: 160 },
  description: { type: 'string', max: 2000 },
  crm_created_at: { type: 'string', max: 64 },
  status_aktif: { type: 'bool' },
};

const INSERT_TYPES = {
  external_id: 'text',
  name: 'text',
  sku: 'text',
  stocks: 'int',
  referral_rate: 'text',
  points_rate: 'text',
  category_id: 'bigint',
  category_name: 'text',
  outlet_external_id: 'text',
  outlet_name: 'text',
  description: 'text',
  crm_created_at: 'text',
  status_aktif: 'smallint',
};

const UPDATABLE_COLS = [
  'external_id', 'name', 'sku', 'stocks', 'referral_rate', 'points_rate',
  'category_id', 'category_name', 'outlet_external_id', 'outlet_name', 'description',
  'crm_created_at', 'status_aktif',
];

function asStr(v) {
  if (v === undefined || v === null || v === '') return undefined;
  return String(v).trim();
}

function normalizeInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  if (body.category && typeof body.category === 'object' && !Array.isArray(body.category)) {
    if (out.category_id === undefined && body.category.id !== undefined) out.category_id = body.category.id;
    if (out.category_name === undefined && body.category.name !== undefined) out.category_name = body.category.name;
  }
  if (body.outlet && typeof body.outlet === 'object' && !Array.isArray(body.outlet)) {
    if (out.outlet_external_id === undefined && body.outlet.id !== undefined) out.outlet_external_id = body.outlet.id;
    if (out.outlet_name === undefined && body.outlet.name !== undefined) out.outlet_name = body.outlet.name;
  }
  for (const k of ['external_id', 'sku', 'referral_rate', 'points_rate', 'outlet_external_id', 'crm_created_at']) {
    if (out[k] !== undefined) out[k] = asStr(out[k]);
  }
  return out;
}

export function buildProduct(body, { partial = false } = {}) {
  const v = validate(normalizeInput(body), SPEC, { partial });
  if (!partial) {
    return {
      external_id: v.external_id ?? null,
      name: v.name,
      sku: v.sku ?? null,
      stocks: v.stocks ?? 0,
      referral_rate: v.referral_rate ?? null,
      points_rate: v.points_rate ?? null,
      category_id: v.category_id ?? null,
      category_name: v.category_name ?? null,
      outlet_external_id: v.outlet_external_id ?? null,
      outlet_name: v.outlet_name ?? null,
      description: v.description ?? null,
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
    sku: row.sku ?? null,
    stocks: row.stocks ?? 0,
    referral_rate: row.referral_rate ?? null,
    points_rate: row.points_rate ?? null,
    category: row.category_id !== null || row.category_name ? { id: row.category_id ?? null, name: row.category_name ?? null } : null,
    category_id: row.category_id ?? null,
    category_name: row.category_name ?? null,
    outlet: row.outlet_external_id !== null || row.outlet_name
      ? { id: row.outlet_external_id && /^\d+$/.test(row.outlet_external_id) ? Number(row.outlet_external_id) : row.outlet_external_id, name: row.outlet_name ?? null }
      : null,
    outlet_external_id: row.outlet_external_id ?? null,
    outlet_name: row.outlet_name ?? null,
    description: row.description ?? null,
    crm_created_at: row.crm_created_at ?? null,
    status_aktif: row.status_aktif,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const insertProducts = (rows, suffix = '') => bulkInsert('products', INSERT_TYPES, rows, suffix);

export async function updateProductRows(rows) {
  if (!rows.length) return 0;
  const now = nowIso();
  return run(
    `UPDATE products p SET
       external_id = COALESCE(d.external_id, p.external_id),
       name = d.name,
       sku = COALESCE(d.sku, p.sku),
       stocks = d.stocks,
       referral_rate = COALESCE(d.referral_rate, p.referral_rate),
       points_rate = COALESCE(d.points_rate, p.points_rate),
       category_id = COALESCE(d.category_id, p.category_id),
       category_name = COALESCE(d.category_name, p.category_name),
       outlet_external_id = COALESCE(d.outlet_external_id, p.outlet_external_id),
       outlet_name = COALESCE(d.outlet_name, p.outlet_name),
       description = COALESCE(d.description, p.description),
       crm_created_at = COALESCE(d.crm_created_at, p.crm_created_at),
       status_aktif = d.status_aktif,
       updated_at = ?
     FROM unnest(
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::int[], ?::text[], ?::text[],
       ?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::smallint[]
     ) AS d (id, external_id, name, sku, stocks, referral_rate, points_rate, category_id, category_name, outlet_external_id, outlet_name, description, crm_created_at, status_aktif)
     WHERE p.id = d.id`,
    [
      now,
      rows.map((r) => r.id),
      rows.map((r) => r.external_id ?? null),
      rows.map((r) => r.name),
      rows.map((r) => r.sku ?? null),
      rows.map((r) => r.stocks ?? 0),
      rows.map((r) => r.referral_rate ?? null),
      rows.map((r) => r.points_rate ?? null),
      rows.map((r) => r.category_id ?? null),
      rows.map((r) => r.category_name ?? null),
      rows.map((r) => r.outlet_external_id ?? null),
      rows.map((r) => r.outlet_name ?? null),
      rows.map((r) => r.description ?? null),
      rows.map((r) => r.crm_created_at ?? null),
      rows.map((r) => r.status_aktif ?? 1),
    ],
  );
}

export function productChanged(existing, incoming) {
  return UPDATABLE_COLS.some((c) => {
    if (incoming[c] === null && c !== 'name' && c !== 'stocks' && c !== 'status_aktif') return false;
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
  if (actor.type === 'apikey') throw forbidden('products API is read-only for API keys');
  if (actor.role !== 'admin') throw forbidden('only admin may modify products');
}

async function list(query, actor) {
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push('lower(outlet_name) = lower(:actor_cabang)');
    params.actor_cabang = actor.cabang;
  }
  if (actor.type === 'apikey') {
    clauses.push('status_aktif = 1');
  } else {
    const status = query.get('status_aktif');
    if (status === '0' || status === '1') { clauses.push('status_aktif = :status_aktif'); params.status_aktif = Number(status); }
  }
  const q = (query.get('q') ?? query.get('search') ?? '').trim();
  if (q) {
    clauses.push("(name ILIKE :q ESCAPE '\\' OR sku ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const sku = (query.get('sku') ?? '').trim();
  if (sku) { clauses.push('lower(sku) = lower(:sku)'); params.sku = sku; }
  const categoryId = query.get('category_id');
  if (categoryId !== null && categoryId !== '') {
    if (!/^\d{1,15}$/.test(categoryId)) throw new HttpError(400, 'INVALID_VALUE', 'category_id must be a positive integer');
    clauses.push('category_id = :category_id');
    params.category_id = Number(categoryId);
  }
  const outletId = (query.get('outlet_id') ?? query.get('outlet_external_id') ?? '').trim();
  if (outletId) { clauses.push('outlet_external_id = :outlet_external_id'); params.outlet_external_id = outletId; }
  const minStocks = query.get('min_stocks');
  if (minStocks !== null && minStocks !== '') {
    if (!/^\d{1,10}$/.test(minStocks)) throw new HttpError(400, 'INVALID_VALUE', 'min_stocks must be a non-negative integer');
    clauses.push('stocks >= :min_stocks');
    params.min_stocks = Number(minStocks);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = parseListPaging(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM products ${where}`, params);
  const rows = await all(
    `SELECT * FROM products ${where} ORDER BY lower(name), id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map(present), total, limit, offset };
}

async function findOwn(id, actor) {
  const row = await get('SELECT * FROM products WHERE id = ?', [id]);
  if (!row) throw notFound('product');
  if (actor.type === 'apikey' && row.status_aktif !== 1) throw notFound('product');
  if (actor.cabang && (row.outlet_name ?? '').toLowerCase() !== actor.cabang.toLowerCase()) throw notFound('product');
  return row;
}

async function stats() {
  return get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status_aktif = 1) AS aktif,
            COUNT(*) FILTER (WHERE stocks <= 0) AS "outOfStock",
            COUNT(DISTINCT category_name) FILTER (WHERE category_name IS NOT NULL) AS "categoryCount"
     FROM products`,
  );
}

async function create(body, actor) {
  assertAdmin(actor);
  const v = buildProduct(body);
  let row;
  try {
    row = await get(
      `INSERT INTO products (
         external_id, name, sku, stocks, referral_rate, points_rate,
         category_id, category_name, outlet_external_id, outlet_name, description, crm_created_at, status_aktif
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [
        v.external_id, v.name, v.sku, v.stocks, v.referral_rate, v.points_rate,
        v.category_id, v.category_name, v.outlet_external_id, v.outlet_name, v.description, v.crm_created_at, v.status_aktif,
      ],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PRODUCT', 'product external_id already exists');
    throw err;
  }
  return { status: 201, body: { data: present(row) } };
}

async function update(id, body, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  const v = buildProduct(body, { partial: true });
  const sets = Object.keys(v).map((k) => `${k} = :${k}`);
  let row;
  try {
    row = await get(
      `UPDATE products SET ${sets.join(', ')}, updated_at = :now WHERE id = :id RETURNING *`,
      { ...v, now: nowIso(), id },
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'DUPLICATE_PRODUCT', 'product external_id already exists');
    throw err;
  }
  return { data: present(row) };
}

async function remove(id, query, actor) {
  assertAdmin(actor);
  await findOwn(id, actor);
  if (query.get('permanen') === '1') {
    await run('DELETE FROM products WHERE id = ?', [id]);
    return { deleted: id };
  }
  const row = await get('UPDATE products SET status_aktif = 0, updated_at = ? WHERE id = ? RETURNING *', [nowIso(), id]);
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
