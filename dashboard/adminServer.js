// Admin Dashboard & Control Plane (:3000)
//  - static UI (public/index.html, style.css, app.js)
//  - control REST API: policies, API keys, users, audit logs, analytics, cluster data browser
//  - SSE stream /api/events: live telemetry from the Gateway (relayed by the master via IPC)
// Binds to 127.0.0.1 by default; expose it only behind a VPN / reverse proxy.
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get, run, isBadInput, isUnavailable, isUniqueViolation } from '../clusters/dbManager.js';
import { getSecrets } from '../shared/secrets.js';
import { MAX_IMPORT_BYTES } from '../shared/limits.js';
import { signJwt, verifyJwt } from '../shared/jwt.js';
import { verifyPassword, verifyPasswordAsync } from '../shared/passwords.js';
import { loadPolicies, savePolicies, CLUSTERS } from '../shared/policies.js';
import {
  createApiKey, listApiKeys, revokeApiKey, createUser, listUsers, setUserDisabled, setPassword, adminAudit,
} from '../shared/controlStore.js';
import { pullApi, PullError } from './apiPull.js';
import { sessionAlive, revokeSession } from '../shared/sessions.js';
import { SlidingWindowLimiter } from '../gateway/middlewares/rateLimiter.js';
import { loadAssets, respond } from './staticAssets.js';
import { clientIp as resolveIp, proxyTrusted, secureTransport } from '../gateway/middlewares/security.js';

const PORT = Number(process.env.DASHBOARD_PORT || 3000);
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const CLUSTER_BASE = `http://${process.env.CLUSTER_HOST || '127.0.0.1'}:${process.env.CLUSTER_PORT || 9001}`;
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const ISSUER = 'rapig-core-dashboard';
const SESSION_COOKIE = 're_session';
const SESSION_TTL = 8 * 3600;
const CSRF_HEADER = 'x-requested-with';
const STATIC = {
  '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css', '/app.js': 'app.js', '/fonts/fa-menu.woff2': 'fonts/fa-menu.woff2',
};
const CLEAR_DATASETS = ['karyawan', 'nasabah', 'semua']; // keep in sync with clusters/clear.js
const ASSETS = loadAssets(PUBLIC_DIR, STATIC);
const CSP = "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";
const secrets = getSecrets();
const loginLimiter = new SlidingWindowLimiter();

class ApiError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

/* ------------------------------------------------------------------ live state (fed by IPC) */

const sseClients = new Set();
const telemetryHistory = [];   // last 180 snapshots (3 minutes)
const requestLog = [];         // last 300 request lines
const serviceStatus = {};

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(frame);
}

process.on('message', (msg) => {
  switch (msg?.type) {
    case 'telemetry':
      telemetryHistory.push(msg.data);
      if (telemetryHistory.length > 180) telemetryHistory.shift();
      broadcast('telemetry', msg.data);
      break;
    case 'requests':
      requestLog.push(...msg.data);
      if (requestLog.length > 300) requestLog.splice(0, requestLog.length - 300);
      broadcast('requests', msg.data);
      break;
    case 'policy:applied':
      broadcast('policy', { version: msg.version, source: msg.source, appliedAt: new Date().toISOString() });
      break;
    case 'service:status':
      serviceStatus[msg.service] = { status: msg.status, pid: msg.pid, at: new Date().toISOString(), restarts: msg.restarts };
      broadcast('services', serviceStatus);
      break;
    case 'shutdown':
      shutdown();
      break;
  }
});

// Push gold-transaction analytics periodically while someone is watching.
const ANALYTICS_BROADCAST_MS = Math.max(Number(process.env.ANALYTICS_BROADCAST_MS) || 60_000, 15_000);
setInterval(async () => {
  if (!sseClients.size) return;
  try { broadcast('analytics', await clusterFetch('GET', '/internal/analytics/summary')); }
  catch (err) { broadcast('analytics-error', { message: err.message }); }
}, ANALYTICS_BROADCAST_MS).unref();
setInterval(() => { for (const res of sseClients) res.write(': ping\n\n'); }, 15000).unref();
// A live stream must not outlive its session.
setInterval(async () => {
  for (const res of [...sseClients]) {
    const alive = await sessionAlive(res.session).catch(() => true); // database hiccup: check again next round
    if (!alive) { sseClients.delete(res); res.end(); }
  }
}, 2000).unref();

/* ------------------------------------------------------------------ helpers */

