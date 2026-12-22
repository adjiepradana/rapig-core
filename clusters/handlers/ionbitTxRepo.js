// Read-only API over ionbit_transaction_meta (mounted at /api/transactions/ionbit/*).
// Customer phone numbers are always masked unless role === 'admin' requests ?include_sensitive=1.
import { all, get } from '../dbManager.js';
import { decrypt, PURPOSE } from '../cryptoVault.js';
import { HttpError, pagination, parseId, notFound, forbidden } from './common.js';

function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read customer phone numbers');
  return true;
}

const CHANNEL_CLAUSE = {
  app: "outlet_external_id = '42'",
  tiktok_shop: "outlet_external_id = '45'",
  shopee: "outlet_external_id IN ('44', '69')",
  marketplace: "outlet_external_id IN ('44', '45', '69')",
  online: "outlet_external_id IN ('42', '44', '45', '69')",
  offline: "(outlet_external_id IS NULL OR outlet_external_id NOT IN ('42', '44', '45', '69', '88', '141'))",
};

function channelOf(outletExtId) {
  if (outletExtId === '42') return 'app';
  if (outletExtId === '45') return 'tiktok_shop';
  if (outletExtId === '44' || outletExtId === '69') return 'shopee';
  if (outletExtId === '88') return 'event';
  if (outletExtId === '141') return 'admin_sistem';
  return 'offline';
}

function present(row, reveal) {
  const out = {
    id: row.id,
    transaction_code: row.transaction_code ?? null,
    date: row.date ?? null,
    created_at: row.crm_created_at ?? null,
    updated_at: row.crm_updated_at ?? null,
    total_transaction: row.total_transaction ?? null,
    grand_total_transaction: row.grand_total_transaction ?? null,
    bonus: row.bonus ?? null,
    qty: row.qty ?? null,
    referral_code: row.referral_code ?? null,
    customer_download_app: row.customer_download_app === null ? null : Boolean(row.customer_download_app),
    cs_rating: row.cs_rating !== null && row.cs_rating !== undefined ? Number(row.cs_rating) : null,
    cs_comment: row.cs_comment ?? null,
    description: row.description ?? null,
    reason_customer_not_download_app: row.reason_customer_not_download_app ?? null,
    channel: channelOf(row.outlet_external_id),
    outlet: row.outlet_external_id || row.outlet_name ? { id: row.outlet_external_id, name: row.outlet_name } : null,
    customer: row.customer_external_id || row.customer_name || row.customer_phone_mask
      ? { id: row.customer_external_id, name: row.customer_name, phone: row.customer_phone_mask }
      : null,
    product: row.product_external_id || row.product_name ? { id: row.product_external_id, name: row.product_name, sku: row.product_sku } : null,
    reference: row.reference_id !== null || row.reference_name ? { id: row.reference_id, name: row.reference_name } : null,
    transaction_type: row.transaction_type_id !== null || row.transaction_type_name ? { id: row.transaction_type_id, name: row.transaction_type_name } : null,
    customer_service: row.cs_external_id || row.cs_name ? { id: row.cs_external_id, name: row.cs_name, email: row.cs_email } : null,
    synced_at: row.synced_at,
  };
  if (reveal && row.customer_phone_enc && out.customer) {
    try { out.customer.phone = decrypt(row.customer_phone_enc, PURPOSE.CUSTOMER_PHONE); }
    catch { out.customer.phone_error = 'decryption failed'; }
  }
  return out;
}

