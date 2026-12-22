// Ionbit LMS synchronization worker (Bagian B):
//  - Archives LMS KPI snapshots (/lms/dashboard/statistics, app-download, google-review, combined, leaderboard)
//  - Syncs /lms/transactions into lms_transactions (customer phone encrypted AES-256-GCM)
// Leaves Ionbit and append-only gold_transactions completely untouched.
import { all, get, run, transaction } from '../dbManager.js';
import { encrypt, PURPOSE } from '../cryptoVault.js';
import { nowIso } from '../handlers/common.js';
import { getIonbitConfig, ionbitGet, ionbitGetAllPages } from './ionbitLmsClient.js';

const SNAPSHOT_ENDPOINTS = {
  dashboard_statistics: { path: '/lms/dashboard/statistics', paged: false },
  app_download: { path: '/lms/statistics/app-download', paged: true, perPage: 100 },
  google_review: { path: '/lms/statistics/google-review', paged: true, perPage: 100 },
  combined: { path: '/lms/statistics/combined', paged: true, perPage: 100 },
  leaderboard: { path: '/lms/leaderboard', paged: true, perPage: 500 },
};

const inFlight = new Set();

function maskPhone(raw) {
  if (!raw) return null;
  const s = String(raw).replace(/[\s\-().]/g, '');
  if (s.length <= 6) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}${'*'.repeat(Math.max(2, s.length - 8))}${s.slice(-4)}`;
}

function buildRangeParams({ range_date = 'this_month', start_date, end_date, outlet_ids, include_type_6, group_by, model_type, cs_email } = {}) {
  const params = {};
  if (start_date && end_date) {
    params.range_date = 'custom';
    params.start_date = String(start_date).trim();
    params.end_date = String(end_date).trim();
  } else {
    params.range_date = String(range_date || 'this_month').trim();
  }
  if (outlet_ids) params.outlet_ids = String(outlet_ids).trim();
  if (include_type_6 !== undefined && include_type_6 !== '') params.include_type_6 = String(include_type_6);
  if (group_by) params.group_by = String(group_by).trim();
  if (model_type) params.model_type = String(model_type).trim();
  if (cs_email) params.cs_email = String(cs_email).trim();
  const rangeKey = params.range_date === 'custom' ? `${params.start_date}..${params.end_date}` : params.range_date;
  return { params, rangeKey };
}

export async function getLmsStatus() {
  const { configured, baseUrl } = getIonbitConfig();
  const snapshots = await all(
    'SELECT id, kind, range_key, model_type, row_count, synced_at FROM lms_snapshots ORDER BY synced_at DESC, id DESC LIMIT 50',
  );
  const { n: txCount } = await get('SELECT COUNT(*) AS n FROM lms_transactions');
  return {
    configured,
    baseUrl,
    snapshots,
    transactionsCount: txCount,
    running: [...inFlight],
  };
}

export async function syncLmsSnapshot(input = {}, opts = {}) {
  const kind = String(input.kind || '').trim();
  const spec = SNAPSHOT_ENDPOINTS[kind];
  if (!spec) {
    throw Object.assign(new Error(`kind LMS "${kind}" tidak dikenal`), { status: 400 });
  }
  if (inFlight.has(kind)) {
    throw Object.assign(new Error(`sinkronisasi LMS "${kind}" sedang berjalan`), { status: 409 });
  }
  inFlight.add(kind);
  try {
    const { params, rangeKey } = buildRangeParams(input);
    const modelType = kind === 'leaderboard' ? String(params.model_type || '') : '';
    let data;
    let meta = null;
    let rowCount = 0;

    if (spec.paged) {
      const res = await ionbitGetAllPages(spec.path, params, { perPage: spec.perPage, opts });
      data = res.rows;
      meta = res.meta;
      rowCount = res.rows.length;
    } else {
      const body = await ionbitGet(spec.path, params, opts);
      data = body?.data ?? null;
      meta = body?.meta ?? null;
      rowCount = data ? 1 : 0;
    }

    const now = nowIso();
    await run(
      `INSERT INTO lms_snapshots (kind, range_key, model_type, params_json, data_json, meta_json, row_count, synced_at)
       VALUES (?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?)
       ON CONFLICT (kind, range_key, model_type) DO UPDATE SET
         params_json = excluded.params_json,
         data_json = excluded.data_json,
         meta_json = excluded.meta_json,
         row_count = excluded.row_count,
         synced_at = excluded.synced_at`,
      [
        kind, rangeKey, modelType,
        JSON.stringify(params),
        data !== null ? JSON.stringify(data) : null,
        meta !== null ? JSON.stringify(meta) : null,
        rowCount, now,
      ],
    );
    return { kind, range_key: rangeKey, model_type: modelType, row_count: rowCount, syncedAt: now };
  } finally {
    inFlight.delete(kind);
  }
}

export async function syncLmsTransactions(input = {}, opts = {}) {
  const lockKey = 'transactions';
  if (inFlight.has(lockKey)) {
    throw Object.assign(new Error('sinkronisasi LMS transactions sedang berjalan'), { status: 409 });
  }
  inFlight.add(lockKey);
  try {
    const { params, rangeKey } = buildRangeParams(input);
    const maxPages = Math.min(Math.max(parseInt(input.maxPages ?? '500', 10) || 500, 1), 500);
    const now = nowIso();
    let inserted = 0;
    let updated = 0;
    let totalFetched = 0;

    const res = await ionbitGetAllPages('/lms/transactions', params, {
      perPage: 100,
      maxPages,
      opts,
      onPage: async (rows) => {
        if (!rows.length) return;
        totalFetched += rows.length;
        await transaction(async () => {
          for (const t of rows) {
            if (!Number.isSafeInteger(t?.id)) continue;
            const exists = await get('SELECT id FROM lms_transactions WHERE id = ?', [t.id]);
            const rawPhone = t.customer?.phone ?? null;
            const phoneEnc = rawPhone ? encrypt(String(rawPhone), PURPOSE.CUSTOMER_PHONE) : null;
            const phoneMask = maskPhone(rawPhone);
            const dl = typeof t.customer_download_app === 'boolean' ? (t.customer_download_app ? 1 : 0) : null;
            const rev = typeof t.customer_review_google_maps === 'boolean' ? (t.customer_review_google_maps ? 1 : 0) : null;
            await run(
              `INSERT INTO lms_transactions (
                 id, transaction_code, date, total_transaction, grand_total_transaction, qty,
                 customer_download_app, customer_review_google_maps, cs_rating, cs_comment,
                 cs_external_id, cs_name, cs_email,
                 outlet_external_id, outlet_name,
                 customer_external_id, customer_name, customer_phone_enc, customer_phone_mask,
                 product_external_id, product_name, product_sku,
                 crm_created_at, synced_at
               ) VALUES (
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
               )
               ON CONFLICT (id) DO UPDATE SET
                 transaction_code = COALESCE(excluded.transaction_code, lms_transactions.transaction_code),
                 date = COALESCE(excluded.date, lms_transactions.date),
                 total_transaction = COALESCE(excluded.total_transaction, lms_transactions.total_transaction),
                 grand_total_transaction = COALESCE(excluded.grand_total_transaction, lms_transactions.grand_total_transaction),
                 qty = COALESCE(excluded.qty, lms_transactions.qty),
                 customer_download_app = COALESCE(excluded.customer_download_app, lms_transactions.customer_download_app),
                 customer_review_google_maps = COALESCE(excluded.customer_review_google_maps, lms_transactions.customer_review_google_maps),
                 cs_rating = COALESCE(excluded.cs_rating, lms_transactions.cs_rating),
                 cs_comment = COALESCE(excluded.cs_comment, lms_transactions.cs_comment),
                 cs_external_id = COALESCE(excluded.cs_external_id, lms_transactions.cs_external_id),
                 cs_name = COALESCE(excluded.cs_name, lms_transactions.cs_name),
                 cs_email = COALESCE(excluded.cs_email, lms_transactions.cs_email),
                 outlet_external_id = COALESCE(excluded.outlet_external_id, lms_transactions.outlet_external_id),
                 outlet_name = COALESCE(excluded.outlet_name, lms_transactions.outlet_name),
                 customer_external_id = COALESCE(excluded.customer_external_id, lms_transactions.customer_external_id),
                 customer_name = COALESCE(excluded.customer_name, lms_transactions.customer_name),
                 customer_phone_enc = COALESCE(excluded.customer_phone_enc, lms_transactions.customer_phone_enc),
                 customer_phone_mask = COALESCE(excluded.customer_phone_mask, lms_transactions.customer_phone_mask),
                 product_external_id = COALESCE(excluded.product_external_id, lms_transactions.product_external_id),
                 product_name = COALESCE(excluded.product_name, lms_transactions.product_name),
                 product_sku = COALESCE(excluded.product_sku, lms_transactions.product_sku),
                 crm_created_at = COALESCE(excluded.crm_created_at, lms_transactions.crm_created_at),
                 synced_at = excluded.synced_at`,
              [
                t.id,
                t.transaction_code ?? null,
                t.date ?? null,
                Number.isSafeInteger(t.total_transaction) ? t.total_transaction : null,
                Number.isSafeInteger(t.grand_total_transaction) ? t.grand_total_transaction : null,
                Number.isSafeInteger(t.qty) ? t.qty : null,
                dl, rev,
                typeof t.cs_rating === 'number' && Number.isFinite(t.cs_rating)
                  ? t.cs_rating
                  : (typeof t.cs_rating === 'string' && t.cs_rating.trim() !== '' && Number.isFinite(Number(t.cs_rating)) ? Number(t.cs_rating) : null),
                t.cs_comment ?? null,
                t.customer_service?.id !== undefined && t.customer_service?.id !== null ? String(t.customer_service.id) : null,
                t.customer_service?.name ?? null,
                t.customer_service?.email ?? null,
                t.outlet?.id !== undefined && t.outlet?.id !== null ? String(t.outlet.id) : null,
                t.outlet?.name ?? null,
                t.customer?.id !== undefined && t.customer?.id !== null ? String(t.customer.id) : null,
                t.customer?.name ?? null,
                phoneEnc,
                phoneMask,
                t.product?.id !== undefined && t.product?.id !== null ? String(t.product.id) : null,
                t.product?.name ?? null,
                t.product?.sku ?? null,
                t.created_at ?? null,
                now,
              ],
            );
            if (exists) updated++;
            else inserted++;
          }
        });
      },
    });
    return { kind: 'transactions', range_key: rangeKey, pages: res.pages, totalFetched, inserted, updated, syncedAt: now };
  } finally {
    inFlight.delete(lockKey);
  }
}

export async function runLmsSync(input = {}, opts = {}) {
  const kind = String(input.kind || 'all').trim();
  if (kind === 'all') {
    const results = [];
    for (const k of ['dashboard_statistics', 'app_download', 'google_review', 'combined', 'leaderboard']) {
      results.push(await syncLmsSnapshot({ ...input, kind: k }, opts));
    }
    results.push(await syncLmsTransactions(input, opts));
    return { kind: 'all', results };
  }
  if (kind === 'transactions') return syncLmsTransactions(input, opts);
  return syncLmsSnapshot(input, opts);
}
