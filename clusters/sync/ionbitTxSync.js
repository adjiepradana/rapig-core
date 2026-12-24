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
const RESOURCE_BACKFILL = 'transactions_backfill';
const RESOURCE_TARGETS = 'monthly_targets';
const MIN_DATA_YM = '2024-07';
const TARGETS_TTL_MS = 60 * 60 * 1000;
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
  synced_at = excluded.synced_at
WHERE ionbit_transaction_meta.crm_updated_at IS DISTINCT FROM excluded.crm_updated_at
   OR ionbit_transaction_meta.total_transaction IS DISTINCT FROM excluded.total_transaction
   OR ionbit_transaction_meta.grand_total_transaction IS DISTINCT FROM excluded.grand_total_transaction
   OR ionbit_transaction_meta.bonus IS DISTINCT FROM excluded.bonus
   OR ionbit_transaction_meta.cs_rating IS DISTINCT FROM excluded.cs_rating
   OR ionbit_transaction_meta.cs_comment IS DISTINCT FROM excluded.cs_comment
   OR ionbit_transaction_meta.outlet_external_id IS DISTINCT FROM excluded.outlet_external_id
   OR ionbit_transaction_meta.transaction_type_id IS DISTINCT FROM excluded.transaction_type_id`;

let running = false;
let cancelRequested = false;
let liveProgress = null;
const autoBackfill = {
  active: false,
  stopping: false,
  mode: 'manual',
  currentYm: null,
  monthsDone: 0,
  totalNewSession: 0,
  totalExistingSession: 0,
  completedYms: new Set(),
  batchesDone: 0,
  totalRowsSession: 0,
  consecutiveErrors: 0,
  lastError: null,
  restingUntilMs: null,
  maxPages: 50,
  delayMs: 250,
  restMs: 10_000,
  rangeKey: null,
  outletIds: '',
  filter: null,
  timer: null,
};
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function currentYmWib(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', timeZone: 'Asia/Jakarta' }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  return `${y}-${m}`;
}

export function monthDateRange(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    start_date: `${ym}-01`,
    end_date: `${ym}-${String(lastDay).padStart(2, '0')}`,
  };
}

/** Lists months from `currentYmWib()` down to `MIN_DATA_YM` (newest first). */
export function listExpectedMonths(fromYm = MIN_DATA_YM, toYm = currentYmWib()) {
  const [fy, fm] = fromYm.split('-').map(Number);
  const [ty, tm] = toYm.split('-').map(Number);
  const out = [];
  let y = ty;
  let m = tm;
  while (y > fy || (y === fy && m >= fm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m--;
    if (m === 0) { m = 12; y--; }
  }
  return out;
}

function classifyMonthStatus(count, target) {
  if (typeof target === 'number' && Number.isFinite(target)) {
    if (target === 0) return 'full';
    if (count >= target || (count > 0 && count / target >= 0.995)) return 'full';
    if (count > 0) return 'partial';
    return 'empty';
  }
  if (count >= 25_000) return 'full';
  if (count > 0) return 'partial';
  return 'empty';
}

function readCachedTargetsRow(row) {
  const parsed = parseSavedCursor(row?.last_cursor);
  if (!parsed || typeof parsed !== 'object' || !parsed.months || typeof parsed.months !== 'object') return null;
  return {
    fetchedAt: parsed.fetchedAt ?? row?.updated_at ?? null,
    months: parsed.months,
    total: Number(parsed.total ?? 0),
    minYm: parsed.minYm ?? MIN_DATA_YM,
  };
}

async function getMonthCountsMap() {
  const rows = await all(
    `SELECT LEFT(date, 7) AS ym, COUNT(*) AS count, MIN(date) AS min_date, MAX(date) AS max_date
     FROM ionbit_transaction_meta
     WHERE date ~ '^20[2-9][0-9]-[0-1][0-9]'
     GROUP BY 1 ORDER BY 1 DESC LIMIT 60`,
  );
  const map = new Map();
  for (const r of rows) {
    map.set(r.ym, { ym: r.ym, count: Number(r.count), minDate: r.min_date, maxDate: r.max_date });
  }
  return { rows, map };
}

function buildMergedMonths(countMap, targets) {
  const tMonths = targets?.months ?? {};
  const expected = listExpectedMonths(MIN_DATA_YM);
  const seen = new Set(expected);
  const merged = expected.map((ym) => {
    const row = countMap.get(ym);
    const count = row?.count ?? 0;
    const target = typeof tMonths[ym] === 'number' ? tMonths[ym] : null;
    const status = classifyMonthStatus(count, target);
    const percent = target !== null
      ? (target === 0 ? 100 : Math.min(100, Math.round((count / target) * 100)))
      : (status === 'full' ? 100 : null);
    return {
      ym,
      count,
      target,
      percent,
      status,
      minDate: row?.minDate ?? null,
      maxDate: row?.maxDate ?? null,
    };
  });
  for (const [ym, row] of countMap.entries()) {
    if (seen.has(ym)) continue;
    const target = typeof tMonths[ym] === 'number' ? tMonths[ym] : null;
    merged.push({
      ym,
      count: row.count,
      target,
      percent: target ? Math.min(100, Math.round((row.count / target) * 100)) : null,
      status: classifyMonthStatus(row.count, target),
      minDate: row.minDate,
      maxDate: row.maxDate,
    });
  }
  return merged.sort((a, b) => (a.ym < b.ym ? 1 : a.ym > b.ym ? -1 : 0));
}

/**
 * Queries Ionbit's lightweight `per_page=1` metadata per month (Jul 2024..current)
 * so the dashboard can show exact progress (`47.417 / 47.425`) and auto-skip full months.
 * Cached in `sync_state` (`source='ionbit', resource='monthly_targets'`).
 */
export async function fetchIonbitMonthlyTargets({ force = false } = {}) {
  const { configured } = getIonbitConfig();
  if (!configured) throw Object.assign(new Error('IONBIT_API_KEY belum diisi di .env server'), { status: 400 });

  const existingRow = await get('SELECT last_cursor, updated_at FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_TARGETS]);
  const cached = readCachedTargetsRow(existingRow);
  const ageMs = cached?.fetchedAt ? Date.now() - Date.parse(cached.fetchedAt) : Infinity;
  if (!force && cached && Number.isFinite(ageMs) && ageMs < TARGETS_TTL_MS) {
    return cached;
  }

  const expected = listExpectedMonths(MIN_DATA_YM);
  const curYm = currentYmWib();
  const months = { ...(cached?.months ?? {}) };
  const queue = expected.filter((ym) => force || ym === curYm || typeof months[ym] !== 'number');

  const workerCount = Math.min(3, Math.max(1, queue.length));
  let idx = 0;
  async function worker() {
    while (idx < queue.length) {
      const ym = queue[idx++];
      const { start_date, end_date } = monthDateRange(ym);
      try {
        const body = await ionbitGet('/transactions', {
          include_type_6: '1',
          range_date: 'custom',
          start_date,
          end_date,
          per_page: 1,
          page: 1,
        });
        const total = Number(body?.meta?.total ?? body?.pagination?.total ?? 0);
        if (Number.isFinite(total) && total >= 0) months[ym] = total;
      } catch {
        // Keep previous cached count (if any) rather than failing the whole refresh.
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const total = expected.reduce((sum, ym) => sum + (typeof months[ym] === 'number' ? months[ym] : 0), 0);
  const now = nowIso();
  const payload = { fetchedAt: now, minYm: MIN_DATA_YM, total, months };
  await run(
    `INSERT INTO sync_state (source, resource, last_cursor, last_status, last_count, total_synced, updated_at)
     VALUES (?, ?, ?, 'ok', ?, ?, ?)
     ON CONFLICT (source, resource) DO UPDATE SET
       last_cursor = excluded.last_cursor,
       last_status = 'ok',
       last_count = excluded.last_count,
       total_synced = excluded.total_synced,
       updated_at = excluded.updated_at`,
    [SOURCE, RESOURCE_TARGETS, JSON.stringify(payload), expected.length, total, now],
  );
  return payload;
}

function snapshotAutoBackfill() {
  return {
    active: autoBackfill.active,
    stopping: autoBackfill.stopping,
    mode: autoBackfill.mode,
    currentYm: autoBackfill.currentYm,
    monthsDone: autoBackfill.monthsDone,
    batchesDone: autoBackfill.batchesDone,
    totalRowsSession: autoBackfill.totalRowsSession,
    totalNewSession: autoBackfill.totalNewSession,
    totalExistingSession: autoBackfill.totalExistingSession,
    consecutiveErrors: autoBackfill.consecutiveErrors,
    lastError: autoBackfill.lastError,
    restingMs: autoBackfill.active && autoBackfill.restingUntilMs ? Math.max(0, autoBackfill.restingUntilMs - Date.now()) : 0,
    maxPages: autoBackfill.maxPages,
    delayMs: autoBackfill.delayMs,
    restMs: autoBackfill.restMs,
    rangeKey: autoBackfill.rangeKey,
    outletIds: autoBackfill.outletIds,
  };
}

/** Checks optional WIB hour window spec like "22-06" or "00-07". Empty = always allowed. */
export function isWithinHoursWib(spec, now = new Date()) {
  const raw = String(spec ?? '').trim();
  if (!raw) return true;
  const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(raw);
  if (!m) return true;
  const start = Number(m[1]) % 24;
  const end = Number(m[2]) % 24;
  if (start === end) return true;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Jakarta' }).format(now)) % 24;
  return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}

/** One-time safe migration: copies legacy backfill cursor from `transactions` to `transactions_backfill` if not yet migrated. */
async function ensureBackfillCursorMigrated() {
  const bf = await get('SELECT last_cursor FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_BACKFILL]);
  if (bf) return bf.last_cursor ?? null;
  const legacy = await get('SELECT last_cursor, last_status, last_count, last_started_at, last_finished_at, last_error, next_updated_since FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]);
  const cursor = legacy?.last_cursor ?? null;
  if (cursor) {
    const now = nowIso();
    await run(
      `INSERT INTO sync_state (source, resource, last_cursor, last_status, last_count, last_started_at, last_finished_at, last_error, next_updated_since, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source, resource) DO NOTHING`,
      [SOURCE, RESOURCE_BACKFILL, cursor, legacy.last_status ?? 'partial', legacy.last_count ?? 0, legacy.last_started_at ?? null, legacy.last_finished_at ?? null, legacy.last_error ?? null, legacy.next_updated_since ?? null, now],
    );
  }
  return cursor;
}

/** Zero-DB-query progress snapshot for lightweight UI polling. */
export function getIonbitTxProgress() {
  return {
    running,
    cancelRequested,
    autoBackfill: snapshotAutoBackfill(),
    progress: liveProgress
      ? {
          ...liveProgress,
          elapsedMs: running && liveProgress.startedAtMs ? Date.now() - liveProgress.startedAtMs : liveProgress.elapsedMs,
        }
      : null,
  };
}

/** Requests a graceful stop after the current page finishes and its cursor is safely saved. */
export function requestIonbitTxStop() {
  if (!running) return { running: false, cancelRequested: false };
  cancelRequested = true;
  if (liveProgress) liveProgress = { ...liveProgress, cancelRequested: true };
  return { running: true, cancelRequested: true };
}

function clearAutoBackfillTimer() {
  if (autoBackfill.timer) {
    clearTimeout(autoBackfill.timer);
    autoBackfill.timer = null;
  }
  autoBackfill.restingUntilMs = null;
}

function scheduleNextAutoBackfillBatch(delayMs) {
  clearAutoBackfillTimer();
  if (!autoBackfill.active || autoBackfill.stopping) return;
  autoBackfill.restingUntilMs = Date.now() + delayMs;
  autoBackfill.timer = setTimeout(() => {
    autoBackfill.timer = null;
    autoBackfill.restingUntilMs = null;
    runAutoBackfillTick().catch(() => {});
  }, delayMs);
  autoBackfill.timer.unref?.();
}

async function pickNextIncompleteMonth(excludeSet = new Set()) {
  const [targetsRow, { map }] = await Promise.all([
    get('SELECT last_cursor, updated_at FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_TARGETS]),
    getMonthCountsMap(),
  ]);
  const targets = readCachedTargetsRow(targetsRow);
  const merged = buildMergedMonths(map, targets);
  return merged.find((m) => m.ym >= MIN_DATA_YM && m.status !== 'full' && !excludeSet.has(m.ym))?.ym ?? null;
}

async function runAutoBackfillTick() {
  if (!autoBackfill.active || autoBackfill.stopping) {
    autoBackfill.active = false;
    autoBackfill.stopping = false;
    return;
  }
  if (running) {
    scheduleNextAutoBackfillBatch(3_000);
    return;
  }
  try {
    const out = await syncIonbitTransactions(
      { mode: 'backfill', ...autoBackfill.filter, maxPages: autoBackfill.maxPages },
      { delayMs: autoBackfill.delayMs },
    );
    autoBackfill.batchesDone++;
    autoBackfill.totalRowsSession += out.totalFetched ?? 0;
    autoBackfill.totalNewSession += out.totalNew ?? 0;
    autoBackfill.totalExistingSession += out.totalExisting ?? 0;
    autoBackfill.consecutiveErrors = 0;
    autoBackfill.lastError = null;
    autoBackfill.rangeKey = out.rangeKey ?? autoBackfill.rangeKey;
    if (out.cancelled || autoBackfill.stopping) {
      autoBackfill.active = false;
      autoBackfill.stopping = false;
      clearAutoBackfillTimer();
      return;
    }
    if (!out.hasMore) {
      if (autoBackfill.mode === 'smart') {
        if (autoBackfill.currentYm) autoBackfill.completedYms.add(autoBackfill.currentYm);
        autoBackfill.monthsDone++;
        const nextYm = await pickNextIncompleteMonth(autoBackfill.completedYms);
        if (!nextYm) {
          autoBackfill.active = false;
          autoBackfill.stopping = false;
          autoBackfill.currentYm = null;
          clearAutoBackfillTimer();
          return;
        }
        const { start_date, end_date } = monthDateRange(nextYm);
        autoBackfill.currentYm = nextYm;
        autoBackfill.rangeKey = `${start_date}..${end_date}`;
        autoBackfill.filter = { range_date: 'custom', start_date, end_date };
        scheduleNextAutoBackfillBatch(Math.min(3_000, autoBackfill.restMs));
        return;
      }
      if (autoBackfill.mode === 'month') autoBackfill.monthsDone++;
      autoBackfill.active = false;
      autoBackfill.stopping = false;
      clearAutoBackfillTimer();
      return;
    }
    scheduleNextAutoBackfillBatch(autoBackfill.restMs);
  } catch (err) {
    autoBackfill.consecutiveErrors++;
    autoBackfill.lastError = String(err?.message ?? err).slice(0, 300);
    if (autoBackfill.stopping || autoBackfill.consecutiveErrors >= 3) {
      autoBackfill.active = false;
      autoBackfill.stopping = false;
      clearAutoBackfillTimer();
      return;
    }
    const backoffMs = Math.min(60_000, autoBackfill.restMs * autoBackfill.consecutiveErrors);
    scheduleNextAutoBackfillBatch(backoffMs);
  }
}

/**
 * Starts a gentle, self-paced background backfill loop.
 * Modes:
 *  - `{ mode: 'smart' }`: automatically picks & fills incomplete months from newest down to 2024-07, skipping full months!
 *  - `{ ym: '2026-09' }`: pulls just that single month cleanly.
 *  - default / `{ useForm: true }`: resumes saved `transactions_backfill` cursor or uses explicit filter.
 */
export async function startAutoBackfill(input = {}) {
  const { configured } = getIonbitConfig();
  if (!configured) throw Object.assign(new Error('IONBIT_API_KEY belum diisi di .env server'), { status: 400 });
  if (autoBackfill.active) return snapshotAutoBackfill();

  const savedRaw = await ensureBackfillCursorMigrated();
  const saved = parseSavedCursor(savedRaw);
  let mode = 'manual';
  let currentYm = null;
  let filter = { range_date: 'all_time' };
  let rangeKey = 'all_time';
  let outletIds = '';

  if (typeof input.ym === 'string' && /^\d{4}-\d{2}$/.test(input.ym.trim())) {
    mode = 'month';
    currentYm = input.ym.trim();
    const { start_date, end_date } = monthDateRange(currentYm);
    filter = { range_date: 'custom', start_date, end_date, ...(input.restart ? { restart: true } : {}) };
    rangeKey = `${start_date}..${end_date}`;
  } else if (input.mode === 'smart') {
    mode = 'smart';
    // Try refreshing cached Ionbit targets quietly so smart mode knows exact holes before picking a month.
    try { await fetchIonbitMonthlyTargets({ force: false }); } catch { /* fall back to local counts */ }
    // Resume saved single-month cursor first if it matches an incomplete month.
    const completed = new Set();
    let targetYm = null;
    if (saved?.rangeKey && /^\d{4}-\d{2}-01\.\.\d{4}-\d{2}-\d{2}$/.test(saved.rangeKey)) {
      const savedYm = saved.rangeKey.slice(0, 7);
      const { map } = await getMonthCountsMap();
      const targetsRow = await get('SELECT last_cursor, updated_at FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_TARGETS]);
      const targets = readCachedTargetsRow(targetsRow);
      const merged = buildMergedMonths(map, targets);
      const found = merged.find((m) => m.ym === savedYm);
      if (found && found.status !== 'full') targetYm = savedYm;
    }
    if (!targetYm) targetYm = await pickNextIncompleteMonth(completed);
    if (!targetYm) {
      return { ...snapshotAutoBackfill(), active: false, alreadyComplete: true, mode: 'smart' };
    }
    currentYm = targetYm;
    const { start_date, end_date } = monthDateRange(targetYm);
    filter = { range_date: 'custom', start_date, end_date };
    rangeKey = `${start_date}..${end_date}`;
  } else if (input.useForm) {
    filter = {
      range_date: input.range_date || 'all_time',
      ...(input.start_date ? { start_date: input.start_date } : {}),
      ...(input.end_date ? { end_date: input.end_date } : {}),
      ...(input.outlet_ids ? { outlet_ids: input.outlet_ids } : {}),
    };
    rangeKey = filter.start_date && filter.end_date ? `${filter.start_date}..${filter.end_date}` : filter.range_date;
    outletIds = String(input.outlet_ids ?? '').trim();
  } else if (saved?.filterKey) {
    try {
      const fk = JSON.parse(saved.filterKey);
      const rk = String(fk.rangeKey || 'all_time');
      if (rk.includes('..')) {
        const [start_date, end_date] = rk.split('..');
        filter = { range_date: 'custom', start_date, end_date };
      } else {
        filter = { range_date: rk };
      }
      if (fk.outlet_ids) filter.outlet_ids = fk.outlet_ids;
      if (fk.transaction_type_ids) filter.transaction_type_ids = fk.transaction_type_ids;
      rangeKey = rk;
      outletIds = String(fk.outlet_ids ?? '');
    } catch { /* fall back to all_time */ }
  }

  autoBackfill.active = true;
  autoBackfill.stopping = false;
  autoBackfill.mode = mode;
  autoBackfill.currentYm = currentYm;
  autoBackfill.monthsDone = 0;
  autoBackfill.completedYms = new Set();
  autoBackfill.batchesDone = 0;
  autoBackfill.totalRowsSession = 0;
  autoBackfill.totalNewSession = 0;
  autoBackfill.totalExistingSession = 0;
  autoBackfill.consecutiveErrors = 0;
  autoBackfill.lastError = null;
  autoBackfill.maxPages = Math.min(Math.max(parseInt(input.maxPages ?? '50', 10) || 50, 1), 100);
  autoBackfill.delayMs = Math.min(Math.max(parseInt(input.delayMs ?? '250', 10) || 250, 150), 5_000);
  autoBackfill.restMs = Math.min(Math.max(parseInt(input.restMs ?? '10000', 10) || 10_000, 1_000), 120_000);
  autoBackfill.rangeKey = rangeKey;
  autoBackfill.outletIds = outletIds;
  autoBackfill.filter = filter;

  // Kick off immediately in background without blocking the HTTP response.
  setImmediate(() => { runAutoBackfillTick().catch(() => {}); });
  return snapshotAutoBackfill();
}

/** Stops the paced background backfill loop gracefully, preserving the exact saved cursor. */
export function stopAutoBackfill() {
  clearAutoBackfillTimer();
  autoBackfill.stopping = true;
  autoBackfill.active = false;
  if (running) requestIonbitTxStop();
  return snapshotAutoBackfill();
}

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
  await ensureBackfillCursorMigrated();
  const [stateAuto, stateBackfill, stateTargets, cov, monthCounts] = await Promise.all([
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]),
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_BACKFILL]),
    get('SELECT last_cursor, updated_at FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_TARGETS]),
    get(`SELECT MIN(date) FILTER (WHERE date >= '2020-01-01') AS min_date,
                MAX(date) FILTER (WHERE date <= '2030-12-31') AS max_date,
                COUNT(DISTINCT date) AS days_count
         FROM ionbit_transaction_meta WHERE date IS NOT NULL AND date <> ''`),
    getMonthCountsMap(),
  ]);
  const targets = readCachedTargetsRow(stateTargets);
  const byMonth = monthCounts.rows;
  const mergedMonths = buildMergedMonths(monthCounts.map, targets);
  const state = stateBackfill ?? stateAuto;
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(total_transaction), 0) AS total_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id = '42') AS app_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id = '42'), 0) AS app_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id = '45') AS tiktok_shop_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id = '45'), 0) AS tiktok_shop_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id IN ('44', '69')) AS shopee_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id IN ('44', '69')), 0) AS shopee_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id IN ('42', '44', '45', '69')) AS online_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id IN ('42', '44', '45', '69')), 0) AS online_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id = '88') AS event_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id = '88'), 0) AS event_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id = '141') AS admin_sistem_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id = '141'), 0) AS admin_sistem_nominal,
            COUNT(*) FILTER (WHERE outlet_external_id IS NULL OR outlet_external_id NOT IN ('42', '44', '45', '69', '88', '141')) AS offline_count,
            COALESCE(SUM(total_transaction) FILTER (WHERE outlet_external_id IS NULL OR outlet_external_id NOT IN ('42', '44', '45', '69', '88', '141')), 0) AS offline_nominal,
            COUNT(*) FILTER (WHERE transaction_type_id = 6) AS beli_count,
            COUNT(*) FILTER (WHERE transaction_type_id = 1) AS jual_count
     FROM ionbit_transaction_meta`,
  );
  const syncHours = String(process.env.IONBIT_TX_SYNC_HOURS ?? '').trim() || null;
  return {
    configured,
    baseUrl,
    syncEnabled: process.env.IONBIT_TX_SYNC_ENABLED === '1',
    syncRange: process.env.IONBIT_TX_SYNC_RANGE || 'today',
    syncHours,
    running,
    cancelRequested,
    autoBackfill: snapshotAutoBackfill(),
    status: state?.last_status ?? 'never',
    lastCount: state?.last_count ?? 0,
    totalSynced: Number(totals?.total ?? 0),
    totalNominal: Number(totals?.total_nominal ?? 0),
    lastStartedAt: state?.last_started_at ?? null,
    lastFinishedAt: state?.last_finished_at ?? null,
    lastError: state?.last_error ?? null,
    cursor: parseSavedCursor(stateBackfill?.last_cursor),
    coverage: {
      minDate: cov?.min_date ?? null,
      maxDate: cov?.max_date ?? null,
      daysCount: Number(cov?.days_count ?? 0),
      minYm: MIN_DATA_YM,
      targetsFetchedAt: targets?.fetchedAt ?? null,
      remoteTotal: targets?.total ?? null,
      byMonth: byMonth.map((r) => ({ ym: r.ym, count: Number(r.count), minDate: r.min_date, maxDate: r.max_date })),
      months: mergedMonths,
    },
    autoSync: {
      status: stateAuto?.last_status ?? 'never',
      lastCount: stateAuto?.last_count ?? 0,
      lastFinishedAt: stateAuto?.last_finished_at ?? null,
      lastError: stateAuto?.last_error ?? null,
    },
    progress: liveProgress
      ? {
          ...liveProgress,
          elapsedMs: running && liveProgress.startedAtMs ? Date.now() - liveProgress.startedAtMs : liveProgress.elapsedMs,
        }
      : null,
    byChannel: {
      app_rei: Number(totals?.app_count ?? 0),
      tiktok_shop: Number(totals?.tiktok_shop_count ?? 0),
      shopee: Number(totals?.shopee_count ?? 0),
      beli_type_6: Number(totals?.beli_count ?? 0),
      jual_type_1: Number(totals?.jual_count ?? 0),
    },
    countByChannel: {
      total: Number(totals?.total ?? 0),
      app_rei: Number(totals?.app_count ?? 0),
      tiktok_shop: Number(totals?.tiktok_shop_count ?? 0),
      shopee: Number(totals?.shopee_count ?? 0),
      online: Number(totals?.online_count ?? 0),
      offline: Number(totals?.offline_count ?? 0),
      event: Number(totals?.event_count ?? 0),
      admin_sistem: Number(totals?.admin_sistem_count ?? 0),
    },
    nominalByChannel: {
      total: Number(totals?.total_nominal ?? 0),
      app_rei: Number(totals?.app_nominal ?? 0),
      tiktok_shop: Number(totals?.tiktok_shop_nominal ?? 0),
      shopee: Number(totals?.shopee_nominal ?? 0),
      online: Number(totals?.online_nominal ?? 0),
      offline: Number(totals?.offline_nominal ?? 0),
      event: Number(totals?.event_nominal ?? 0),
      admin_sistem: Number(totals?.admin_sistem_nominal ?? 0),
    },
  };
}

