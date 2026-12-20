// Standby compatibility endpoints for Monitoring CS section 5.5 (Opsi A: COMPAT_V1_API_KEY).
// Exposes:
//   GET /api/v1/outlets?per_page=200&page=1
//   GET /api/v1/customer-services?per_page=200&page=1
// Fail-closed: returns 503 instead of empty/partial lists so Monitoring CS never deactivates accounts.
import { all, get } from '../dbManager.js';
import { HttpError } from './common.js';

function paging(query) {
  const perPage = Math.min(Math.max(parseInt(query.get('per_page') ?? '200', 10) || 200, 1), 200);
  const page = Math.max(parseInt(query.get('page') ?? '1', 10) || 1, 1);
  return { perPage, page, offset: (page - 1) * perPage };
}

async function listOutlets(query) {
  const { perPage, page, offset } = paging(query);
  const { n: total } = await get('SELECT COUNT(*) AS n FROM outlets WHERE status_aktif = 1');
  if (!total) throw new HttpError(503, 'DATA_NOT_READY', 'daftar outlet kosong; sinkronisasi dibatalkan agar cabang tidak berubah');
  const { n: invalid } = await get("SELECT COUNT(*) AS n FROM outlets WHERE status_aktif = 1 AND (external_id IS NULL OR external_id !~ '^\\d+$')");
  if (invalid > 0) throw new HttpError(503, 'INVALID_IDS', `${invalid} outlet aktif belum memiliki external_id numerik CRM IONBIT`);
  const rows = await all(
    `SELECT external_id::bigint AS id, name, phone, address, city_id, city_name, province
     FROM outlets
     WHERE status_aktif = 1
     ORDER BY external_id::bigint ASC
     LIMIT ? OFFSET ?`,
    [perPage, offset],
  );
  return {
    success: true,
    message: 'OK',
    data: rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone ?? null,
      address: r.address ?? null,
      city: r.city_id !== null || r.city_name ? { id: r.city_id ?? null, name: r.city_name ?? null } : null,
      province: r.province ?? null,
    })),
    meta: {
      current_page: page,
      last_page: Math.max(1, Math.ceil(total / perPage)),
      per_page: perPage,
      total,
    },
  };
}

async function listCustomerServices(query) {
  const { perPage, page, offset } = paging(query);
  const { n: total } = await get('SELECT COUNT(*) AS n FROM customer_services WHERE status_aktif = 1');
  if (!total) throw new HttpError(503, 'DATA_NOT_READY', 'daftar CS kosong; sinkronisasi dibatalkan agar akun CS tidak dinonaktifkan');
  const { n: invalid } = await get("SELECT COUNT(*) AS n FROM customer_services WHERE status_aktif = 1 AND (external_id IS NULL OR external_id !~ '^\\d+$')");
  if (invalid > 0) throw new HttpError(503, 'INVALID_IDS', `${invalid} CS aktif belum memiliki external_id numerik CRM IONBIT`);
  const rows = await all(
    `SELECT external_id::bigint AS id, name, email, outlet_external_id, outlet_name
     FROM customer_services
     WHERE status_aktif = 1
     ORDER BY external_id::bigint ASC
     LIMIT ? OFFSET ?`,
    [perPage, offset],
  );
  return {
    success: true,
    message: 'OK',
    data: rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email ?? null,
      outlet: r.outlet_external_id && /^\d+$/.test(r.outlet_external_id)
        ? { id: Number(r.outlet_external_id), name: r.outlet_name ?? null }
        : null,
    })),
    meta: {
      current_page: page,
      last_page: Math.max(1, Math.ceil(total / perPage)),
      per_page: perPage,
      total,
    },
  };
}

export async function handle({ method, segments, query }) {
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'compatibility v1 endpoints are GET-only');
  const [resource, extra] = segments;
  if (extra !== undefined) throw new HttpError(404, 'NOT_FOUND', 'route not found');
  if (resource === 'outlets') return listOutlets(query);
  if (resource === 'customer-services') return listCustomerServices(query);
  throw new HttpError(404, 'NOT_FOUND', 'route not found');
}
