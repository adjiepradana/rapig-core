// Public API Gateway (:8080) — the single entry point for branch apps, customer apps and
// internal systems. Pipeline per request:
//   IP whitelist -> operating hours -> global rate limit -> ingress limit (413)
//   -> authenticate (JWT | API key + HMAC) -> cluster RBAC (403) -> anti-replay nonce
//   -> per-identity rate limit -> reverse proxy to 127.0.0.1:9001 with AbortSignal.timeout (504)
//   -> egress token-bucket throttle -> audit log + telemetry.
import http from 'node:http';
import https from 'node:https';
import { readFileSync, watch } from 'node:fs';
import { dirname, basename } from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream';
import { createGzip, constants as zlib } from 'node:zlib';
import { CLUSTERS, loadPolicies, validatePolicies } from '../shared/policies.js';
import { POLICIES_PATH, getSecrets } from '../shared/secrets.js';
import { bulkInsert, closeDb, get, isUnavailable } from '../clusters/dbManager.js';
import { Telemetry } from './telemetry.js';
import {
  GatewayError, clientIp, proxyTrusted, secureTransport, ipAllowed, identify, verifySignature, authorizeCluster, consumeNonce, issueToken, touchApiKey, invalidateApiKeyCache,
} from './middlewares/security.js';
import { SlidingWindowLimiter } from './middlewares/rateLimiter.js';
import { checkOperatingHours, upstreamDeadline } from './middlewares/timeControl.js';
import { TokenBucketThrottle, readBodyLimited, PayloadTooLargeError } from './middlewares/bandwidthLimit.js';

const PORT = Number(process.env.GATEWAY_PORT || 8080);
// Without TLS, credentials and customer data would cross the network in clear text: stay local.
const HAS_TLS = Boolean(process.env.TLS_KEY_PATH && process.env.TLS_CERT_PATH);
const HOST = process.env.GATEWAY_HOST || (HAS_TLS ? '0.0.0.0' : '127.0.0.1');
const UPSTREAM = { host: process.env.CLUSTER_HOST || '127.0.0.1', port: Number(process.env.CLUSTER_PORT || 9001) };
const ROUTE_RE = /^\/api\/(karyawan|transactions|outlets|customer_services|monitoring_cs|products|lms)(\/[^?#]*)?$/;
const COMPAT_V1_RE = /^\/api\/v1\/(outlets|customer-services)$/;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'content-length']);
const STRIP_TO_UPSTREAM = new Set(['authorization', 'x-api-key', 'x-signature', 'cookie']);

const GZIP_MIN_BYTES = 1024; // smaller bodies fit in one packet anyway
const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const telemetry = new Telemetry();
const ipLimiter = new SlidingWindowLimiter();
const identityLimiter = new SlidingWindowLimiter();
const authLimiter = new SlidingWindowLimiter();
const internalToken = getSecrets().internalToken;

/* ------------------------------------------------------------------ dynamic policies */

let policies = loadPolicies();
const liveThrottles = Object.fromEntries(CLUSTERS.map((c) => [c, new Set()]));

function applyPolicies(next, source) {
  const { ok, errors, value } = validatePolicies(next);
  if (!ok) { console.error(`[gateway] rejected policies from ${source}:`, errors.join('; ')); return false; }
  if (value.version === policies.version && value.updatedAt === policies.updatedAt) return false; // duplicate
  policies = value;
  // Bandwidth changes also apply to downloads already in flight.
  for (const [cluster, set] of Object.entries(liveThrottles)) {
    for (const t of set) t.setRate(policies.clusters[cluster].bandwidthBytesPerSec);
  }
  console.log(`[gateway] policies v${policies.version} applied (via ${source})`);
  process.send?.({ type: 'policy:applied', version: policies.version, source });
  return true;
}

// Path 1: control plane pushes via IPC (process.send from the master).
process.on('message', (msg) => {
  if (msg?.type === 'policy:apply') applyPolicies(msg.policies, 'ipc');
  if (msg?.type === 'apikey:invalidate') invalidateApiKeyCache(msg.keyId ?? null);
  if (msg?.type === 'shutdown') shutdown();
});