export async function resetIonbitTxCursor() {
  await run(
    `UPDATE sync_state SET last_cursor = NULL, next_updated_since = NULL, last_error = NULL, updated_at = ?
     WHERE source = ? AND resource = ?`,
    [nowIso(), SOURCE, RESOURCE_BACKFILL],
  );
  return { reset: true, resource: RESOURCE_BACKFILL };
}

/**
 * Syncs GET /transactions?include_type_6=1 in small, polite, resumable batches.
 * `mode`:
 *  - 'backfill' (default): uses sync_state resource `transactions_backfill`, safe from scheduler overwrites.
 *  - 'auto': uses sync_state resource `transactions` (incremental today/yesterday window).
 */
export async function syncIonbitTransactions(input = {}, opts = {}) {
  if (running) {
    throw Object.assign(new Error('sinkronisasi transaksi Ionbit sedang berjalan'), { status: 409 });
  }
  const mode = input.mode === 'auto' ? 'auto' : 'backfill';
  const resourceKey = mode === 'auto' ? RESOURCE : RESOURCE_BACKFILL;
  running = true;
  cancelRequested = false;
  const startedMs = Date.now();
  const startedAt = nowIso();
  liveProgress = {
    state: 'running',
    mode,
    rangeKey: null,
    startPage: 1,
    currentPage: 0,
    lastPage: null,
    pagesDone: 0,
    pagesTarget: Math.min(Math.max(parseInt(input.maxPages ?? process.env.IONBIT_TX_MAX_PAGES ?? String(DEFAULT_MAX_PAGES), 10) || DEFAULT_MAX_PAGES, 1), 100),
    rowsFetched: 0,
    remoteTotal: null,
    startedAtMs: startedMs,
    elapsedMs: 0,
    avgMsPerPage: null,
    etaMs: null,
    totalEtaMs: null,
    percent: 0,
    hasMore: null,
    cancelled: false,
    cancelRequested: false,
    error: null,
  };
  if (mode === 'backfill') await ensureBackfillCursorMigrated();
  await run(
    `INSERT INTO sync_state (source, resource, last_started_at, last_status, last_error, updated_at)
     VALUES (?, ?, ?, 'running', NULL, ?)
     ON CONFLICT (source, resource) DO UPDATE SET
       last_started_at = excluded.last_started_at,
       last_status = 'running',
       last_error = NULL,
       updated_at = excluded.updated_at`,
    [SOURCE, resourceKey, startedAt, startedAt],
  );
  try {
    const { params, rangeKey, filterKey } = buildFilterKey(input);
    const state = await get('SELECT last_cursor FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, resourceKey]);
    const saved = input.restart ? null : parseSavedCursor(state?.last_cursor);
    const startPage = saved && saved.filterKey === filterKey && Number.isSafeInteger(saved.nextPage) && saved.nextPage >= 1
      ? saved.nextPage
      : 1;

    const perPage = Math.min(Math.max(parseInt(input.perPage ?? '100', 10) || 100, 1), 100);
    const maxPages = Math.min(Math.max(parseInt(input.maxPages ?? process.env.IONBIT_TX_MAX_PAGES ?? String(DEFAULT_MAX_PAGES), 10) || DEFAULT_MAX_PAGES, 1), 100);
    const delayMs = opts.delayMs ?? Math.max(parseInt(process.env.IONBIT_SYNC_DELAY_MS ?? String(DEFAULT_DELAY_MS), 10) || 0, 0);
    const now = nowIso();
    liveProgress = { ...liveProgress, rangeKey, startPage, pagesTarget: maxPages };

    let pagesFetched = 0;
    let totalFetched = 0;
    let totalNew = 0;
    let totalExisting = 0;
    let lastPage = startPage;
    let currentPage = startPage;
    let hasMore = false;
    let nextPage = 1;
    let remoteTotal = null;
    let cancelled = false;

    for (let i = 0; i < maxPages; i++) {
      if (cancelRequested) {
        cancelled = true;
        hasMore = i > 0 ? hasMore : Boolean(saved && saved.filterKey === filterKey);
        if (i === 0) nextPage = startPage;
        break;
      }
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
        const { n: existed } = await get(
          'SELECT COUNT(*) AS n FROM ionbit_transaction_meta WHERE id = ANY(?)',
          [rows.map((r) => r.id)],
        );
        const existedCount = Number(existed ?? 0);
        totalExisting += existedCount;
        totalNew += Math.max(0, rows.length - existedCount);
        await transaction(() => bulkInsert('ionbit_transaction_meta', UPSERT_TYPES, rows, UPSERT_SUFFIX));
      }

      const elapsedMs = Date.now() - startedMs;
      const batchTarget = Math.max(pagesFetched, Math.min(maxPages, Math.max(1, lastPage - startPage + 1)));
      const avgMsPerPage = Math.round(elapsedMs / pagesFetched);
      const etaMs = Math.max(0, batchTarget - pagesFetched) * avgMsPerPage;
      const totalEtaMs = Math.max(0, lastPage - currentPage) * avgMsPerPage;
      liveProgress = {
        ...liveProgress,
        currentPage,
        lastPage,
        pagesDone: pagesFetched,
        pagesTarget: batchTarget,
        rowsFetched: totalFetched,
        rowsNew: totalNew,
        rowsExisting: totalExisting,
        remoteTotal,
        elapsedMs,
        avgMsPerPage,
        etaMs,
        totalEtaMs,
        percent: Math.min(100, Math.round((pagesFetched / batchTarget) * 100)),
      };

      if (!rawRows.length || currentPage >= lastPage) {
        hasMore = false;
        break;
      }
      hasMore = true;
      nextPage = currentPage + 1;

      // Persist progress after every page so a crash, stop, or restart resumes cleanly.
      const prog = JSON.stringify({ filterKey, rangeKey, nextPage, lastPage, remoteTotal });
      await run('UPDATE sync_state SET last_cursor = ?, updated_at = ? WHERE source = ? AND resource = ?',
        [prog, nowIso(), SOURCE, resourceKey]);

      if (cancelRequested) {
        cancelled = true;
        break;
      }
    }

    const { n: totalInDb } = await get('SELECT COUNT(*) AS n FROM ionbit_transaction_meta');
    const finishedAt = nowIso();
    const totalElapsedMs = Date.now() - startedMs;
    const cursorVal = hasMore ? JSON.stringify({ filterKey, rangeKey, nextPage, lastPage, remoteTotal }) : null;
    liveProgress = {
      ...liveProgress,
      state: cancelled ? 'stopped' : 'done',
      currentPage,
      lastPage,
      pagesDone: pagesFetched,
      pagesTarget: Math.max(pagesFetched, 1),
      rowsFetched: totalFetched,
      rowsNew: totalNew,
      rowsExisting: totalExisting,
      remoteTotal,
      elapsedMs: totalElapsedMs,
      etaMs: 0,
      totalEtaMs: hasMore && liveProgress.avgMsPerPage !== null ? Math.max(0, lastPage - currentPage) * liveProgress.avgMsPerPage : 0,
      percent: cancelled ? liveProgress.percent : 100,
      hasMore,
      cancelled,
      cancelRequested: false,
      error: null,
    };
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
      [finishedAt, hasMore ? 'partial' : 'ok', totalFetched, totalInDb, cursorVal, hasMore ? null : finishedAt, finishedAt, SOURCE, resourceKey],
    );
    return {
      resource: resourceKey,
      mode,
      rangeKey,
      startPage,
      lastFetchedPage: currentPage,
      lastPage,
      pagesFetched,
      totalFetched,
      totalNew,
      totalExisting,
      hasMore,
      cancelled,
      nextPage: hasMore ? nextPage : null,
      remoteTotal,
      totalInDb,
      elapsedMs: totalElapsedMs,
      syncedAt: finishedAt,
    };
  } catch (err) {
    const msg = String(err?.message ?? err).slice(0, 500);
    liveProgress = {
      ...liveProgress,
      state: 'error',
      elapsedMs: Date.now() - startedMs,
      etaMs: null,
      cancelRequested: false,
      error: msg,
    };
    await run(
      `UPDATE sync_state SET last_finished_at = ?, last_status = 'error', last_error = ?, updated_at = ?
       WHERE source = ? AND resource = ?`,
      [nowIso(), msg, nowIso(), SOURCE, resourceKey],
    );
    throw err;
  } finally {
    running = false;
    cancelRequested = false;
  }
}

