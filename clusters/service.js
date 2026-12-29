// Internal Data Engine — 127.0.0.1:9001 (never exposed publicly).
// Routes: /karyawan/*, /transactions/*, /internal/analytics/summary, /internal/health
// Only callers holding the shared internal token (the Gateway and the Dashboard) are accepted.
import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { closeDb, get, isBadInput, isUnavailable } from './dbManager.js';
import { getSecrets } from '../shared/secrets.js';
import { MAX_IMPORT_BYTES } from '../shared/limits.js';
import { HttpError } from './handlers/common.js';
import * as karyawan from './handlers/karyawanRepo.js';
import * as transactions from './handlers/transactionRepo.js';
import * as outlets from './handlers/outletsRepo.js';
import * as customer_services from './handlers/customerServicesRepo.js';
import * as monitoring_cs from './handlers/monitoringCsRepo.js';
import * as products from './handlers/productsRepo.js';
import * as lms from './handlers/lmsRepo.js';
import * as compatV1 from './handlers/compatV1Repo.js';
import { getSyncStatus, testMoncsConnection, runMoncsSync, resetSyncCursor, listCutoffs, upsertCutoff, deleteCutoff, startMoncsScheduler } from './sync/moncsSync.js';
import { getLmsStatus, runLmsSync } from './sync/ionbitLmsSync.js';
import { getIonbitTxStatus, getIonbitTxProgress, requestIonbitTxStop, startAutoBackfill, stopAutoBackfill, fetchIonbitMonthlyTargets, syncIonbitTransactions, resetIonbitTxCursor, startIonbitTxScheduler } from './sync/ionbitTxSync.js';
import { getIonbitCustomersStatus, getIonbitCustomersProgress, requestIonbitCustomersStop, startIonbitCustomersBackfill, stopIonbitCustomersBackfill, syncIonbitCustomers, resetIonbitCustomersCursor, startIonbitCustomersScheduler } from './sync/ionbitCustomersSync.js';
import { previewWebsiteOutlets, syncWebsiteOutlets } from './sync/websiteOutletsSync.js';
import { getStaffCsStatus, syncCsFromStaffApi, syncCsFromKaryawan, syncResignFromStaffApi, pruneIonbitCs } from './sync/staffCsSync.js';
import { runImport } from './import/importer.js';
import { exportData, resolveExportDatasets, streamExportCsv, streamExportJson } from './import/exporter.js';
import { clearData } from './clear.js';
import * as nasabah from './handlers/nasabahRepo.js';
import * as ionbitTx from './handlers/ionbitTxRepo.js';

const HOST = process.env.CLUSTER_HOST || '127.0.0.1';
const PORT = Number(process.env.CLUSTER_PORT || 9001);
const MAX_BODY = 2 * 1024 * 1024;
const REPOS = { karyawan, transactions, outlets, customer_services, monitoring_cs, products, lms };

const tokenDigest = createHash('sha256').update(getSecrets().internalToken).digest();
function authorizedInternal(req) {
  const given = req.headers['x-internal-token'];
  if (typeof given !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(given).digest(), tokenDigest);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') { req.resume(); return resolve(undefined); }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'INVALID_JSON', 'request body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'berkas terlalu besar')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, payload, startedAt) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-cluster-latency-ms': (performance.now() - startedAt).toFixed(2),
  });
  res.end(body);
}

function actorFrom(req) {
  return {
    id: String(req.headers['x-actor-id'] || 'unknown'),
    type: String(req.headers['x-actor-type'] || 'unknown'),
    role: String(req.headers['x-actor-role'] || 'none'),
    cabang: req.headers['x-actor-cabang'] ? decodeURIComponent(String(req.headers['x-actor-cabang'])) : null,
  };
}

const ANALYTICS_CACHE_TTL_MS = Math.max(Number(process.env.ANALYTICS_CACHE_TTL_MS ?? 60_000) || 0, 0);
let analyticsCache = { value: null, expiresAt: 0, pending: null };

function invalidateAnalyticsCache() {
  analyticsCache = { value: null, expiresAt: 0, pending: null };
}

