// Low-load, resumable sync worker for Ionbit GET /transactions?include_type_6=1
// Stores rich metadata in companion table ionbit_transaction_meta without touching append-only gold_transactions.
// Gentle on both Ionbit and local PostgreSQL:
//  - small bounded batches (default maxPages=10, per_page=100)
//  - polite delay between pages (default delayMs=300, override via IONBIT_SYNC_DELAY_MS)
//  - single bulk unnest upsert per page (no N+1 round-trips)
//  - resumable cursor persisted in sync_state (source='ionbit', resource='transactions')
import { all, get, run, bulkInsert, transaction } from '../dbManager.js';
import { encrypt, PURPOSE } from '../cryptoVault.js';
import { nowIso } from '../handlers/common.js';
import { getIonbitConfig, ionbitGet } from './ionbitLmsClient.js';

const SOURCE = 'ionbit';
const RESOURCE = 'transactions';
const DEFAULT_DELAY_MS = 300;
const DEFAULT_MAX_PAGES = 10;

const UPSERT_TYPES = {
  id: 'bigint',
  transaction_code: 'text',
  date: 'text',
  crm_created_at: 'text',
  crm_updated_at: 'text',
  total_transaction: 'bigint',
  grand_total_transaction: 'bigint',
  bonus: 'bigint',
  qty: 'int',
  referral_code: 'text',
  customer_download_app: 'smallint',
  cs_rating: 'numeric',
  cs_comment: 'text',
  description: 'text',
  reason_customer_not_download_app: 'text',
  outlet_external_id: 'text',
  outlet_name: 'text',
  customer_external_id: 'text',
  customer_name: 'text',
  customer_phone_enc: 'text',
  customer_phone_mask: 'text',
  product_external_id: 'text',
  product_name: 'text',
  product_sku: 'text',
  reference_id: 'bigint',
  reference_name: 'text',
  transaction_type_id: 'bigint',
  transaction_type_name: 'text',
  cs_external_id: 'text',
  cs_name: 'text',
  cs_email: 'text',
  synced_at: 'text',
};

const UPSERT_SUFFIX = `ON CONFLICT (id) DO UPDATE SET
  transaction_code = COALESCE(excluded.transaction_code, ionbit_transaction_meta.transaction_code),
  date = COALESCE(excluded.date, ionbit_transaction_meta.date),
  crm_created_at = COALESCE(excluded.crm_created_at, ionbit_transaction_meta.crm_created_at),
  crm_updated_at = COALESCE(excluded.crm_updated_at, ionbit_transaction_meta.crm_updated_at),
  total_transaction = COALESCE(excluded.total_transaction, ionbit_transaction_meta.total_transaction),
  grand_total_transaction = COALESCE(excluded.grand_total_transaction, ionbit_transaction_meta.grand_total_transaction),
  bonus = COALESCE(excluded.bonus, ionbit_transaction_meta.bonus),
  qty = COALESCE(excluded.qty, ionbit_transaction_meta.qty),
  referral_code = COALESCE(excluded.referral_code, ionbit_transaction_meta.referral_code),
  customer_download_app = COALESCE(excluded.customer_download_app, ionbit_transaction_meta.customer_download_app),
  cs_rating = COALESCE(excluded.cs_rating, ionbit_transaction_meta.cs_rating),
  cs_comment = COALESCE(excluded.cs_comment, ionbit_transaction_meta.cs_comment),
  description = COALESCE(excluded.description, ionbit_transaction_meta.description),
  reason_customer_not_download_app = COALESCE(excluded.reason_customer_not_download_app, ionbit_transaction_meta.reason_customer_not_download_app),
  outlet_external_id = COALESCE(excluded.outlet_external_id, ionbit_transaction_meta.outlet_external_id),
  outlet_name = COALESCE(excluded.outlet_name, ionbit_transaction_meta.outlet_name),
  customer_external_id = COALESCE(excluded.customer_external_id, ionbit_transaction_meta.customer_external_id),
  customer_name = COALESCE(excluded.customer_name, ionbit_transaction_meta.customer_name),
  customer_phone_enc = COALESCE(excluded.customer_phone_enc, ionbit_transaction_meta.customer_phone_enc),
  customer_phone_mask = COALESCE(excluded.customer_phone_mask, ionbit_transaction_meta.customer_phone_mask),
  product_external_id = COALESCE(excluded.product_external_id, ionbit_transaction_meta.product_external_id),
  product_name = COALESCE(excluded.product_name, ionbit_transaction_meta.product_name),
  product_sku = COALESCE(excluded.product_sku, ionbit_transaction_meta.product_sku),
  reference_id = COALESCE(excluded.reference_id, ionbit_transaction_meta.reference_id),
  reference_name = COALESCE(excluded.reference_name, ionbit_transaction_meta.reference_name),
  transaction_type_id = COALESCE(excluded.transaction_type_id, ionbit_transaction_meta.transaction_type_id),
  transaction_type_name = COALESCE(excluded.transaction_type_name, ionbit_transaction_meta.transaction_type_name),
  cs_external_id = COALESCE(excluded.cs_external_id, ionbit_transaction_meta.cs_external_id),
  cs_name = COALESCE(excluded.cs_name, ionbit_transaction_meta.cs_name),
  cs_email = COALESCE(excluded.cs_email, ionbit_transaction_meta.cs_email),
  synced_at = excluded.synced_at`;