function buildFilters(query, actor) {
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push('lower(outlet_name) = lower(:actor_cabang)');
    params.actor_cabang = actor.cabang;
  }
  const q = (query.get('q') ?? '').trim();
  if (q) {
    clauses.push("(transaction_code ILIKE :q ESCAPE '\\' OR customer_name ILIKE :q ESCAPE '\\' OR product_name ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const outletId = (query.get('outlet_id') ?? '').trim();
  if (outletId) { clauses.push('outlet_external_id = :outlet_id'); params.outlet_id = outletId; }
  const channel = (query.get('channel') ?? '').trim().toLowerCase();
  if (channel) {
    if (!CHANNEL_CLAUSE[channel]) {
      throw new HttpError(400, 'INVALID_VALUE', `channel must be one of ${Object.keys(CHANNEL_CLAUSE).join(', ')}`);
    }
    clauses.push(CHANNEL_CLAUSE[channel]);
  }
  const typeId = (query.get('transaction_type_id') ?? '').trim();
  if (typeId) {
    if (!/^\d{1,10}$/.test(typeId)) throw new HttpError(400, 'INVALID_VALUE', 'transaction_type_id must be an integer');
    clauses.push('transaction_type_id = :type_id');
    params.type_id = Number(typeId);
  }
  const refId = (query.get('reference_id') ?? '').trim();
  if (refId) {
    if (!/^\d{1,10}$/.test(refId)) throw new HttpError(400, 'INVALID_VALUE', 'reference_id must be an integer');
    clauses.push('reference_id = :ref_id');
    params.ref_id = Number(refId);
  }
  const csId = (query.get('cs_id') ?? '').trim();
  if (csId) { clauses.push('cs_external_id = :cs_id'); params.cs_id = csId; }
  const custId = (query.get('customer_id') ?? '').trim();
  if (custId) { clauses.push('customer_external_id = :cust_id'); params.cust_id = custId; }
  const dl = query.get('download') ?? query.get('customer_download_app');
  if (dl === 'true' || dl === '1') clauses.push('customer_download_app = 1');
  else if (dl === 'false' || dl === '0') clauses.push('customer_download_app = 0');
  const from = (query.get('from') ?? '').trim();
  if (from) { clauses.push('date >= :from'); params.from = from; }
  const to = (query.get('to') ?? '').trim();
  if (to) { clauses.push('date <= :to'); params.to = to; }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

async function list(query, actor) {
  const reveal = wantsReveal(query, actor);
  const { where, params } = buildFilters(query, actor);
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM ionbit_transaction_meta ${where}`, params);
  const rows = await all(
    `SELECT * FROM ionbit_transaction_meta ${where} ORDER BY date DESC NULLS LAST, crm_created_at DESC NULLS LAST, id DESC LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => present(r, reveal)), total, limit, offset };
}

async function stats(query, actor) {
  const { where, params } = buildFilters(query, actor);
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(total_transaction), 0) AS total_nominal,
            COALESCE(SUM(grand_total_transaction), 0) AS grand_total_nominal,
            COALESCE(SUM(bonus), 0) AS total_bonus,
            COALESCE(SUM(qty), 0) AS total_qty,
            COUNT(*) FILTER (WHERE customer_download_app = 1) AS download_count,
            ROUND(AVG(cs_rating) FILTER (WHERE cs_rating IS NOT NULL), 2) AS avg_rating,
            COUNT(*) FILTER (WHERE cs_rating IS NOT NULL) AS total_ratings
     FROM ionbit_transaction_meta ${where}`,
    params,
  );
  const byChannel = await all(
    `SELECT CASE
              WHEN outlet_external_id = '42' THEN 'app'
              WHEN outlet_external_id = '45' THEN 'tiktok_shop'
              WHEN outlet_external_id IN ('44', '69') THEN 'shopee'
              WHEN outlet_external_id = '88' THEN 'event'
              WHEN outlet_external_id = '141' THEN 'admin_sistem'
              ELSE 'offline'
            END AS key,
            COUNT(*) AS count,
            COALESCE(SUM(total_transaction), 0) AS nominal
     FROM ionbit_transaction_meta ${where}
     GROUP BY 1 ORDER BY nominal DESC, key`,
    params,
  );
  const byType = await all(
    `SELECT COALESCE(transaction_type_name, 'Tidak diketahui') AS key,
            transaction_type_id AS id,
            COUNT(*) AS count,
            COALESCE(SUM(total_transaction), 0) AS nominal
     FROM ionbit_transaction_meta ${where}
     GROUP BY 1, 2 ORDER BY count DESC, key`,
    params,
  );
  const byReference = await all(
    `SELECT COALESCE(reference_name, 'Tidak diketahui') AS key,
            reference_id AS id,
            COUNT(*) AS count,
            COALESCE(SUM(total_transaction), 0) AS nominal
     FROM ionbit_transaction_meta ${where}
     GROUP BY 1, 2 ORDER BY count DESC, key LIMIT 20`,
    params,
  );
  return { ...totals, byChannel, byType, byReference };
}

export async function handle({ method, segments, query, actor }) {
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'ionbit transactions API is read-only');
  const [sub, extra] = segments;
  if (extra !== undefined) throw notFound('route');
  if (!sub) return list(query, actor);
  if (sub === 'stats') return stats(query, actor);
  const id = parseId(sub);
  const row = await get('SELECT * FROM ionbit_transaction_meta WHERE id = ?', [id]);
  if (!row) throw notFound('transaction');
  if (actor.cabang && String(row.outlet_name ?? '').toLowerCase() !== actor.cabang.toLowerCase()) {
    throw notFound('transaction');
  }
  return { data: present(row, wantsReveal(query, actor)) };
}