// Path 2: fs.watch on the config directory (survives atomic rename-replace of the file).
let watchDebounce;
watch(dirname(POLICIES_PATH), (_event, filename) => {
  if (filename && filename !== basename(POLICIES_PATH)) return;
  clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => {
    try { applyPolicies(loadPolicies(), 'fs.watch'); }
    catch (err) { console.error('[gateway] policies.json reload failed:', err.message); }
  }, 150);
}).unref();

/* ------------------------------------------------------------------ audit log (batched) */

let auditBuffer = [];
function audit(entry) { auditBuffer.push(entry); }
const AUDIT_TYPES = {
  ts: 'text', category: 'text', request_id: 'text', actor: 'text', actor_type: 'text', ip: 'text', cluster: 'text', method: 'text',
  path: 'text', status: 'int', latency_ms: 'float8', bytes_in: 'bigint', bytes_out: 'bigint', detail: 'text',
};
let flushing = null;
/** One flush at a time; a call during a flush waits for it. */
function flushAudit() { return flushing ??= writeAudit().finally(() => { flushing = null; }); }
async function writeAudit() {
  if (!auditBuffer.length) return;
  const rows = auditBuffer;
  auditBuffer = [];
  try {
    await bulkInsert('audit_logs', AUDIT_TYPES, rows.map((r) => ({
      ...r, request_id: r.requestId, actor_type: r.actorType, latency_ms: r.latencyMs, bytes_in: r.bytesIn ?? 0, bytes_out: r.bytesOut ?? 0,
    })));
  } catch (err) {
    console.error('[gateway] audit flush failed:', err.message);
    auditBuffer.unshift(...rows.slice(0, 10_000)); // retry next tick, bounded
  }
}
setInterval(flushAudit, 1000).unref();

/* ------------------------------------------------------------------ helpers */

function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function sendError(res, ctx, err) {
  ctx.rejectedBy ??= err.code;
  ctx.errorCode = err.code;
  sendJson(res, err.status, { error: { code: err.code, message: err.message }, requestId: ctx.requestId }, err.headers);
}

function rateLimit(limiter, key, rule, res, label) {
  const r = limiter.hit(key, rule);
  res.setHeader(`x-ratelimit-${label}-limit`, r.limit);
  res.setHeader(`x-ratelimit-${label}-remaining`, r.remaining);
  if (!r.allowed) {
    throw new GatewayError(429, 'RATE_LIMITED', `rate limit exceeded (${rule.max} req / ${rule.windowMs} ms)`,
      { 'retry-after': Math.ceil(r.retryAfterMs / 1000) });
  }
}

/* ------------------------------------------------------------------ reverse proxy */