/**
 * Opt-in gentle scheduler (enabled only when IONBIT_TX_SYNC_ENABLED=1).
 * Runs in mode='auto' (`resource='transactions'`) so it never overwrites the manual backfill cursor.
 * Optional IONBIT_TX_SYNC_HOURS (e.g. "22-06" in WIB) limits scheduled runs to off-peak hours.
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
  const hoursSpec = String(process.env.IONBIT_TX_SYNC_HOURS ?? '').trim();
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || running || autoBackfill.active) return;
    if (hoursSpec && !isWithinHoursWib(hoursSpec)) return;
    try { await syncIonbitTransactions({ mode: 'auto', range_date: rangeDate, maxPages, restart: true }, { delayMs }); }
    catch (err) { console.error('[ionbit-tx] scheduled sync failed:', err.message); }
  }, intervalMs);
  timer.unref();
  if (process.env.IONBIT_TX_BACKFILL_AUTO === '1') {
    startAutoBackfill().catch((err) => console.error('[ionbit-tx] auto-backfill start failed:', err.message));
  }
  console.log(`[ionbit-tx] auto-sync scheduler active (range=${rangeDate}, interval=${intervalMs}ms, maxPages=${maxPages}, hours=${hoursSpec || '24h'})`);
  return () => { stopped = true; clearInterval(timer); stopAutoBackfill(); };
}