async function computeAnalyticsSummary() {
  const [kr, tx] = await Promise.all([karyawan.summary(), transactions.summary()]);
  // Merge the regional figures of employees and customers.
  const wilayah = new Map();
  const slot = (p) => wilayah.get(p) ?? wilayah.set(p, { provinsi: p, karyawan: 0, nasabah: 0, jual: 0, beli: 0, daftar: 0, nominal: 0 }).get(p);
  for (const r of kr.byProvinsi) slot(r.key).karyawan = r.total;
  for (const r of tx.byProvinsi) Object.assign(slot(r.key), { nasabah: r.users, jual: r.jual ?? 0, beli: r.beli ?? 0, daftar: r.daftar ?? 0, nominal: r.nominal ?? 0 });
  return {
    generatedAt: new Date().toISOString(),
    clusters: { karyawan: kr, transactions: tx },
    wilayah: [...wilayah.values()].sort((a, b) => b.nominal - a.nominal || b.karyawan - a.karyawan),
  };
}

async function analyticsSummary() {
  if (ANALYTICS_CACHE_TTL_MS <= 0) return computeAnalyticsSummary();
  const now = Date.now();
  if (analyticsCache.value && now < analyticsCache.expiresAt) return analyticsCache.value;
  if (analyticsCache.pending) return analyticsCache.pending;
  const pending = computeAnalyticsSummary().then((value) => {
    analyticsCache = { value, expiresAt: Date.now() + ANALYTICS_CACHE_TTL_MS, pending: null };
    return value;
  }).catch((err) => {
    if (analyticsCache.pending === pending) analyticsCache = { value: null, expiresAt: 0, pending: null };
    throw err;
  });
  analyticsCache.pending = pending;
  return pending;
}