function proxy(req, res, ctx, cluster, subPath, search, body, identity, policy) {
  return new Promise((resolve) => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k) || STRIP_TO_UPSTREAM.has(k) || k.startsWith('x-actor-') || k.startsWith('x-internal-')) continue;
      headers[k] = v;
    }
    Object.assign(headers, {
      'content-length': String(body.length),
      'x-request-id': ctx.requestId,
      'x-internal-token': internalToken,
      'x-actor-id': identity.id,
      'x-actor-type': identity.type,
      'x-actor-role': identity.role,
      'x-forwarded-for': ctx.ip,
      'x-forwarded-proto': req.socket.encrypted ? 'https' : 'http',
    });
    if (identity.cabang) headers['x-actor-cabang'] = encodeURIComponent(identity.cabang);

    const deadline = upstreamDeadline(policy.timeoutMs);
    const upstreamStart = performance.now();
    const upReq = http.request({
      ...UPSTREAM, agent: upstreamAgent, method: req.method, path: `/${cluster}${subPath}${search}`, headers, signal: deadline.signal,
    });

    // Client went away before we finished -> stop upstream work.
    res.once('close', () => { if (!res.writableFinished) deadline.cancel(new Error('client closed')); });

    upReq.on('response', (upRes) => {
      deadline.settle();
      ctx.upstreamMs = performance.now() - upstreamStart;
      const out = {};
      for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_BY_HOP.has(k) || k === 'content-length') out[k] = v;
      out['x-upstream-latency-ms'] = ctx.upstreamMs.toFixed(2);
      if (policy.bandwidthBytesPerSec) out['x-bandwidth-limit'] = `${policy.bandwidthBytesPerSec} B/s`;
      // Compress only for clients that ask for it; the egress limit then applies to the bytes on the wire.
      const gzip = Number(upRes.headers['content-length']) >= GZIP_MIN_BYTES && req.method !== 'HEAD'
        && /(^|,)\s*gzip\s*(,|;\s*q=(?!0(\.0*)?\s*(,|$))|$)/i.test(req.headers['accept-encoding'] ?? '');
      if (gzip) {
        delete out['content-length'];
        out['content-encoding'] = 'gzip';
      }
      out.vary = 'accept-encoding';
      res.writeHead(upRes.statusCode, out);

      const throttle = new TokenBucketThrottle(policy.bandwidthBytesPerSec, {
        onBytes: (n) => { ctx.bytesOut += n; telemetry.bytesOut(cluster, n); },
      });
      liveThrottles[cluster].add(throttle);
      const stages = gzip ? [upRes, createGzip({ level: zlib.Z_BEST_SPEED }), throttle, res] : [upRes, throttle, res];
      pipeline(...stages, (err) => {
        liveThrottles[cluster].delete(throttle);
        if (err && !res.destroyed) res.destroy();
        resolve();
      });
    });

    upReq.on('error', (err) => {
      if (deadline.timedOut) {
        sendError(res, ctx, new GatewayError(504, 'UPSTREAM_TIMEOUT', `cluster "${cluster}" did not respond within ${policy.timeoutMs} ms`));
      } else if (res.destroyed || req.destroyed) {
        ctx.clientAborted = true;
      } else {
        console.error(`[gateway] upstream error (${cluster}):`, err.message);
        sendError(res, ctx, new GatewayError(502, 'BAD_GATEWAY', `cluster "${cluster}" unavailable`));
      }
      resolve();
    });

    upReq.end(body);
  });
}

/* ------------------------------------------------------------------ request handler */

