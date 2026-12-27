// Low-load, resumable sync worker for Ionbit GET /customers -> transaction_users.
//  - Incremental mode ('auto'): fetches newest pages (order_by=created_at&order_dir=desc) and stops
//    as soon as a full page adds 0 new customers (typically 1-2 requests per cycle).
//  - Backfill mode ('backfill'): politely walks pages in resumable batches (default 50 pages/batch,
//    250 ms between pages, 10 s rest between batches) with cursor persisted in sync_state.
//  - UU PDP safe: phone numbers are normalized, AES-256-GCM encrypted, masked, and deduplicated via
//    HMAC blind index (no_telepon_idx). Never overwrites existing customer names/regions or ledger.
import { all, get, run, transaction } from '../dbManager.js';
import { encrypt, blindIndex, PURPOSE } from '../cryptoVault.js';
import { nowIso } from '../handlers/common.js';
import { insertUsers, addMissingColumns, maskPhone } from '../handlers/transactionRepo.js';
import { getIonbitConfig, ionbitGet } from './ionbitLmsClient.js';
import { isWithinHoursWib } from './ionbitTxSync.js';

const SOURCE = 'ionbit';
const RESOURCE = 'customers';
const RESOURCE_BACKFILL = 'customers_backfill';
const DEFAULT_DELAY_MS = 300;
const DEFAULT_MAX_PAGES = 10;

let running = false;
let cancelRequested = false;
let liveProgress = null;

const autoBackfill = {
  active: false,
  stopping: false,
  batchesDone: 0,
  totalInsertedSession: 0,
  totalUpdatedSession: 0,
  totalExistingSession: 0,
  totalInvalidSession: 0,
  consecutiveErrors: 0,
  lastError: null,
  restingUntilMs: null,
  maxPages: 50,
  delayMs: 250,
  restMs: 10_000,
  timer: null,
};

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** Normalizes Indonesian mobile numbers leniently; returns null when unusable. */
export function tryNormalizeIonbitPhone(raw) {
  if (raw === undefined || raw === null) return null;
  let p = String(raw).replace(/[\s\-().]/g, '');
  if (!p) return null;
  if (p.startsWith('+62')) p = '0' + p.slice(3);
  else if (p.startsWith('62')) p = '0' + p.slice(2);
  else if (/^8\d{8,12}$/.test(p)) p = '0' + p;
  if (!/^08\d{7,12}$/.test(p)) return null;
  return p;
}

function cleanStr(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
}

function extractExtra(c) {
  const out = {};
  if (c?.id !== undefined && c?.id !== null) out.ionbit_customer_id = String(c.id);
  for (const k of ['email', 'gender', 'religion', 'birth_date', 'nik', 'address', 'app_id']) {
    const val = cleanStr(c?.[k]);
    if (val) out[k] = val;
  }
  if (typeof c?.is_google_maps_reviewed === 'boolean') {
    out.is_google_maps_reviewed = c.is_google_maps_reviewed ? 'true' : 'false';
  }
  return out;
}