let running = false;
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function maskPhone(raw) {
  if (!raw) return null;
  const s = String(raw).replace(/[\s\-().]/g, '');
  if (s.length <= 6) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}${'*'.repeat(Math.max(2, s.length - 8))}${s.slice(-4)}`;
}

function asInt(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function asNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function asIdStr(v) {
  return v !== undefined && v !== null && v !== '' ? String(v).trim() : null;
}

function mapRow(t, now) {
  const rawPhone = t.customer?.phone ?? null;
  const dl = typeof t.customer_download_app === 'boolean'
    ? (t.customer_download_app ? 1 : 0)
    : (t.customer_download_app === 1 || t.customer_download_app === '1' ? 1 : (t.customer_download_app === 0 || t.customer_download_app === '0' ? 0 : null));
  return {
    id: t.id,
    transaction_code: t.transaction_code ?? null,
    date: t.date ?? null,
    crm_created_at: t.created_at ?? null,
    crm_updated_at: t.updated_at ?? null,
    total_transaction: asInt(t.total_transaction),
    grand_total_transaction: asInt(t.grand_total_transaction),
    bonus: asInt(t.bonus),
    qty: asInt(t.qty),
    referral_code: t.referral_code ?? null,
    customer_download_app: dl,
    cs_rating: asNum(t.cs_rating),
    cs_comment: t.cs_comment ?? null,
    description: t.description ?? null,
    reason_customer_not_download_app: t.reason_customer_not_download_app ?? null,
    outlet_external_id: asIdStr(t.outlet?.id),
    outlet_name: t.outlet?.name ? String(t.outlet.name).trim() : null,
    customer_external_id: asIdStr(t.customer?.id),
    customer_name: t.customer?.name ?? null,
    customer_phone_enc: rawPhone ? encrypt(String(rawPhone), PURPOSE.CUSTOMER_PHONE) : null,
    customer_phone_mask: maskPhone(rawPhone),
    product_external_id: asIdStr(t.product?.id),
    product_name: t.product?.name ?? null,
    product_sku: t.product?.sku ?? null,
    reference_id: asInt(t.reference?.id),
    reference_name: t.reference?.name ?? null,
    transaction_type_id: asInt(t.transaction_type?.id),
    transaction_type_name: t.transaction_type?.name ?? null,
    cs_external_id: asIdStr(t.customer_service?.id),
    cs_name: t.customer_service?.name ?? null,
    cs_email: t.customer_service?.email ?? null,
    synced_at: now,
  };
}

function buildFilterKey({ range_date = 'this_month', start_date, end_date, outlet_ids, transaction_type_ids } = {}) {
  const params = { include_type_6: '1', order_by: 'created_at', order_dir: 'desc' };
  if (start_date && end_date) {
    params.range_date = 'custom';
    params.start_date = String(start_date).trim();
    params.end_date = String(end_date).trim();
  } else {
    params.range_date = String(range_date || 'this_month').trim();
  }
  if (outlet_ids) params.outlet_ids = String(outlet_ids).trim();
  if (transaction_type_ids) params.transaction_type_ids = String(transaction_type_ids).trim();
  const rangeKey = params.range_date === 'custom' ? `${params.start_date}..${params.end_date}` : params.range_date;
  const filterKey = JSON.stringify({ rangeKey, outlet_ids: params.outlet_ids ?? '', transaction_type_ids: params.transaction_type_ids ?? '' });
  return { params, rangeKey, filterKey };
}

function parseSavedCursor(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

export async function getIonbitTxStatus() {
  const { configured, baseUrl } = getIonbitConfig();
  const state = await get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]);
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE outlet_external_id = '42') AS app_count,
            COUNT(*) FILTER (WHERE outlet_external_id = '45') AS tiktok_shop_count,
            COUNT(*) FILTER (WHERE outlet_external_id IN ('44', '69')) AS shopee_count,
            COUNT(*) FILTER (WHERE transaction_type_id = 6) AS beli_count,
            COUNT(*) FILTER (WHERE transaction_type_id = 1) AS jual_count
     FROM ionbit_transaction_meta`,
  );
  return {
    configured,
    baseUrl,
    syncEnabled: process.env.IONBIT_TX_SYNC_ENABLED === '1',
    running,
    status: state?.last_status ?? 'never',
    lastCount: state?.last_count ?? 0,
    totalSynced: totals?.total ?? 0,
    lastStartedAt: state?.last_started_at ?? null,
    lastFinishedAt: state?.last_finished_at ?? null,
    lastError: state?.last_error ?? null,
    cursor: parseSavedCursor(state?.last_cursor),
    byChannel: {
      app_rei: totals?.app_count ?? 0,
      tiktok_shop: totals?.tiktok_shop_count ?? 0,
      shopee: totals?.shopee_count ?? 0,
      beli_type_6: totals?.beli_count ?? 0,
      jual_type_1: totals?.jual_count ?? 0,
    },
  };
}