async function handle(req, res) {
  const t0 = performance.now();
  const ctx = {
    requestId: randomUUID(), ip: clientIp(req, proxyTrusted(policies.global.trustProxy)), cluster: null, identity: null,
    bytesIn: 0, bytesOut: 0, rejectedBy: null, errorCode: null, upstreamMs: null,
  };
  res.setHeader('x-request-id', ctx.requestId);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-frame-options', 'DENY');
  if (secureTransport(req, policies.global.trustProxy)) res.setHeader('strict-transport-security', 'max-age=31536000');
  telemetry.requestStarted();

  res.once('close', () => {
    const status = res.writableFinished ? res.statusCode : (ctx.clientAborted || !res.headersSent ? 499 : res.statusCode);
    const entry = {
      ts: new Date().toISOString(), requestId: ctx.requestId, ip: ctx.ip, method: req.method,
      path: req.url.length > 300 ? req.url.slice(0, 300) + '…' : req.url,
      cluster: ctx.cluster, status, latencyMs: +(performance.now() - t0).toFixed(2),
      upstreamMs: ctx.upstreamMs !== null ? +ctx.upstreamMs.toFixed(2) : null,
      bytesIn: ctx.bytesIn, bytesOut: ctx.bytesOut, actor: ctx.identity?.id ?? null, actorType: ctx.identity?.type ?? null,
      rejectedBy: ctx.rejectedBy, errorCode: ctx.errorCode,
    };
    telemetry.requestFinished(entry);
    if (ctx.cluster || ctx.isAuth) {
      audit({ ...entry, category: ctx.isAuth ? 'auth' : 'gateway', detail: ctx.errorCode });
    }
  });

  try {
    const qIdx = req.url.indexOf('?');
    const pathname = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    const search = qIdx === -1 ? '' : req.url.slice(qIdx);

    if (pathname === '/health' || pathname === '/healthz') return sendJson(res, 200, { status: 'ok', policiesVersion: policies.version });

    if (pathname === '/auth/token') {
      ctx.isAuth = true;
      if (req.method !== 'POST') throw new GatewayError(405, 'METHOD_NOT_ALLOWED', 'use POST');
      rateLimit(authLimiter, `auth:${ctx.ip}`, { windowMs: 60_000, max: 10 }, res, 'auth');
      const raw = await readBodyLimited(req, { maxBytes: 8 * 1024 });
      ctx.bytesIn = raw.length;
      let creds;
      try { creds = JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new GatewayError(400, 'INVALID_JSON', 'body must be JSON'); }
      // Also throttle per username so a distributed attack on one account is slowed down.
      if (typeof creds.username === 'string') {
        rateLimit(authLimiter, `authuser:${creds.username.slice(0, 64).toLowerCase()}`, { windowMs: 60_000, max: 20 }, res, 'authuser');
      }
      const out = await issueToken(creds.username, creds.password, { ttlSec: 3600 });
      ctx.identity = { id: `user:${creds.username}`, type: 'password' };
      return sendJson(res, 200, out);
    }

    // /api/nasabah is a short alias; it is governed by the "transactions" cluster policy and scope.
    if (COMPAT_V1_RE.test(pathname)) {
      const compatKey = String(process.env.COMPAT_V1_API_KEY || '').trim();
      if (!compatKey) {
        return sendJson(res, 503, { success: false, message: 'compatibility v1 endpoint is disabled (COMPAT_V1_API_KEY not set)' });
      }
      const compatIps = String(process.env.COMPAT_V1_IP_WHITELIST || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (compatIps.length && !ipAllowed(ctx.ip, compatIps)) {
        return sendJson(res, 403, { success: false, message: `IP ${ctx.ip} is not allowed` });
      }
      if (req.method !== 'GET') {
        return sendJson(res, 405, { success: false, message: 'only GET is allowed' });
      }
      const given = String(req.headers['x-api-key'] || '');
      const ok = given && timingSafeEqual(
        createHash('sha256').update(given).digest(),
        createHash('sha256').update(compatKey).digest(),
      );
      if (!ok) return sendJson(res, 401, { success: false, message: 'Invalid API key' });
      rateLimit(ipLimiter, `compat:${ctx.ip}`, policies.global.rateLimit, res, 'ip');
      const resource = pathname.slice('/api/v1/'.length);
      const upRes = await fetch(`http://${UPSTREAM.host}:${UPSTREAM.port}/internal/compat/v1/${resource}${search}`, {
        headers: { 'x-internal-token': internalToken, 'x-request-id': ctx.requestId },
        signal: AbortSignal.timeout(15_000),
      });
      const json = await upRes.json().catch(() => ({ success: false, message: 'upstream error' }));
      if (!upRes.ok) {
        return sendJson(res, upRes.status, { success: false, message: json?.error?.message ?? 'upstream error' });
      }
      return sendJson(res, 200, json);
    }

    const m = ROUTE_RE.exec(
      pathname
        .replace(/^\/api\/nasabah(?=\/|$)/, '/api/transactions/nasabah')
        .replace(/^\/api\/customer-services(?=\/|$)/, '/api/customer_services')
        .replace(/^\/api\/monitoring-cs(?=\/|$)/, '/api/monitoring_cs'),
    );
    if (/^\/api\/(frontoffice|backoffice)(\/|$)/.test(pathname)) {
      throw new GatewayError(410, 'ENDPOINT_MERGED', 'frontoffice and backoffice are one now: use /api/karyawan/employees and /api/karyawan/stats');
    }
    if (!m) throw new GatewayError(404, 'NOT_FOUND', 'unknown route; use /api/{karyawan|transactions|outlets|customer-services|monitoring-cs|products|lms}/...');
    const cluster = m[1];
    const subPath = m[2] ?? '';
    // Reject dot-segments in raw *and* percent-decoded form (WHATWG URL parsers treat %2e%2e as ..)
    // and encoded slashes/backslashes, so a request can never escape into another cluster's route.
    for (const seg of subPath.split('/')) {
      let dec;
      try { dec = decodeURIComponent(seg); } catch { throw new GatewayError(400, 'BAD_PATH', 'malformed percent-encoding'); }
      if (dec === '.' || dec === '..' || /[\/\\\0]/.test(dec)) throw new GatewayError(400, 'BAD_PATH', 'path traversal rejected');
    }
    ctx.cluster = cluster;
    const g = policies.global;
    const policy = policies.clusters[cluster];

    if (!policy.enabled) throw new GatewayError(503, 'CLUSTER_DISABLED', `cluster "${cluster}" is disabled by policy`);

    // 1. network origin
    if (!ipAllowed(ctx.ip, policy.ipWhitelist)) throw new GatewayError(403, 'IP_NOT_ALLOWED', `IP ${ctx.ip} is not whitelisted for "${cluster}"`);

    // 2. time window
    const hours = checkOperatingHours(policy, g.timezone);
    if (!hours.allowed) {
      throw new GatewayError(403, 'OUTSIDE_OPERATING_HOURS',
        `cluster "${cluster}" only accepts requests ${hours.window} ${hours.timeZone} (now ${hours.local})`);
    }

    // 3. coarse per-IP limit before doing any expensive work
    rateLimit(ipLimiter, `ip:${ctx.ip}`, g.rateLimit, res, 'ip');

    // 4. credential check + RBAC BEFORE buffering the body, so anonymous clients cannot make us hold large uploads
    const identity = await identify(req);
    if (req.destroyed) throw Object.assign(new Error('client aborted'), { code: 'ECONNRESET' }); // gone during the lookup
    ctx.identity = identity;
    if (identity.type === 'jwt' && !ipAllowed(ctx.ip, policy.ipWhitelistJwt)) {
      throw new GatewayError(403, 'IP_NOT_ALLOWED', `IP ${ctx.ip} is not whitelisted for signed-in users of "${cluster}"`);
    }
    authorizeCluster(identity, cluster, policy);

    // 5. ingress limit (413) — body is buffered because the HMAC covers it
    let body;
    try {
      body = await readBodyLimited(req, { maxBytes: policy.maxUploadBytes, bytesPerSec: policy.ingressBytesPerSec });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.setHeader('connection', 'close');
        throw new GatewayError(413, 'PAYLOAD_TOO_LARGE', `upload limit for "${cluster}" is ${policy.maxUploadBytes} bytes`);
      }
      throw err;
    }
    ctx.bytesIn = body.length;

    // 6. HMAC over the body, then anti-replay (nonce is only burned by a valid signature)
    verifySignature(identity, req, body);
    delete identity._row;
    if (identity.type === 'apikey' || policy.requireNonce) await consumeNonce(identity.id, req, g.maxClockSkewMs);
    if (identity.keyRowId) touchApiKey(identity.keyRowId);

    // 7. per identity + cluster limit
    rateLimit(identityLimiter, `${identity.id}:${cluster}`, policy.rateLimit, res, 'cluster');

    // 8. forward
    await proxy(req, res, ctx, cluster, subPath, search, body, identity, policy);
  } catch (err) {
    if (err instanceof GatewayError) return sendError(res, ctx, err);
    if (req.destroyed || res.destroyed) { ctx.clientAborted = true; return; }
    if (isUnavailable(err)) {
      console.error('[gateway] database unavailable:', err.message);
      return sendError(res, ctx, new GatewayError(503, 'DB_BUSY', 'database unavailable, retry'));
    }
    console.error('[gateway] unhandled error:', err);
    sendError(res, ctx, new GatewayError(500, 'GATEWAY_ERROR', 'internal gateway error'));
  }
}