const server = http.createServer(async (req, res) => {
  const startedAt = performance.now();
  try {
    if (!authorizedInternal(req)) throw new HttpError(401, 'INTERNAL_AUTH', 'missing or invalid internal token');
    // Split the raw path ourselves: new URL() would normalize dot-segments (incl. %2e%2e).
    const qIdx = req.url.indexOf('?');
    const rawPath = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    const url = { searchParams: new URLSearchParams(qIdx === -1 ? '' : req.url.slice(qIdx + 1)) };
    let segments;
    try { segments = rawPath.split('/').filter(Boolean).map(decodeURIComponent); }
    catch { throw new HttpError(400, 'BAD_PATH', 'malformed path'); }
    if (segments.some((s) => s === '.' || s === '..')) throw new HttpError(400, 'BAD_PATH', 'dot segments not allowed');
    const [head, ...rest] = segments;

    if (head === 'internal') {
      if (rest.join('/') === 'health') return send(res, 200, { status: 'ok', pid: process.pid, uptime: process.uptime() }, startedAt);
      if (rest.join('/') === 'analytics/summary' && req.method === 'GET') return send(res, 200, await analyticsSummary(), startedAt);
      if (rest.join('/') === 'export' && req.method === 'GET') {
        return send(res, 200, await exportData(url.searchParams.get('dataset'), { sensitive: url.searchParams.get('sensitive') === '1' }), startedAt);
      }
      if (rest.join('/') === 'export-stream' && req.method === 'GET') {
        const dataset = url.searchParams.get('dataset') ?? '';
        const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
        const sensitive = url.searchParams.get('sensitive') === '1';
        resolveExportDatasets(dataset);
        if (dataset === 'semua' && format === 'csv') throw new HttpError(422, 'INVALID_FORMAT', 'export semua data hanya dalam format JSON');
        let aborted = false;
        res.on('close', () => { if (!res.writableEnded) aborted = true; });
        const writeChunk = (chunk) => new Promise((resolve) => {
          if (aborted || res.destroyed) return resolve();
          if (res.write(chunk)) return resolve();
          res.once('drain', resolve);
        });
        res.writeHead(200, {
          'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        try {
          if (format === 'json') await streamExportJson(dataset, writeChunk, { sensitive, isAborted: () => aborted });
          else await streamExportCsv(dataset, writeChunk, { sensitive, isAborted: () => aborted });
        } catch (err) {
          console.error('[clusters] export-stream error:', err.message);
          res.destroy(err);
          return;
        }
        if (!aborted && !res.destroyed) res.end();
        return;
      }
      if (rest.join('/') === 'clear' && req.method === 'POST') {
        const out = await clearData(url.searchParams.get('dataset'), {
          dryRun: url.searchParams.get('dry') === '1',
          backup: url.searchParams.get('backup') !== '0',
          actor: actorFrom(req),
          requestId: req.headers['x-request-id'] || `clear-${Date.now()}`,
        });
        if (url.searchParams.get('dry') !== '1') {
          invalidateAnalyticsCache();
          monitoring_cs.invalidateCombinedAnalyticsCache();
        }
        return send(res, 200, out, startedAt);
      }
      if (rest.join('/') === 'import' && req.method === 'POST') {
        const buffer = await readRaw(req, MAX_IMPORT_BYTES);
        let mapping = null;
        try { mapping = JSON.parse(url.searchParams.get('map') || 'null'); } catch { throw new HttpError(400, 'INVALID_MAPPING', 'map must be JSON'); }
        const commit = url.searchParams.get('commit') === '1';
        const out = await runImport(buffer, {
          mapping,
          target: url.searchParams.get('target') || null,
          commit,
          actor: actorFrom(req),
          requestId: req.headers['x-request-id'] || `import-${Date.now()}`,
        });
        if (commit) {
          invalidateAnalyticsCache();
          monitoring_cs.invalidateCombinedAnalyticsCache();
        }
        return send(res, 200, out, startedAt);
      }
      if (rest.join('/') === 'moncs/status' && req.method === 'GET') {
        return send(res, 200, await getSyncStatus(), startedAt);
      }
      if (rest.join('/') === 'moncs/test' && req.method === 'GET') {
        return send(res, 200, await testMoncsConnection(), startedAt);
      }
      if (rest.join('/') === 'moncs/sync' && req.method === 'POST') {
        const body = await readJson(req);
        const resource = String(body?.resource || url.searchParams.get('resource') || 'branches');
        const out = await runMoncsSync(resource);
        monitoring_cs.invalidateCombinedAnalyticsCache();
        return send(res, 200, out, startedAt);
      }
      if (rest.join('/') === 'moncs/reset-cursor' && req.method === 'POST') {
        const body = await readJson(req);
        const resource = String(body?.resource || '');
        return send(res, 200, await resetSyncCursor(resource), startedAt);
      }
      if (rest.join('/') === 'moncs/cutoffs' && req.method === 'GET') {
        return send(res, 200, { data: await listCutoffs() }, startedAt);
      }
      if (rest.join('/') === 'moncs/cutoffs' && req.method === 'POST') {
        const body = await readJson(req);
        const out = await upsertCutoff(body || {});
        monitoring_cs.invalidateCombinedAnalyticsCache();
        return send(res, 200, { data: out }, startedAt);
      }
      if (rest[0] === 'compat' && rest[1] === 'v1') {
        return send(res, 200, await compatV1.handle({ method: req.method, segments: rest.slice(2), query: url.searchParams }), startedAt);
      }
      if (rest.join('/') === 'lms/status' && req.method === 'GET') {
        return send(res, 200, await getLmsStatus(), startedAt);
      }
      if (rest.join('/') === 'lms/sync' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await runLmsSync(body || {}), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/status' && req.method === 'GET') {
        return send(res, 200, await getIonbitTxStatus(), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/progress' && req.method === 'GET') {
        return send(res, 200, getIonbitTxProgress(), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/stop' && req.method === 'POST') {
        return send(res, 200, requestIonbitTxStop(), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/auto-backfill/start' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await startAutoBackfill(body || {}), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/auto-backfill/stop' && req.method === 'POST') {
        return send(res, 200, stopAutoBackfill(), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/targets/refresh' && req.method === 'POST') {
        return send(res, 200, await fetchIonbitMonthlyTargets({ force: true }), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/sync' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await syncIonbitTransactions(body || {}), startedAt);
      }
      if (rest.join('/') === 'ionbit-tx/reset-cursor' && req.method === 'POST') {
        return send(res, 200, await resetIonbitTxCursor(), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/status' && req.method === 'GET') {
        return send(res, 200, await getIonbitCustomersStatus(), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/progress' && req.method === 'GET') {
        return send(res, 200, getIonbitCustomersProgress(), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/stop' && req.method === 'POST') {
        return send(res, 200, requestIonbitCustomersStop(), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/auto-backfill/start' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await startIonbitCustomersBackfill(body || {}), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/auto-backfill/stop' && req.method === 'POST') {
        return send(res, 200, stopIonbitCustomersBackfill(), startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/sync' && req.method === 'POST') {
        const body = await readJson(req);
        const out = await syncIonbitCustomers(body || {});
        if (out.inserted > 0) invalidateAnalyticsCache();
        return send(res, 200, out, startedAt);
      }
      if (rest.join('/') === 'ionbit-customers/reset-cursor' && req.method === 'POST') {
        return send(res, 200, await resetIonbitCustomersCursor(), startedAt);
      }
      if (rest.join('/') === 'website-outlets/preview' && req.method === 'GET') {
        return send(res, 200, await previewWebsiteOutlets(), startedAt);
      }
      if (rest.join('/') === 'website-outlets/sync' && req.method === 'POST') {
        return send(res, 200, await syncWebsiteOutlets(), startedAt);
      }
      if (rest.join('/') === 'staff-cs/status' && req.method === 'GET') {
        return send(res, 200, await getStaffCsStatus(), startedAt);
      }
      if (rest.join('/') === 'staff-cs/sync' && req.method === 'POST') {
        const out = await syncCsFromStaffApi({ actor: actorFrom(req) });
        invalidateAnalyticsCache();
        return send(res, 200, out, startedAt);
      }
      if (rest.join('/') === 'staff-cs/sync-local' && req.method === 'POST') {
        return send(res, 200, await syncCsFromKaryawan(), startedAt);
      }
      if (rest.join('/') === 'staff-cs/resign/sync' && req.method === 'POST') {
        return send(res, 200, await syncResignFromStaffApi(), startedAt);
      }
      if (rest.join('/') === 'staff-cs/prune-ionbit' && req.method === 'POST') {
        return send(res, 200, await pruneIonbitCs(), startedAt);
      }
      if (rest[0] === 'moncs' && rest[1] === 'cutoffs' && rest[2] && req.method === 'DELETE') {
        const ok = await deleteCutoff(rest[2]);
        if (!ok) throw new HttpError(404, 'NOT_FOUND', 'cutoff not found');
        monitoring_cs.invalidateCombinedAnalyticsCache();
        return send(res, 200, { deleted: rest[2] }, startedAt);
      }
      throw new HttpError(404, 'NOT_FOUND', 'route not found');
    }
    const isIonbitTx = head === 'transactions' && rest[0] === 'ionbit';
    const repo = isIonbitTx ? ionbitTx : (head === 'transactions' && rest[0] === 'nasabah' ? nasabah : REPOS[head]);
    if (!repo) throw new HttpError(404, 'UNKNOWN_CLUSTER', `unknown cluster "${head}"`);

    const body = await readJson(req);
    const result = await repo.handle({
      method: req.method,
      segments: isIonbitTx ? rest.slice(1) : rest,
      query: url.searchParams,
      body,
      actor: actorFrom(req),
      requestId: req.headers['x-request-id'] || null,
    });
    if (result && typeof result.status === 'number' && 'body' in result) {
      if (req.method !== 'GET' && (head === 'karyawan' || head === 'transactions')) {
        invalidateAnalyticsCache();
        if (head === 'transactions') monitoring_cs.invalidateCombinedAnalyticsCache();
      }
      return send(res, result.status, result.body, startedAt);
    }
    if (req.method !== 'GET' && (head === 'karyawan' || head === 'transactions')) {
      invalidateAnalyticsCache();
      if (head === 'transactions') monitoring_cs.invalidateCombinedAnalyticsCache();
    }
    send(res, 200, result, startedAt);
  } catch (err) {
    if (err instanceof HttpError) {
      return send(res, err.status, { error: { code: err.code, message: err.message, details: err.details } }, startedAt);
    }
    if (isBadInput(err)) return send(res, 400, { error: { code: 'INVALID_VALUE', message: 'a filter or field has an invalid value' } }, startedAt);
    if (isUnavailable(err)) {
      console.error('[clusters] database unavailable:', err.message);
      return send(res, 503, { error: { code: 'DB_BUSY', message: 'database busy, retry' } }, startedAt);
    }
    console.error('[clusters] unhandled error:', err);
    send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'internal error' } }, startedAt);
  }
});

server.keepAliveTimeout = 65_000;
await get('SELECT versi FROM skema'); // fail fast when main.js has not prepared the database
let stopScheduler = () => {};
let stopIonbitTxScheduler = () => {};
let stopIonbitCustomersScheduler = () => {};
server.listen(PORT, HOST, () => {
  console.log(`[clusters] data engine listening on http://${HOST}:${PORT}`);
  stopScheduler = startMoncsScheduler();
  stopIonbitTxScheduler = startIonbitTxScheduler();
  stopIonbitCustomersScheduler = startIonbitCustomersScheduler();
  process.send?.({ type: 'ready', service: 'clusters' });
});

function shutdown() {
  stopScheduler();
  stopIonbitTxScheduler();
  stopIonbitCustomersScheduler();
  server.close(async () => { await closeDb().catch(() => {}); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('message', (m) => { if (m?.type === 'shutdown') shutdown(); });