async function clusterFetch(method, path, { body, raw, actor = 'dashboard', timeoutMs = 10_000 } = {}) {
  const res = await fetch(CLUSTER_BASE + path, {
    method,
    headers: {
      'x-internal-token': secrets.internalToken,
      'x-actor-id': `dashboard:${actor}`,
      'x-actor-type': 'dashboard',
      'x-actor-role': 'admin',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json?.error?.message ?? `cluster responded ${res.status}`, json?.error?.details);
  return json;
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new ApiError(413, 'body too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, max = 256 * 1024) {
  const buf = await readRaw(req, max);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new ApiError(400, 'invalid JSON'); }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function session(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  let p;
  try { p = verifyJwt(token, secrets.jwtSecret, { issuer: ISSUER }); } catch { return null; }
  return p.role === 'admin' && await sessionAlive(p) ? p : null;
}

const clientIp = (req) => resolveIp(req, proxyTrusted(false));
const cookie = (value, maxAge) =>
  `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${process.env.DASHBOARD_SECURE_COOKIE === '1' ? '; Secure' : ''}`;

/* ------------------------------------------------------------------ import */

const previews = new Map(); // username -> data fetched from an external API, waiting to be committed

async function importBuffer(req, user, buffer, { commit, mapping, target, source }) {
  const params = new URLSearchParams({ commit: commit ? 1 : 0, ...(mapping ? { map: mapping } : {}), ...(target ? { target } : {}) });
  const out = await clusterFetch('POST', `/internal/import?${params}`, { raw: buffer, actor: user.sub, timeoutMs: 300_000 }); // 100 MB takes minutes
  if (commit) {
    const counts = Object.fromEntries(Object.entries(out.clusters).map(([k, v]) => [k, { inserted: v.inserted, updated: v.updated, skipped: v.skipped, failed: v.failed }]));
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'DATA_IMPORT', detail: {
      file: source, target: target || 'auto', sha256: createHash('sha256').update(buffer).digest('hex'), rows: out.totalRows, unclassified: out.unclassified, counts,
    } });
  }
  return out;
}

/* ------------------------------------------------------------------ routes */

async function api(req, res, path, query, user) {
  const seg = path.split('/').filter(Boolean).slice(1); // drop "api"
  const [a, b, c] = seg;
  const M = req.method;

  if (a === 'me' && M === 'GET') return sendJson(res, 200, { username: user.sub, role: user.role, exp: user.exp });

  if (a === 'logout' && M === 'POST') {
    await revokeSession(user);
    return sendJson(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
  }

  // Change own password, or reset another account's. Always needs the current password of who is signed in.
  if (a === 'password' && M === 'POST') {
    if (!loginLimiter.hit(`password:${clientIp(req)}`, { windowMs: 60_000, max: 10 }).allowed) throw new ApiError(429, 'terlalu banyak percobaan, tunggu semenit');
    const { username, current, password } = await readJson(req, 4096);
    const me = await get('SELECT password_hash FROM admin_users WHERE lower(username) = lower(?)', [user.sub]);
    if (!verifyPassword(String(current ?? ''), me?.password_hash)) throw new ApiError(403, 'password Anda saat ini salah');
    const target = String(username || user.sub);
    try { if (!await setPassword(target, password)) throw new ApiError(404, 'user not found'); }
    catch (err) { throw err instanceof ApiError || err.code ? err : new ApiError(422, err.message); }
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'PASSWORD_CHANGE', detail: { username: target } });
    const own = target.toLowerCase() === user.sub.toLowerCase();
    return sendJson(res, 200, { ok: true, signedOut: own }, own ? { 'set-cookie': cookie('', 0) } : {});
  }

  if (a === 'events' && M === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: bootstrap\ndata: ${JSON.stringify({ telemetry: telemetryHistory, requests: requestLog.slice(-100), services: serviceStatus })}\n\n`);
    res.session = user;
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    clusterFetch('GET', '/internal/analytics/summary').then((d) => res.write(`event: analytics\ndata: ${JSON.stringify(d)}\n\n`)).catch(() => {});
    return;
  }

  if (a === 'policies') {
    if (M === 'GET') return sendJson(res, 200, loadPolicies());
    if (M === 'PUT') {
      const body = await readJson(req);
      const current = loadPolicies();
      if (body.version !== current.version) {
        throw new ApiError(409, `policies changed meanwhile (server v${current.version}, yours v${body.version}); reload first`);
      }
      let saved;
      try { saved = savePolicies(body); } catch (err) { throw new ApiError(422, err.message, err.errors); }
      process.send?.({ type: 'policy:update', policies: saved }); // master relays to the Gateway
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'POLICY_UPDATE', detail: { version: saved.version } });
      broadcast('policy', { version: saved.version, source: 'dashboard', savedBy: user.sub });
      return sendJson(res, 200, saved);
    }
  }

  if (a === 'analytics' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/analytics/summary'));

  if (a === 'audit' && M === 'GET') {
    const limit = Math.min(Math.max(parseInt(query.get('limit') ?? '200', 10) || 200, 1), 1000);
    const where = [];
    const params = [];
    for (const col of ['category', 'cluster', 'actor']) {
      const v = query.get(col);
      if (v) { where.push(`${col} = ?`); params.push(v); }
    }
    if (query.get('errors') === '1') where.push('status >= 400');
    const rows = await all(
      `SELECT * FROM audit_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`,
      [...params, limit],
    );
    return sendJson(res, 200, { data: rows });
  }

  if (a === 'keys') {
    if (!b && M === 'GET') return sendJson(res, 200, { data: await listApiKeys() });
    if (!b && M === 'POST') {
      const body = await readJson(req);
      let created;
      try { created = await createApiKey({ label: body.label, cabangToko: body.cabang_toko, scopes: body.scopes }); }
      catch (err) { throw err.code ? err : new ApiError(422, err.message); }
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'API_KEY_CREATE', detail: { keyId: created.keyId, cabang: created.cabangToko, scopes: created.scopes } });
      return sendJson(res, 201, { ...created, notice: 'Store apiKey and hmacSecret now — they are never shown again.' });
    }
    if (b && c === 'revoke' && M === 'POST') {
      const ok = await revokeApiKey(Number(b));
      if (!ok) throw new ApiError(404, 'key not found or already revoked');
      process.send?.({ type: 'apikey:invalidate' });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'API_KEY_REVOKE', detail: { id: Number(b) } });
      return sendJson(res, 200, { ok: true });
    }
  }

  if (a === 'users') {
    if (!b && M === 'GET') return sendJson(res, 200, { data: await listUsers() });
    if (!b && M === 'POST') {
      const body = await readJson(req);
      let created;
      try { created = await createUser(body); } catch (err) {
        if (isUniqueViolation(err)) throw new ApiError(409, 'username already exists');
        throw err.code ? err : new ApiError(422, err.message); // .code: a database error, not bad input
      }
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'USER_CREATE', detail: { username: created.username, role: created.role } });
      return sendJson(res, 201, created);
    }
    if (b && (c === 'disable' || c === 'enable') && M === 'POST') {
      const self = await get('SELECT id FROM admin_users WHERE lower(username) = lower(?)', [user.sub]);
      if (c === 'disable' && Number(b) === self.id) throw new ApiError(422, 'tidak bisa menonaktifkan akun yang sedang dipakai');
      if (!await setUserDisabled(Number(b), c === 'disable')) throw new ApiError(404, 'user not found');
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: `USER_${c.toUpperCase()}`, detail: { id: Number(b) } });
      return sendJson(res, 200, { ok: true });
    }
  }

  // Delete data. Always re-checks the signed-in admin's password and a typed confirmation; never exposed by the gateway.
  if (a === 'data-clear' && !b) {
    const dataset = query.get('dataset') ?? '';
    if (!CLEAR_DATASETS.includes(dataset) && M === 'GET') throw new ApiError(422, `dataset harus salah satu dari ${CLEAR_DATASETS.join(', ')}`);
    if (M === 'GET') { // how many rows would go
      return sendJson(res, 200, await clusterFetch('POST', `/internal/clear?${new URLSearchParams({ dataset, dry: 1 })}`, { actor: user.sub }));
    }
    if (M !== 'POST') throw new ApiError(405, 'method not allowed');
    if (user.role !== 'admin') throw new ApiError(403, 'hanya admin yang boleh menghapus data');
    const body = await readJson(req, 4096);
    if (!CLEAR_DATASETS.includes(body.dataset)) throw new ApiError(422, `dataset harus salah satu dari ${CLEAR_DATASETS.join(', ')}`);
    if (!loginLimiter.hit(`clear:${user.sub}`, { windowMs: 60_000, max: 5 }).allowed) throw new ApiError(429, 'terlalu banyak percobaan, tunggu semenit');
    const me = await get('SELECT password_hash FROM admin_users WHERE lower(username) = lower(?) AND disabled = 0', [user.sub]);
    const passwordOk = await verifyPasswordAsync(String(body.password ?? ''), me?.password_hash);
    const confirmOk = body.confirm === `HAPUS ${String(body.dataset).toUpperCase()}`;
    if (!passwordOk || !confirmOk) {
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'DATA_CLEAR_DENIED', detail: { dataset: body.dataset, reason: passwordOk ? 'confirmation' : 'password' } });
      throw new ApiError(403, passwordOk ? `ketik persis "HAPUS ${String(body.dataset).toUpperCase()}" untuk mengonfirmasi` : 'password salah');
    }
    const backup = body.backup !== false;
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'DATA_CLEAR_START', detail: { dataset: body.dataset, backup } });
    const out = await clusterFetch('POST', `/internal/clear?${new URLSearchParams({ dataset: body.dataset, backup: backup ? 1 : 0 })}`, { actor: user.sub, timeoutMs: 300_000 });
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'DATA_CLEAR', detail: { dataset: body.dataset, deleted: out.deleted, backup: out.backup } });
    return sendJson(res, 200, out);
  }

  // Streaming download: ?dataset=karyawan|nasabah|transaksi|semua&format=csv|json[&sensitive=1]
  if (a === 'export' && !b && M === 'GET') {
    const dataset = query.get('dataset') ?? '';
    const format = query.get('format') === 'json' ? 'json' : 'csv';
    const sensitive = query.get('sensitive') === '1';
    if (dataset === 'semua' && format === 'csv') throw new ApiError(422, 'export semua data hanya dalam format JSON');
    const upstreamPath = `/internal/export-stream?${new URLSearchParams({ dataset, format, sensitive: sensitive ? 1 : 0 })}`;
    const filename = `rapig-core-${dataset}-${new Date().toISOString().slice(0, 10)}.${format}`;
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'DATA_EXPORT', detail: { dataset, format, sensitive, mode: 'stream' } });
    return new Promise((resolve, reject) => {
      const up = http.request(CLUSTER_BASE + upstreamPath, {
        method: 'GET',
        headers: {
          'x-internal-token': secrets.internalToken,
          'x-actor-id': `dashboard:${user.sub}`,
          'x-actor-type': 'dashboard',
          'x-actor-role': 'admin',
        },
        timeout: 600_000,
      }, (upRes) => {
        if (upRes.statusCode !== 200) {
          const chunks = [];
          upRes.on('data', (c) => chunks.push(c));
          upRes.on('end', () => {
            let msg = `cluster responded ${upRes.statusCode}`;
            try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error?.message ?? msg; } catch {}
            reject(new ApiError(upRes.statusCode || 502, msg));
          });
          return;
        }
        res.writeHead(200, {
          'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-accel-buffering': 'no',
        });
        upRes.pipe(res);
        upRes.on('end', resolve);
        upRes.on('error', (err) => { res.destroy(err); resolve(); });
      });
      req.on('close', () => { if (!res.writableEnded) up.destroy(); });
      up.on('timeout', () => { up.destroy(new Error('export stream timeout')); });
      up.on('error', (err) => {
        if (!res.headersSent) reject(new ApiError(502, err.message));
        else { res.destroy(err); resolve(); }
      });
      up.end();
    });
  }

  // Bulk upload of a data file (see parsers.js for the formats); ?commit=1 writes, otherwise preview only.
  if (a === 'import' && !b && M === 'POST') {
    const buffer = await readRaw(req, MAX_IMPORT_BYTES);
    return sendJson(res, 200, await importBuffer(req, user, buffer, {
      commit: query.get('commit') === '1',
      mapping: query.get('map'),
      target: query.get('target') || null,
      source: String(query.get('name') ?? '').slice(0, 200),
    }));
  }

  // Pull from an external API. The preview keeps what it fetched, so commit imports exactly that.
  if (a === 'import-api' && !b && M === 'POST') {
    const { url, headers, path, pageParam, mapping, target, previewId } = await readJson(req, 64 * 1024);
    const map = mapping ? JSON.stringify(mapping) : null;
    const cleanTarget = target ? String(target).trim() : null;
    if (previewId) {
      const kept = previews.get(user.sub);
      if (!kept || kept.id !== previewId) throw new ApiError(410, 'pratinjau kedaluwarsa, tarik ulang');
      previews.delete(user.sub);
      clearTimeout(kept.timer);
      return sendJson(res, 200, await importBuffer(req, user, kept.buffer, { commit: true, mapping: kept.map, target: kept.target, source: kept.source }));
    }
    let pulled;
    try { pulled = await pullApi({ url, headers, path: String(path ?? '').trim(), pageParam: String(pageParam ?? '').trim() }); }
    catch (err) { throw err instanceof PullError ? new ApiError(422, err.message) : err; }
    const out = await importBuffer(req, user, pulled.buffer, { commit: false, mapping: map, target: cleanTarget, source: pulled.source });
    clearTimeout(previews.get(user.sub)?.timer);
    const id = randomUUID();
    const timer = setTimeout(() => previews.delete(user.sub), 15 * 60_000).unref();
    previews.set(user.sub, { id, timer, buffer: pulled.buffer, map, target: cleanTarget, source: pulled.source });
    await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'API_PULL', detail: { source: pulled.source, target: cleanTarget || 'auto', pages: pulled.pages, rows: out.totalRows } });
    return sendJson(res, 200, { ...out, previewId: id, pages: pulled.pages });
  }

  // Ionbit LMS archive control plane (Bagian B).
  if (a === 'lms') {
    if (b === 'status' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/lms/status', { actor: user.sub }));
    if (b === 'sync' && M === 'POST') {
      const body = await readJson(req, 8192);
      const out = await clusterFetch('POST', '/internal/lms/sync', { body, actor: user.sub, timeoutMs: 300_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'LMS_SYNC', detail: { kind: body.kind ?? 'all', range_date: body.range_date ?? 'this_month' } });
      return sendJson(res, 200, out);
    }
  }

  // Ionbit transaction metadata sync control plane (low-load, resumable, include_type_6=1).
  if (a === 'ionbit-tx') {
    if (b === 'status' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/ionbit-tx/status', { actor: user.sub }));
    if (b === 'progress' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/ionbit-tx/progress', { actor: user.sub }));
    if (b === 'stop' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-tx/stop', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_STOP', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'auto-backfill' && c === 'start' && M === 'POST') {
      const body = await readJson(req, 8192);
      const out = await clusterFetch('POST', '/internal/ionbit-tx/auto-backfill/start', { body, actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_AUTO_BACKFILL_START', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'auto-backfill' && c === 'stop' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-tx/auto-backfill/stop', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_AUTO_BACKFILL_STOP', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'targets' && c === 'refresh' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-tx/targets/refresh', { actor: user.sub, timeoutMs: 60_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_TARGETS_REFRESH', detail: { total: out.total, minYm: out.minYm } });
      return sendJson(res, 200, out);
    }
    if (b === 'sync' && M === 'POST') {
      const body = await readJson(req, 8192);
      const out = await clusterFetch('POST', '/internal/ionbit-tx/sync', { body, actor: user.sub, timeoutMs: 300_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_SYNC', detail: { range_date: body.range_date ?? 'this_month', pagesFetched: out.pagesFetched, hasMore: out.hasMore } });
      return sendJson(res, 200, out);
    }
    if (b === 'reset-cursor' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-tx/reset-cursor', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_TX_RESET_CURSOR', detail: out });
      return sendJson(res, 200, out);
    }
  }

  // Ionbit customers sync control plane (GET /customers -> transaction_users, encrypted phone & blind index).
  if (a === 'ionbit-customers') {
    if (b === 'status' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/ionbit-customers/status', { actor: user.sub }));
    if (b === 'progress' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/ionbit-customers/progress', { actor: user.sub }));
    if (b === 'stop' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-customers/stop', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_CUSTOMERS_STOP', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'auto-backfill' && c === 'start' && M === 'POST') {
      const body = await readJson(req, 8192);
      const out = await clusterFetch('POST', '/internal/ionbit-customers/auto-backfill/start', { body, actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_CUSTOMERS_AUTO_BACKFILL_START', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'auto-backfill' && c === 'stop' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-customers/auto-backfill/stop', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_CUSTOMERS_AUTO_BACKFILL_STOP', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'sync' && M === 'POST') {
      const body = await readJson(req, 8192);
      const out = await clusterFetch('POST', '/internal/ionbit-customers/sync', { body, actor: user.sub, timeoutMs: 300_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_CUSTOMERS_SYNC', detail: { mode: out.mode, inserted: out.inserted, updated: out.updated, pagesFetched: out.pagesFetched } });
      return sendJson(res, 200, out);
    }
    if (b === 'reset-cursor' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/ionbit-customers/reset-cursor', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'IONBIT_CUSTOMERS_RESET_CURSOR', detail: out });
      return sendJson(res, 200, out);
    }
  }

  // Official website outlet crawler control plane (rajaemasindonesia.co.id/#lokasi -> 143 stores).
  if (a === 'website-outlets') {
    if (b === 'preview' && M === 'GET') {
      return sendJson(res, 200, await clusterFetch('GET', '/internal/website-outlets/preview', { actor: user.sub, timeoutMs: 45_000 }));
    }
    if (b === 'sync' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/website-outlets/sync', { actor: user.sub, timeoutMs: 45_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'WEBSITE_OUTLETS_SYNC', detail: { totalParsed: out.totalParsed, matchedCount: out.matchedCount } });
      return sendJson(res, 200, out);
    }
  }

  // Frontliner Customer Service sync control plane (API Staff -> karyawan + customer_services).
  if (a === 'staff-cs') {
    if (b === 'status' && M === 'GET') {
      return sendJson(res, 200, await clusterFetch('GET', '/internal/staff-cs/status', { actor: user.sub }));
    }
    if (b === 'sync' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/staff-cs/sync', { actor: user.sub, timeoutMs: 120_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'STAFF_CS_SYNC', detail: { staffFetched: out.staffFetched, totalFrontliner: out.totalFrontliner } });
      return sendJson(res, 200, out);
    }
    if (b === 'sync-local' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/staff-cs/sync-local', { actor: user.sub, timeoutMs: 60_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'STAFF_CS_SYNC_LOCAL', detail: { totalFrontliner: out.totalFrontliner } });
      return sendJson(res, 200, out);
    }
    if (b === 'resign' && c === 'sync' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/staff-cs/resign/sync', { actor: user.sub, timeoutMs: 90_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'STAFF_RESIGN_SYNC', detail: { fetched: out.fetched, inserted: out.inserted, updated: out.updated, overlapAktif: out.overlapAktif } });
      return sendJson(res, 200, out);
    }
    if (b === 'prune-ionbit' && M === 'POST') {
      const out = await clusterFetch('POST', '/internal/staff-cs/prune-ionbit', { actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'STAFF_CS_PRUNE_IONBIT', detail: out });
      return sendJson(res, 200, out);
    }
  }

  // Monitoring CS sync control plane (Fase 1: connection test, sync_state, /branches).
  if (a === 'moncs') {
    if (b === 'status' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/moncs/status', { actor: user.sub }));
    if (b === 'test' && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/moncs/test', { actor: user.sub, timeoutMs: 20_000 }));
    if (b === 'sync' && M === 'POST') {
      const body = await readJson(req, 4096);
      const resource = String(body.resource || 'branches');
      const out = await clusterFetch('POST', '/internal/moncs/sync', { body: { resource }, actor: user.sub, timeoutMs: 300_000 });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'MONCS_SYNC', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'reset-cursor' && M === 'POST') {
      const body = await readJson(req, 4096);
      const resource = String(body.resource || '');
      const out = await clusterFetch('POST', '/internal/moncs/reset-cursor', { body: { resource }, actor: user.sub });
      await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'MONCS_RESET_CURSOR', detail: out });
      return sendJson(res, 200, out);
    }
    if (b === 'cutoffs') {
      if (!c && M === 'GET') return sendJson(res, 200, await clusterFetch('GET', '/internal/moncs/cutoffs', { actor: user.sub }));
      if (!c && M === 'POST') {
        const body = await readJson(req, 4096);
        const out = await clusterFetch('POST', '/internal/moncs/cutoffs', { body, actor: user.sub });
        await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'MONCS_CUTOFF_UPSERT', detail: body });
        return sendJson(res, 200, out);
      }
      if (c && M === 'DELETE') {
        const out = await clusterFetch('DELETE', `/internal/moncs/cutoffs/${encodeURIComponent(c)}`, { actor: user.sub });
        await adminAudit({ actor: user.sub, ip: clientIp(req), action: 'MONCS_CUTOFF_DELETE', detail: { crm_outlet_id: c } });
        return sendJson(res, 200, out);
      }
    }
  }

  // Data browser: /api/data/{cluster}/... -> cluster service (as admin, audited by the cluster)
  if (a === 'data' && CLUSTERS.includes(b)) {
    const rest = seg.slice(2).map(encodeURIComponent).join('/');
    const body = ['POST', 'PUT', 'PATCH'].includes(M) ? await readJson(req) : undefined;
    const out = await clusterFetch(M, `/${b}/${rest}${query.size ? '?' + query : ''}`, { body, actor: user.sub });
    if (M !== 'GET') await adminAudit({ actor: user.sub, ip: clientIp(req), action: `DATA_${M}`, detail: { cluster: b, path: rest } });
    return sendJson(res, M === 'POST' ? 201 : 200, out);
  }

  throw new ApiError(404, 'not found');
}

async function handle(req, res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  if (secureTransport(req)) res.setHeader('strict-transport-security', 'max-age=31536000');
  try {
    const qIdx = req.url.indexOf('?');
    const path = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    const query = new URLSearchParams(qIdx === -1 ? '' : req.url.slice(qIdx + 1));

    if (path === '/healthz') return sendJson(res, 200, { status: 'ok' });
    if (ASSETS.has(path) && (req.method === 'GET' || req.method === 'HEAD')) {
      const r = respond(ASSETS.get(path), req, query);
      res.writeHead(r.status, { ...r.headers, 'content-security-policy': CSP });
      return res.end(req.method === 'HEAD' ? undefined : r.body);
    }
    if (!path.startsWith('/api/')) throw new ApiError(404, 'not found');

    // CSRF: mutating requests must carry a custom header (cannot be set cross-site without CORS).
    if (req.method !== 'GET' && req.headers[CSRF_HEADER] !== 'rapig-core-dashboard') throw new ApiError(403, 'missing CSRF header');

    if (path === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!loginLimiter.hit(`login:${ip}`, { windowMs: 60_000, max: 10 }).allowed) throw new ApiError(429, 'too many login attempts, wait a minute');
      const { username, password } = await readJson(req, 4096);
      if (typeof username === 'string' && !loginLimiter.hit(`loginuser:${username.slice(0, 64).toLowerCase()}`, { windowMs: 60_000, max: 20 }).allowed) {
        throw new ApiError(429, 'too many login attempts, wait a minute');
      }
      const row = typeof username === 'string'
        ? await get('SELECT * FROM admin_users WHERE lower(username) = lower(?) AND disabled = 0', [username]) : undefined;
      const ok = await verifyPasswordAsync(String(password ?? ''), row?.password_hash);
      if (!row || !ok || row.role !== 'admin') {
        await run(`INSERT INTO audit_logs (category, actor, actor_type, ip, method, path, status, detail)
                   VALUES ('auth', ?, 'dashboard', ?, 'POST', '/api/login', 401, 'login failed')`, [String(username ?? ''), ip]);
        throw new ApiError(401, 'invalid credentials');
      }
      await run('UPDATE admin_users SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), row.id]);
      await adminAudit({ actor: row.username, ip, action: 'LOGIN' });
      const token = signJwt({ iss: ISSUER, sub: row.username, sv: row.session_version, role: row.role }, secrets.jwtSecret, { expiresInSec: SESSION_TTL });
      return sendJson(res, 200, { username: row.username, role: row.role }, { 'set-cookie': cookie(token, SESSION_TTL) });
    }

    const user = await session(req);
    if (!user) throw new ApiError(401, 'login required');
    if (req.destroyed) return; // client gone during the lookup
    await api(req, res, path, query, user);
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    if (err instanceof ApiError) return sendJson(res, err.status, { error: err.message, details: err.details });
    if (err?.name === 'TimeoutError') return sendJson(res, 504, { error: 'cluster service timeout' });
    if (err?.cause?.code === 'ECONNREFUSED') return sendJson(res, 502, { error: 'cluster service unavailable' });
    if (isBadInput(err)) return sendJson(res, 422, { error: 'nilai tidak valid' });
    if (isUnavailable(err)) return sendJson(res, 503, { error: 'database tidak tersedia, coba lagi' });
    console.error('[dashboard] error:', err);
    sendJson(res, 500, { error: 'internal error' });
  }
}

const server = http.createServer(handle);
server.headersTimeout = 10_000;
server.listen(PORT, HOST, () => {
  console.log(`[dashboard] control plane on http://${HOST}:${PORT}`);
  process.send?.({ type: 'ready', service: 'dashboard' });
});

function shutdown() {
  for (const res of sseClients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