/* ------------------------------------------------------------------ server */

const tls = HAS_TLS
  ? { key: readFileSync(process.env.TLS_KEY_PATH), cert: readFileSync(process.env.TLS_CERT_PATH) }
  : null;
const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
server.headersTimeout = 10_000;   // slowloris protection
server.requestTimeout = 60_000;
server.keepAliveTimeout = 15_000;
server.maxHeadersCount = 100;

await get('SELECT versi FROM skema'); // fail fast when main.js has not prepared the database
telemetry.start();
server.listen(PORT, HOST, () => {
  console.log(`[gateway] listening on ${tls ? 'https' : 'http'}://${HOST}:${PORT} (policies v${policies.version})`);
  if (!tls && !['127.0.0.1', '::1', 'localhost'].includes(HOST)) {
    console.warn(`[gateway] WARNING: listening on ${HOST} without TLS — only safe inside a VPN or behind an HTTPS proxy`);
  }
  process.send?.({ type: 'ready', service: 'gateway' });
});

function shutdown() {
  const finish = async () => {
    await flushAudit(); // a flush that was already running
    await flushAudit(); // the rest
    await closeDb().catch(() => {});
    process.exit(0);
  };
  server.close(finish);
  server.closeIdleConnections?.();
  setTimeout(finish, 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