function parseSavedCursor(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

function snapshotAutoBackfill() {
  return {
    active: autoBackfill.active,
    stopping: autoBackfill.stopping,
    batchesDone: autoBackfill.batchesDone,
    totalInsertedSession: autoBackfill.totalInsertedSession,
    totalUpdatedSession: autoBackfill.totalUpdatedSession,
    totalExistingSession: autoBackfill.totalExistingSession,
    totalInvalidSession: autoBackfill.totalInvalidSession,
    consecutiveErrors: autoBackfill.consecutiveErrors,
    lastError: autoBackfill.lastError,
    restingMs: autoBackfill.active && autoBackfill.restingUntilMs ? Math.max(0, autoBackfill.restingUntilMs - Date.now()) : 0,
    maxPages: autoBackfill.maxPages,
    delayMs: autoBackfill.delayMs,
    restMs: autoBackfill.restMs,
  };
}

/** Zero-DB-query snapshot for lightweight dashboard polling. */
export function getIonbitCustomersProgress() {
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

export function requestIonbitCustomersStop() {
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
    const out = await syncIonbitCustomers(
      { mode: 'backfill', maxPages: autoBackfill.maxPages },
      { delayMs: autoBackfill.delayMs },
    );
    autoBackfill.batchesDone++;
    autoBackfill.totalInsertedSession += out.inserted ?? 0;
    autoBackfill.totalUpdatedSession += out.updated ?? 0;
    autoBackfill.totalExistingSession += out.existing ?? 0;
    autoBackfill.totalInvalidSession += out.skippedInvalidPhone ?? 0;
    autoBackfill.consecutiveErrors = 0;
    autoBackfill.lastError = null;
    if (out.cancelled || !out.hasMore || autoBackfill.stopping) {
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

export async function startIonbitCustomersBackfill(input = {}) {
  const { configured } = getIonbitConfig();
  if (!configured) throw Object.assign(new Error('IONBIT_API_KEY belum diisi di .env server'), { status: 400 });
  if (autoBackfill.active) return snapshotAutoBackfill();

  autoBackfill.active = true;
  autoBackfill.stopping = false;
  autoBackfill.batchesDone = 0;
  autoBackfill.totalInsertedSession = 0;
  autoBackfill.totalUpdatedSession = 0;
  autoBackfill.totalExistingSession = 0;
  autoBackfill.totalInvalidSession = 0;
  autoBackfill.consecutiveErrors = 0;
  autoBackfill.lastError = null;
  autoBackfill.maxPages = Math.min(Math.max(parseInt(input.maxPages ?? '50', 10) || 50, 1), 100);
  autoBackfill.delayMs = Math.min(Math.max(parseInt(input.delayMs ?? '250', 10) || 250, 150), 5_000);
  autoBackfill.restMs = Math.min(Math.max(parseInt(input.restMs ?? '10000', 10) || 10_000, 1_000), 120_000);

  setImmediate(() => { runAutoBackfillTick().catch(() => {}); });
  return snapshotAutoBackfill();
}

export function stopIonbitCustomersBackfill() {
  clearAutoBackfillTimer();
  autoBackfill.stopping = true;
  autoBackfill.active = false;
  if (running) requestIonbitCustomersStop();
  return snapshotAutoBackfill();
}

export async function getIonbitCustomersStatus() {
  const { configured, baseUrl } = getIonbitConfig();
  const [stateAuto, stateBackfill, totalRow] = await Promise.all([
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE]),
    get('SELECT * FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, RESOURCE_BACKFILL]),
    get('SELECT COUNT(*) AS n FROM transaction_users'),
  ]);
  const cursor = parseSavedCursor(stateBackfill?.last_cursor);
  const autoMeta = parseSavedCursor(stateAuto?.last_cursor);
  const remoteTotal = cursor?.remoteTotal ?? autoMeta?.remoteTotal ?? null;
  const syncHours = String(process.env.IONBIT_CUSTOMERS_SYNC_HOURS ?? '').trim() || null;
  const syncIntervalMs = Math.max(Number(process.env.IONBIT_CUSTOMERS_SYNC_INTERVAL_MS) || 60_000, 15_000);
  return {
    configured,
    baseUrl,
    syncEnabled: process.env.IONBIT_CUSTOMERS_SYNC_ENABLED === '1',
    syncIntervalMs,
    syncHours,
    running,
    cancelRequested,
    autoBackfill: snapshotAutoBackfill(),
    totalInDb: Number(totalRow?.n ?? 0),
    remoteTotal: remoteTotal !== null ? Number(remoteTotal) : null,
    status: stateBackfill?.last_status ?? stateAuto?.last_status ?? 'never',
    lastFinishedAt: stateBackfill?.last_finished_at ?? stateAuto?.last_finished_at ?? null,
    lastError: stateBackfill?.last_error ?? stateAuto?.last_error ?? null,
    cursor,
    autoSync: {
      status: stateAuto?.last_status ?? 'never',
      lastCount: Number(stateAuto?.last_count ?? 0),
      lastFinishedAt: stateAuto?.last_finished_at ?? null,
      lastError: stateAuto?.last_error ?? null,
      lastMaxIonbitId: autoMeta?.maxIonbitId ?? null,
    },
    progress: liveProgress
      ? {
          ...liveProgress,
          elapsedMs: running && liveProgress.startedAtMs ? Date.now() - liveProgress.startedAtMs : liveProgress.elapsedMs,
        }
      : null,
  };
}

export async function resetIonbitCustomersCursor() {
  await run(
    `UPDATE sync_state SET last_cursor = NULL, last_error = NULL, updated_at = ?
     WHERE source = ? AND resource = ?`,
    [nowIso(), SOURCE, RESOURCE_BACKFILL],
  );
  return { reset: true, resource: RESOURCE_BACKFILL };
}

/**
 * Syncs GET /customers into transaction_users (deduplicated by no_telepon_idx blind index).
 * `mode`:
 *  - 'auto': incremental newest-first, stops early once a page adds 0 new customers (or hits saved maxIonbitId).
 *  - 'backfill': resumable batch pull using sync_state resource `customers_backfill`.
 */
export async function syncIonbitCustomers(input = {}, opts = {}) {
  if (running) {
    throw Object.assign(new Error('sinkronisasi nasabah Ionbit sedang berjalan'), { status: 409 });
  }
  const { configured } = getIonbitConfig();
  if (!configured) throw Object.assign(new Error('IONBIT_API_KEY belum diisi di .env server'), { status: 400 });

  const mode = input.mode === 'backfill' ? 'backfill' : 'auto';
  const resourceKey = mode === 'auto' ? RESOURCE : RESOURCE_BACKFILL;
  running = true;
  cancelRequested = false;
  const startedMs = Date.now();
  const startedAt = nowIso();
  const perPage = Math.min(Math.max(parseInt(input.perPage ?? '100', 10) || 100, 1), 100);
  const maxPages = Math.min(Math.max(parseInt(input.maxPages ?? process.env.IONBIT_CUSTOMERS_MAX_PAGES ?? String(mode === 'auto' ? 5 : DEFAULT_MAX_PAGES), 10) || DEFAULT_MAX_PAGES, 1), 100);
  const delayMs = opts.delayMs ?? Math.max(parseInt(process.env.IONBIT_SYNC_DELAY_MS ?? String(DEFAULT_DELAY_MS), 10) || 0, 0);

  liveProgress = {
    state: 'running',
    mode,
    startPage: 1,
    currentPage: 0,
    lastPage: null,
    pagesDone: 0,
    pagesTarget: maxPages,
    rowsFetched: 0,
    rowsNew: 0,
    rowsUpdated: 0,
    rowsExisting: 0,
    skippedInvalidPhone: 0,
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
    const state = await get('SELECT last_cursor FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, resourceKey]);
    const saved = input.restart ? null : parseSavedCursor(state?.last_cursor);
    const startPage = mode === 'backfill' && saved && Number.isSafeInteger(saved.nextPage) && saved.nextPage >= 1
      ? saved.nextPage
      : 1;
    const prevMaxIonbitId = mode === 'auto' && Number.isSafeInteger(saved?.maxIonbitId) ? saved.maxIonbitId : null;

    liveProgress = { ...liveProgress, startPage, pagesTarget: maxPages };

    let pagesFetched = 0;
    let totalFetched = 0;
    let inserted = 0;
    let updated = 0;
    let existing = 0;
    let skippedInvalidPhone = 0;
    let lastPage = startPage;
    let currentPage = startPage;
    let hasMore = false;
    let nextPage = 1;
    let remoteTotal = null;
    let cancelled = false;
    let highestSeenId = prevMaxIonbitId ?? 0;

    for (let i = 0; i < maxPages; i++) {
      if (cancelRequested) {
        cancelled = true;
        hasMore = i > 0 ? hasMore : Boolean(mode === 'backfill' && saved);
        if (i === 0) nextPage = startPage;
        break;
      }
      currentPage = startPage + i;
      if (i > 0 && delayMs > 0) await sleep(delayMs);

      const body = await ionbitGet('/customers', {
        order_by: 'created_at',
        order_dir: 'desc',
        per_page: perPage,
        page: currentPage,
      }, opts);
      const rawRows = Array.isArray(body?.data) ? body.data : [];
      pagesFetched++;
      lastPage = Number(body?.meta?.last_page ?? currentPage);
      if (body?.meta?.total !== undefined && body?.meta?.total !== null) {
        remoteTotal = Number(body.meta.total);
      }

      // Normalize & deduplicate within page by HMAC phone blind index.
      const byPhoneIdx = new Map();
      let pageInvalid = 0;
      let pageMaxId = 0;
      let sawPrevKnownId = false;
      for (const c of rawRows) {
        const cid = Number(c?.id);
        if (Number.isSafeInteger(cid)) {
          if (cid > pageMaxId) pageMaxId = cid;
          if (prevMaxIonbitId !== null && cid <= prevMaxIonbitId) sawPrevKnownId = true;
        }
        const nama = cleanStr(c?.name);
        const phone = tryNormalizeIonbitPhone(c?.phone);
        if (!nama || !phone) {
          pageInvalid++;
          continue;
        }
        const phoneIdx = blindIndex(phone, PURPOSE.CUSTOMER_PHONE);
        if (!byPhoneIdx.has(phoneIdx)) {
          byPhoneIdx.set(phoneIdx, {
            nama_user: nama.slice(0, 120),
            phone,
            no_telepon_idx: phoneIdx,
            created_at: cleanStr(c?.created_at),
            extra: extractExtra(c),
          });
        }
      }
      if (pageMaxId > highestSeenId) highestSeenId = pageMaxId;
      totalFetched += rawRows.length;
      skippedInvalidPhone += pageInvalid;

      let pageInserted = 0;
      let pageUpdated = 0;
      let pageExisting = 0;
      const items = [...byPhoneIdx.values()];
      if (items.length) {
        const idxs = items.map((x) => x.no_telepon_idx);
        const now = nowIso();
        await transaction(async () => {
          const found = await all('SELECT id, no_telepon_idx, data_tambahan_enc FROM transaction_users WHERE no_telepon_idx = ANY(?)', [idxs]);
          const foundMap = new Map(found.map((r) => [r.no_telepon_idx, r]));
          const toInsert = [];

          for (const item of items) {
            const match = foundMap.get(item.no_telepon_idx);
            if (match) {
              pageExisting++;
              if (Object.keys(item.extra).length) {
                try {
                  const patched = addMissingColumns(match, item.extra);
                  if (patched) {
                    await run('UPDATE transaction_users SET data_tambahan_enc = ?, updated_at = ? WHERE id = ?', [patched.sealed, now, match.id]);
                    pageUpdated++;
                  }
                } catch { /* skip malformed optional extra column */ }
              }
              continue;
            }
            let encExtra = null;
            try {
              const dummy = addMissingColumns({ data_tambahan_enc: null }, item.extra);
              encExtra = dummy?.sealed ?? null;
            } catch { encExtra = null; }
            toInsert.push({
              nama_user: item.nama_user,
              no_telepon: encrypt(item.phone, PURPOSE.CUSTOMER_PHONE),
              no_telepon_idx: item.no_telepon_idx,
              no_telepon_mask: maskPhone(item.phone),
              status_jual: 0,
              status_beli: 0,
              transaksi_lama: 0,
              provinsi: 'Tidak diketahui',
              kota_kabupaten: 'Tidak diketahui',
              kecamatan: 'Tidak diketahui',
              cabang_toko: null,
              data_tambahan_enc: encExtra,
              created_at: item.created_at ?? now,
              updated_at: now,
            });
          }

          if (toInsert.length) {
            await insertUsers(toInsert);
            pageInserted = toInsert.length;
          }
        }, { ledger: true });
      }

      inserted += pageInserted;
      updated += pageUpdated;
      existing += pageExisting;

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
        rowsNew: inserted,
        rowsUpdated: updated,
        rowsExisting: existing,
        skippedInvalidPhone,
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
      // Incremental auto-sync stops early once we catch up to already-synced records.
      if (mode === 'auto' && pageInserted === 0 && (sawPrevKnownId || pageExisting > 0)) {
        hasMore = false;
        break;
      }

      hasMore = true;
      nextPage = currentPage + 1;

      if (mode === 'backfill') {
        const prog = JSON.stringify({ nextPage, lastPage, remoteTotal });
        await run('UPDATE sync_state SET last_cursor = ?, updated_at = ? WHERE source = ? AND resource = ?', [prog, nowIso(), SOURCE, resourceKey]);
      }

      if (cancelRequested) {
        cancelled = true;
        break;
      }
    }

    const { n: totalInDb } = await get('SELECT COUNT(*) AS n FROM transaction_users');
    const finishedAt = nowIso();
    const totalElapsedMs = Date.now() - startedMs;
    const cursorVal = mode === 'backfill'
      ? (hasMore ? JSON.stringify({ nextPage, lastPage, remoteTotal }) : null)
      : JSON.stringify({ maxIonbitId: highestSeenId || null, remoteTotal });

    liveProgress = {
      ...liveProgress,
      state: cancelled ? 'stopped' : 'done',
      currentPage,
      lastPage,
      pagesDone: pagesFetched,
      pagesTarget: Math.max(pagesFetched, 1),
      rowsFetched: totalFetched,
      rowsNew: inserted,
      rowsUpdated: updated,
      rowsExisting: existing,
      skippedInvalidPhone,
      remoteTotal,
      elapsedMs: totalElapsedMs,
      etaMs: 0,
      totalEtaMs: mode === 'backfill' && hasMore && liveProgress.avgMsPerPage !== null
        ? Math.max(0, lastPage - currentPage) * liveProgress.avgMsPerPage
        : 0,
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
         updated_at = ?
       WHERE source = ? AND resource = ?`,
      [finishedAt, (mode === 'backfill' && hasMore) ? 'partial' : 'ok', inserted, Number(totalInDb ?? 0), cursorVal, finishedAt, SOURCE, resourceKey],
    );

    return {
      resource: resourceKey,
      mode,
      startPage,
      lastFetchedPage: currentPage,
      lastPage,
      pagesFetched,
      totalFetched,
      inserted,
      updated,
      existing,
      skippedInvalidPhone,
      hasMore,
      cancelled,
      nextPage: mode === 'backfill' && hasMore ? nextPage : null,
      remoteTotal,
      totalInDb: Number(totalInDb ?? 0),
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
 * Opt-in fast incremental scheduler (enabled only when IONBIT_CUSTOMERS_SYNC_ENABLED=1).
 * Defaults: every 60s (min 15s), stops early on page 1 when caught up (~1 request/cycle).
 * Never touches the manual backfill cursor.
 */
export function startIonbitCustomersScheduler() {
  if (process.env.IONBIT_CUSTOMERS_SYNC_ENABLED !== '1') return () => {};
  const { configured } = getIonbitConfig();
  if (!configured) {
    console.warn('[ionbit-customers] auto-sync enabled but IONBIT_API_KEY is empty; scheduler not started');
    return () => {};
  }
  const intervalMs = Math.max(Number(process.env.IONBIT_CUSTOMERS_SYNC_INTERVAL_MS) || 60_000, 15_000);
  const maxPages = Math.min(Math.max(parseInt(process.env.IONBIT_CUSTOMERS_SYNC_MAX_PAGES ?? '5', 10) || 5, 1), 20);
  const delayMs = Math.max(parseInt(process.env.IONBIT_CUSTOMERS_DELAY_MS ?? process.env.IONBIT_SYNC_DELAY_MS ?? '200', 10) || 200, 100);
  const hoursSpec = String(process.env.IONBIT_CUSTOMERS_SYNC_HOURS ?? '').trim();
  let stopped = false;

  const tick = async () => {
    if (stopped || running || autoBackfill.active) return;
    if (hoursSpec && !isWithinHoursWib(hoursSpec)) return;
    try { await syncIonbitCustomers({ mode: 'auto', maxPages }, { delayMs }); }
    catch (err) { console.error('[ionbit-customers] scheduled sync failed:', err.message); }
  };

  const bootTimer = setTimeout(tick, 3_000);
  bootTimer.unref();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  if (process.env.IONBIT_CUSTOMERS_BACKFILL_AUTO === '1') {
    startIonbitCustomersBackfill().catch((err) => console.error('[ionbit-customers] auto-backfill start failed:', err.message));
  }
  console.log(`[ionbit-customers] auto-sync scheduler active (interval=${intervalMs}ms, maxPages=${maxPages}, hours=${hoursSpec || '24h'})`);
  return () => { stopped = true; clearTimeout(bootTimer); clearInterval(timer); stopIonbitCustomersBackfill(); };
}