export async function resetIonbitTxCursor() {
  await run(
    `UPDATE sync_state SET last_cursor = NULL, next_updated_since = NULL, last_error = NULL, updated_at = ?
     WHERE source = ? AND resource = ?`,
    [nowIso(), SOURCE, RESOURCE],
  );
  return { reset: true };
}

/**
 * Syncs GET /transactions?include_type_6=1 in small, polite, resumable batches.
 * Passing different filter params automatically resets the saved page cursor.
 */
export async function syncIonbitTransactions(input = {}, opts = {}) {
  if (running) {
    throw Object.assign(new Error('sinkronisasi transaksi Ionbit sedang berjalan'), { status: 409 });
  }
  running = true;
  const startedAt = nowIso();
  await run(
    `INSERT INTO sync_state (source, resource, last_started_at, last_status, last_error, updated_at)
     VALUES (?, ?, ?, 'running', NULL, ?)
     ON CONFLICT (source, resource) DO UPDATE SET
       last_started_at = excluded.last_started_at,
       last_status = 'running',
       last_error = NULL,
       updated_at = excluded.updated_at`,
    [SOURCE, RESOURCE, startedAt, startedAt],
  );
  try {
    const { params, rangeKey, filterKey } = buildFilterKey(input);
    const state = await get('SELECT last_cursor FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]);
    const saved = input.restart ? null : parseSavedCursor(state?.last_cursor);
    const startPage = saved && saved.filterKey === filterKey && Number.isSafeInteger(saved.nextPage) && saved.nextPage >= 1
      ? saved.nextPage
      : 1;

    const perPage = Math.min(Math.max(parseInt(input.perPage ?? '100', 10) || 100, 1), 100);
    const maxPages = Math.min(Math.max(parseInt(input.maxPages ?? process.env.IONBIT_TX_MAX_PAGES ?? String(DEFAULT_MAX_PAGES), 10) || DEFAULT_MAX_PAGES, 1), 100);
    const delayMs = opts.delayMs ?? Math.max(parseInt(process.env.IONBIT_SYNC_DELAY_MS ?? String(DEFAULT_DELAY_MS), 10) || 0, 0);
    const now = nowIso();

    let pagesFetched = 0;
    let totalFetched = 0;
    let lastPage = startPage;
    let currentPage = startPage;
    let hasMore = false;
    let nextPage = 1;
    let remoteTotal = null;

    for (let i = 0; i < maxPages; i++) {
      currentPage = startPage + i;
      if (i > 0 && delayMs > 0) await sleep(delayMs);

      const body = await ionbitGet('/transactions', { ...params, per_page: perPage, page: currentPage }, opts);
      const rawRows = Array.isArray(body?.data) ? body.data : [];
      pagesFetched++;
      lastPage = Number(body?.meta?.last_page ?? currentPage);
      remoteTotal = body?.meta?.total ?? remoteTotal;

      // Deduplicate within page so PostgreSQL bulk ON CONFLICT never touches the same ID twice in one statement.
      const dedup = new Map();
      for (const t of rawRows) {
        if (!Number.isSafeInteger(t?.id)) continue;
        dedup.set(t.id, mapRow(t, now));
      }
      const rows = [...dedup.values()];
      totalFetched += rows.length;
      if (rows.length) {
        await transaction(() => bulkInsert('ionbit_transaction_meta', UPSERT_TYPES, rows, UPSERT_SUFFIX));
      }

      if (!rawRows.length || currentPage >= lastPage) {
        hasMore = false;
        break;
      }
      hasMore = true;
      nextPage = currentPage + 1;

      // Persist progress after every page so a crash or restart resumes cleanly.
      const prog = JSON.stringify({ filterKey, rangeKey, nextPage, lastPage, remoteTotal });
      await run('UPDATE sync_state SET last_cursor = ?, updated_at = ? WHERE source = ? AND resource = ?',
        [prog, nowIso(), SOURCE, RESOURCE]);
    }

    const { n: totalInDb } = await get('SELECT COUNT(*) AS n FROM ionbit_transaction_meta');
    const finishedAt = nowIso();
    const cursorVal = hasMore ? JSON.stringify({ filterKey, rangeKey, nextPage, lastPage, remoteTotal }) : null;
    await run(
      `UPDATE sync_state SET
         last_finished_at = ?,
         last_status = ?,
         last_error = NULL,
         last_count = ?,
         total_synced = ?,
         last_cursor = ?,
         next_updated_since = COALESCE(?, next_updated_since),
         updated_at = ?
       WHERE source = ? AND resource = ?`,
      [finishedAt, hasMore ? 'partial' : 'ok', totalFetched, totalInDb, cursorVal, hasMore ? null : finishedAt, finishedAt, SOURCE, RESOURCE],
    );
    return {
      resource: RESOURCE,
      rangeKey,
      startPage,
      lastFetchedPage: currentPage,
      lastPage,
      pagesFetched,
      totalFetched,
      hasMore,
      nextPage: hasMore ? nextPage : null,
      remoteTotal,
      totalInDb,
      syncedAt: finishedAt,
    };
  } catch (err) {
    const msg = String(err?.message ?? err).slice(0, 500);
    await run(
      `UPDATE sync_state SET last_finished_at = ?, last_status = 'error', last_error = ?, updated_at = ?
       WHERE source = ? AND resource = ?`,
      [nowIso(), msg, nowIso(), SOURCE, RESOURCE],
    );
    throw err;
  } finally {
    running = false;
  }
}

/**
 * Opt-in gentle scheduler (enabled only when IONBIT_TX_SYNC_ENABLED=1).
 * Syncs only recent window (default range_date='today', maxPages=5, delayMs=500) to keep server load minimal.
 */
export function startIonbitTxScheduler() {
  if (process.env.IONBIT_TX_SYNC_ENABLED !== '1') return () => {};
  const { configured } = getIonbitConfig();
  if (!configured) {
    console.warn('[ionbit-tx] auto-sync enabled but IONBIT_API_KEY is empty; scheduler not started');
    return () => {};
  }
  const intervalMs = Math.max(Number(process.env.IONBIT_TX_SYNC_INTERVAL_MS) || 900_000, 300_000);
  const rangeDate = process.env.IONBIT_TX_SYNC_RANGE || 'today';
  const maxPages = Math.min(Math.max(parseInt(process.env.IONBIT_TX_SYNC_MAX_PAGES ?? '5', 10) || 5, 1), 20);
  const delayMs = Math.max(parseInt(process.env.IONBIT_SYNC_DELAY_MS ?? '500', 10) || 500, 100);
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || running) return;
    try { await syncIonbitTransactions({ range_date: rangeDate, maxPages, restart: true }, { delayMs }); }
    catch (err) { console.error('[ionbit-tx] scheduled sync failed:', err.message); }
  }, intervalMs);
  timer.unref();
  console.log(`[ionbit-tx] auto-sync scheduler active (range=${rangeDate}, interval=${intervalMs}ms, maxPages=${maxPages})`);
  return () => { stopped = true; clearInterval(timer); };
}
