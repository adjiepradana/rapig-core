// Read-only API over archived Ionbit LMS snapshots and lms_transactions.
// Customer phone numbers are always masked unless role === 'admin' requests ?include_sensitive=1.
import { all, get } from '../dbManager.js';
import { decrypt, PURPOSE } from '../cryptoVault.js';
import { HttpError, pagination, notFound, forbidden } from './common.js';
import { getLmsStatus } from '../sync/ionbitLmsSync.js';

function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read customer phone numbers');
  return true;
}

function presentTx(row, reveal) {
  const out = {
    id: row.id,
    transaction_code: row.transaction_code ?? null,
    date: row.date ?? null,
    total_transaction: row.total_transaction ?? null,
    grand_total_transaction: row.grand_total_transaction ?? null,
    qty: row.qty ?? null,
    customer_download_app: row.customer_download_app === null ? null : Boolean(row.customer_download_app),
    customer_review_google_maps: row.customer_review_google_maps === null ? null : Boolean(row.customer_review_google_maps),
    cs_rating: row.cs_rating !== null && row.cs_rating !== undefined ? Number(row.cs_rating) : null,
    cs_comment: row.cs_comment ?? null,
    customer_service: row.cs_external_id || row.cs_name ? { id: row.cs_external_id, name: row.cs_name, email: row.cs_email } : null,
    outlet: row.outlet_external_id || row.outlet_name ? { id: row.outlet_external_id, name: row.outlet_name } : null,
    customer: row.customer_external_id || row.customer_name || row.customer_phone_mask
      ? { id: row.customer_external_id, name: row.customer_name, phone: row.customer_phone_mask }
      : null,
    product: row.product_external_id || row.product_name ? { id: row.product_external_id, name: row.product_name, sku: row.product_sku } : null,
    created_at: row.crm_created_at ?? null,
    synced_at: row.synced_at,
  };
  if (reveal && row.customer_phone_enc && out.customer) {
    try { out.customer.phone = decrypt(row.customer_phone_enc, PURPOSE.CUSTOMER_PHONE); }
    catch { out.customer.phone_error = 'decryption failed'; }
  }
  return out;
}

async function getSnapshot(kind, query) {
  const rangeKey = (query.get('range_key') ?? query.get('range_date') ?? '').trim();
  const modelType = (query.get('model_type') ?? '').trim();
  const clauses = ['kind = :kind'];
  const params = { kind };
  if (rangeKey) { clauses.push('range_key = :range_key'); params.range_key = rangeKey; }
  if (modelType) { clauses.push('model_type = :model_type'); params.model_type = modelType; }
  const row = await get(
    `SELECT * FROM lms_snapshots WHERE ${clauses.join(' AND ')} ORDER BY synced_at DESC, id DESC LIMIT 1`,
    params,
  );
  if (!row) return { data: kind === 'dashboard_statistics' ? null : [], meta: null, synced_at: null, range_key: rangeKey || null };
  return {
    data: row.data_json,
    meta: row.meta_json,
    kind: row.kind,
    range_key: row.range_key,
    model_type: row.model_type,
    row_count: row.row_count,
    synced_at: row.synced_at,
  };
}

async function listTransactions(query, actor) {
  const reveal = wantsReveal(query, actor);
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push('lower(outlet_name) = lower(:actor_cabang)');
    params.actor_cabang = actor.cabang;
  }
  const q = (query.get('q') ?? '').trim();
  if (q) {
    clauses.push("(transaction_code ILIKE :q ESCAPE '\\' OR customer_name ILIKE :q ESCAPE '\\' OR cs_name ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const csId = (query.get('cs_id') ?? '').trim();
  if (csId) { clauses.push('cs_external_id = :cs_id'); params.cs_id = csId; }
  const outletId = (query.get('outlet_id') ?? '').trim();
  if (outletId) { clauses.push('outlet_external_id = :outlet_id'); params.outlet_id = outletId; }
  const dl = query.get('download') ?? query.get('customer_download_app');
  if (dl === 'true' || dl === '1') clauses.push('customer_download_app = 1');
  else if (dl === 'false' || dl === '0') clauses.push('customer_download_app = 0');
  const rev = query.get('review') ?? query.get('customer_review_google_maps');
  if (rev === 'true' || rev === '1') clauses.push('customer_review_google_maps = 1');
  else if (rev === 'false' || rev === '0') clauses.push('customer_review_google_maps = 0');
  const from = (query.get('from') ?? '').trim();
  if (from) { clauses.push('date >= :from'); params.from = from; }
  const to = (query.get('to') ?? '').trim();
  if (to) { clauses.push('date <= :to'); params.to = to; }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM lms_transactions ${where}`, params);
  const rows = await all(
    `SELECT * FROM lms_transactions ${where} ORDER BY date DESC NULLS LAST, id DESC LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => presentTx(r, reveal)), total, limit, offset };
}

async function txStats(actor) {
  const params = actor.cabang ? { actor_cabang: actor.cabang } : {};
  const where = actor.cabang ? 'WHERE lower(outlet_name) = lower(:actor_cabang)' : '';
  return get(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(total_transaction), 0) AS total_nominal,
            COUNT(*) FILTER (WHERE customer_download_app = 1) AS download_count,
            COUNT(*) FILTER (WHERE customer_review_google_maps = 1) AS review_count,
            ROUND(AVG(cs_rating) FILTER (WHERE cs_rating IS NOT NULL), 2) AS avg_rating,
            COUNT(*) FILTER (WHERE cs_rating IS NOT NULL) AS total_ratings
     FROM lms_transactions ${where}`,
    params,
  );
}

export async function handle({ method, segments, query, actor }) {
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'lms API is read-only');
  const [a, b, c] = segments;
  if (c !== undefined) throw notFound('route');

  if (a === 'status' && !b) return getLmsStatus();
  if (a === 'snapshots') {
    if (!b) {
      const rows = await all('SELECT id, kind, range_key, model_type, row_count, synced_at FROM lms_snapshots ORDER BY synced_at DESC, id DESC LIMIT 100');
      return { data: rows };
    }
    return getSnapshot(b, query);
  }
  if (a === 'dashboard' && b === 'statistics') return getSnapshot('dashboard_statistics', query);
  if (a === 'statistics' && b === 'app-download') return getSnapshot('app_download', query);
  if (a === 'statistics' && b === 'google-review') return getSnapshot('google_review', query);
  if (a === 'statistics' && b === 'combined') return getSnapshot('combined', query);
  if (a === 'leaderboard' && !b) return getSnapshot('leaderboard', query);
  if (a === 'transactions') {
    if (b === 'stats') return txStats(actor);
    if (!b) return listTransactions(query, actor);
  }
  throw notFound('route');
}
