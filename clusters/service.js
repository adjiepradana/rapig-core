// Internal Multi-Cluster Data Engine — 127.0.0.1:9001 (never exposed publicly).
// Routes: /frontoffice/*, /backoffice/*, /transactions/*, /internal/analytics/summary, /internal/karyawan/*, /internal/health
// Only callers holding the shared internal token (the Gateway and the Dashboard) are accepted.
import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { closeDb, get, isBadInput, isUnavailable } from './dbManager.js';
import { getSecrets } from '../shared/secrets.js';
import { MAX_IMPORT_BYTES } from '../shared/limits.js';
import { HttpError } from './handlers/common.js';
import * as frontoffice from './handlers/frontofficeRepo.js';
import * as backoffice from './handlers/backofficeRepo.js';
import * as karyawan from './handlers/karyawanRepo.js';
import * as transactions from './handlers/transactionRepo.js';
import { runImport } from './import/importer.js';
import { exportData } from './import/exporter.js';
import { clearData } from './clear.js';
import * as nasabah from './handlers/nasabahRepo.js';

const HOST = process.env.CLUSTER_HOST || '127.0.0.1';
const PORT = Number(process.env.CLUSTER_PORT || 9001);
const MAX_BODY = 2 * 1024 * 1024;
const REPOS = { frontoffice, backoffice, transactions };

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

async function analyticsSummary() {
  const fo = await frontoffice.summary();
  const bo = await backoffice.summary();
  const tx = await transactions.summary();
  // Merge regional figures from both clusters that carry provinsi.
  const wilayah = new Map();
  const slot = (p) => wilayah.get(p) ?? wilayah.set(p, { provinsi: p, karyawanFrontoffice: 0, nasabah: 0, jual: 0, beli: 0, daftar: 0, nominal: 0 }).get(p);
  for (const r of fo.byProvinsi) slot(r.key).karyawanFrontoffice = r.total;
  for (const r of tx.byProvinsi) Object.assign(slot(r.key), { nasabah: r.users, jual: r.jual ?? 0, beli: r.beli ?? 0, daftar: r.daftar ?? 0, nominal: r.nominal ?? 0 });
  return {
    generatedAt: new Date().toISOString(),
    clusters: { frontoffice: fo, backoffice: bo, transactions: tx },
    wilayah: [...wilayah.values()].sort((a, b) => b.nominal - a.nominal || b.karyawanFrontoffice - a.karyawanFrontoffice),
  };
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
      if (rest[0] === 'karyawan') {
        return send(res, 200, await karyawan.handle({ method: req.method, segments: rest.slice(1), query: url.searchParams, actor: actorFrom(req) }), startedAt);
      }
      if (rest.join('/') === 'export' && req.method === 'GET') {
        return send(res, 200, await exportData(url.searchParams.get('dataset'), { sensitive: url.searchParams.get('sensitive') === '1' }), startedAt);
      }
      if (rest.join('/') === 'clear' && req.method === 'POST') {
        return send(res, 200, await clearData(url.searchParams.get('dataset'), {
          dryRun: url.searchParams.get('dry') === '1',
          backup: url.searchParams.get('backup') !== '0',
          actor: actorFrom(req),
          requestId: req.headers['x-request-id'] || `clear-${Date.now()}`,
        }), startedAt);
      }
      if (rest.join('/') === 'import' && req.method === 'POST') {
        const buffer = await readRaw(req, MAX_IMPORT_BYTES);
        let mapping = null;
        try { mapping = JSON.parse(url.searchParams.get('map') || 'null'); } catch { throw new HttpError(400, 'INVALID_MAPPING', 'map must be JSON'); }
        return send(res, 200, await runImport(buffer, {
          mapping,
          commit: url.searchParams.get('commit') === '1',
          actor: actorFrom(req),
          requestId: req.headers['x-request-id'] || `import-${Date.now()}`,
        }), startedAt);
      }
      throw new HttpError(404, 'NOT_FOUND', 'route not found');
    }
    const repo = head === 'transactions' && rest[0] === 'nasabah' ? nasabah : REPOS[head];
    if (!repo) throw new HttpError(404, 'UNKNOWN_CLUSTER', `unknown cluster "${head}"`);

    const body = await readJson(req);
    const result = await repo.handle({
      method: req.method,
      segments: rest,
      query: url.searchParams,
      body,
      actor: actorFrom(req),
      requestId: req.headers['x-request-id'] || null,
    });
    if (result && typeof result.status === 'number' && 'body' in result) return send(res, result.status, result.body, startedAt);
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
server.listen(PORT, HOST, () => {
  console.log(`[clusters] data engine listening on http://${HOST}:${PORT}`);
  process.send?.({ type: 'ready', service: 'clusters' });
});

function shutdown() {
  server.close(async () => { await closeDb().catch(() => {}); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('message', (m) => { if (m?.type === 'shutdown') shutdown(); });
