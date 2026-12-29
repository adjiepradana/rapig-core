// Gateway security: client IP & whitelist, API key (+HMAC) and JWT authentication,
// anti-replay nonces, and cluster-scoped RBAC.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { get, run } from '../../clusters/dbManager.js';
import { decrypt, PURPOSE } from '../../clusters/cryptoVault.js';
import { verifyJwt, signJwt } from '../../shared/jwt.js';
import { verifyPasswordAsync } from '../../shared/passwords.js';
import { getSecrets } from '../../shared/secrets.js';
import { sessionAlive } from '../../shared/sessions.js';

export const JWT_ISSUER = 'rapig-core-gateway';

export class GatewayError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest();
const sha256hex = (data) => createHash('sha256').update(data).digest('hex');

/* ---------------------------------------------------------------- client IP / whitelist */

export function normalizeIp(ip) {
  if (!ip) return '';
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

/** RAPIG_TRUST_PROXY (1/0) overrides policies.global.trustProxy so a deployment decides, not an editable file. */
export function proxyTrusted(policyFlag) {
  const v = process.env.RAPIG_TRUST_PROXY;
  return v === undefined || v === '' ? Boolean(policyFlag) : /^(1|true|yes)$/i.test(v);
}

/** True when the client reached us over HTTPS: our own TLS, or a trusted proxy that says so. */
export function secureTransport(req, policyFlag = false) {
  if (req.socket.encrypted) return true;
  // The public site is HTTPS-only; browsers ignore HSTS received over plain http, so forcing it is harmless.
  if (/^(1|true|yes)$/i.test(process.env.RAPIG_HSTS ?? '')) return true;
  return proxyTrusted(policyFlag) && String(req.headers['x-forwarded-proto'] ?? '').split(',').at(-1).trim() === 'https';
}

export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    // The LAST entry is the one our own proxy appended; earlier entries are client-supplied and spoofable.
    if (typeof xff === 'string' && xff) return normalizeIp(xff.split(',').at(-1).trim());
  }
  return normalizeIp(req.socket.remoteAddress);
}

const blockListCache = new Map(); // JSON(list) -> BlockList
function compile(list) {
  const key = JSON.stringify(list);
  let bl = blockListCache.get(key);
  if (bl) return bl;
  bl = new BlockList();
  for (const entry of list) {
    const [addr, bits] = entry.split('/');
    const type = isIP(addr) === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) bl.addAddress(addr, type);
    else bl.addSubnet(addr, Number(bits), type);
  }
  if (blockListCache.size > 32) blockListCache.clear();
  blockListCache.set(key, bl);
  return bl;
}

/** Empty whitelist = allow all. */
export function ipAllowed(ip, whitelist) {
  if (!whitelist?.length) return true;
  const fam = isIP(ip);
  if (!fam) return false;
  return compile(whitelist).check(ip, fam === 6 ? 'ipv6' : 'ipv4');
}

/* ---------------------------------------------------------------- API key + HMAC */

// key format: rek_<keyId>_<secret>
const KEY_RE = /^rek_([A-Za-z0-9]{8,32})_([A-Za-z0-9_-]{20,128})$/;
const DUMMY_HASH = sha256('dummy-key-for-constant-time-path');
const API_KEY_CACHE_TTL_MS = Math.max(Number(process.env.API_KEY_CACHE_TTL_MS) || 30_000, 0);
const API_KEY_CACHE_MAX = 500;
const apiKeyCache = new Map(); // keyId -> { row, expiresAt }

export function invalidateApiKeyCache(keyId = null) {
  if (keyId) apiKeyCache.delete(keyId);
  else apiKeyCache.clear();
}

async function getApiKeyRow(keyId) {
  if (API_KEY_CACHE_TTL_MS > 0) {
    const cached = apiKeyCache.get(keyId);
    if (cached && cached.expiresAt > Date.now()) return cached.row;
    if (cached) apiKeyCache.delete(keyId);
  }
  const row = await get('SELECT * FROM api_keys WHERE key_id = ?', [keyId]);
  if (API_KEY_CACHE_TTL_MS > 0 && row && row.status === 'active') {
    if (apiKeyCache.size >= API_KEY_CACHE_MAX) apiKeyCache.delete(apiKeyCache.keys().next().value);
    apiKeyCache.set(keyId, { row, expiresAt: Date.now() + API_KEY_CACHE_TTL_MS });
  }
  return row;
}

async function lookupApiKey(rawKey) {
  const m = KEY_RE.exec(rawKey);
  const row = m ? await getApiKeyRow(m[1]) : undefined;
  // Always do a constant-time comparison, even for unknown key ids.
  const expected = row ? Buffer.from(row.key_hash, 'hex') : DUMMY_HASH;
  const ok = timingSafeEqual(sha256(rawKey), expected) && row && row.status === 'active';
  return ok ? row : null;
}

export function canonicalString(method, path, timestamp, nonce, bodyBuf) {
  return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256hex(bodyBuf ?? Buffer.alloc(0))}`;
}

function verifyHmac(row, req, body) {
  const sig = req.headers['x-signature'];
  const ts = req.headers['x-timestamp'];
  const nonce = req.headers['x-nonce'];
  if (typeof sig !== 'string' || typeof ts !== 'string' || typeof nonce !== 'string') {
    throw new GatewayError(401, 'SIGNATURE_REQUIRED', 'X-Signature, X-Timestamp and X-Nonce headers are required');
  }
  const secret = decrypt(row.hmac_secret_enc, PURPOSE.API_HMAC_SECRET);
  const expected = createHmac('sha256', secret).update(canonicalString(req.method, req.url, ts, nonce, body)).digest();
  const given = /^[0-9a-f]{64}$/i.test(sig) ? Buffer.from(sig, 'hex') : Buffer.alloc(32);
  if (!timingSafeEqual(given, expected)) throw new GatewayError(401, 'BAD_SIGNATURE', 'HMAC signature mismatch');
}

/* ---------------------------------------------------------------- anti-replay */

let lastPurge = 0;
/**
 * Enforces timestamp freshness and single-use nonces. Nonces are persisted in the database
 * so a gateway restart does not reopen the replay window.
 */
export async function consumeNonce(identityId, req, maxSkewMs) {
  const ts = req.headers['x-timestamp'];
  const nonce = req.headers['x-nonce'];
  if (typeof ts !== 'string' || typeof nonce !== 'string') {
    throw new GatewayError(400, 'NONCE_REQUIRED', 'X-Timestamp and X-Nonce headers are required for this cluster');
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) throw new GatewayError(400, 'BAD_NONCE', 'X-Nonce must be 16-128 url-safe chars');
  const tsMs = Number(ts);
  const now = Date.now();
  if (!Number.isFinite(tsMs) || Math.abs(now - tsMs) > maxSkewMs) {
    throw new GatewayError(401, 'STALE_REQUEST', `X-Timestamp outside allowed skew of ${maxSkewMs} ms`);
  }
  if (now - lastPurge > 60_000) {
    lastPurge = now;
    await run('DELETE FROM used_nonces WHERE expires_at < ?', [now]);
  }
  // One atomic statement: of two simultaneous requests with the same nonce only one can insert it.
  const fresh = await run('INSERT INTO used_nonces (nonce_key, expires_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
    [`${identityId}:${nonce}`, Math.ceil(tsMs + maxSkewMs * 2)]);
  if (!fresh) throw new GatewayError(409, 'REPLAY_DETECTED', 'nonce already used');
}

/* ---------------------------------------------------------------- authentication */

/**
 * Stage 1 (before the body is read): validates the credential itself so anonymous clients cannot make us
 * buffer large uploads. API keys are looked up here; their HMAC is checked in stage 2 once the body exists.
 */
export async function identify(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    let p;
    try { p = verifyJwt(auth.slice(7).trim(), getSecrets().jwtSecret, { issuer: JWT_ISSUER }); }
    catch (err) { throw new GatewayError(401, err.code ?? 'INVALID_TOKEN', err.message, { 'www-authenticate': 'Bearer error="invalid_token"' }); }
    if (!await sessionAlive(p)) throw new GatewayError(401, 'SESSION_REVOKED', 'account disabled or session ended', { 'www-authenticate': 'Bearer error="invalid_token"' });
    return { type: 'jwt', id: `user:${p.sub}`, role: p.role, scopes: Array.isArray(p.scopes) ? p.scopes : [], cabang: null };
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey) {
    const row = await lookupApiKey(apiKey);
    if (!row) throw new GatewayError(401, 'INVALID_API_KEY', 'invalid or revoked API key');
    return {
      type: 'apikey', id: `key:${row.key_id}`, role: 'branch_app', scopes: JSON.parse(row.scopes),
      cabang: row.cabang_toko, keyRowId: row.id, _row: row,
    };
  }
  throw new GatewayError(401, 'UNAUTHENTICATED', 'provide Authorization: Bearer <jwt> or X-API-Key + HMAC signature',
    { 'www-authenticate': 'Bearer realm="rapig-core"' });
}

/** Stage 2 (after the body is read): API keys MUST carry a valid HMAC over method/path/timestamp/nonce/body. */
export function verifySignature(identity, req, body) {
  if (identity.type !== 'apikey') return;
  verifyHmac(identity._row, req, body);
}

/** Convenience: both stages. */
export async function authenticate(req, body) {
  const identity = await identify(req);
  verifySignature(identity, req, body);
  delete identity._row;
  return identity;
}

/** Cluster RBAC: method allowed for the cluster AND identity scoped to it. */
export function authorizeCluster(identity, cluster, clusterPolicy) {
  if (!clusterPolicy.auth.includes(identity.type)) {
    throw new GatewayError(403, 'AUTH_METHOD_NOT_ALLOWED', `cluster "${cluster}" does not accept ${identity.type} credentials`);
  }
  if (!identity.scopes.includes(cluster)) {
    throw new GatewayError(403, 'SCOPE_FORBIDDEN', `credential is not scoped for cluster "${cluster}"`);
  }
}

let lastUsedFlush = new Map();
/** Batched "last_used_at" updates (avoid one write per request). */
export function touchApiKey(rowId) { lastUsedFlush.set(rowId, new Date().toISOString()); }
setInterval(async () => {
  if (!lastUsedFlush.size) return;
  const pending = lastUsedFlush;
  lastUsedFlush = new Map();
  try { for (const [id, ts] of pending) await run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [ts, id]); }
  catch (err) { console.error('[gateway] last_used_at not saved:', err.message); }
}, 5000).unref();

/* ---------------------------------------------------------------- token issuance */

export async function issueToken(username, password, { ttlSec = 3600 } = {}) {
  const user = typeof username === 'string'
    ? await get('SELECT * FROM admin_users WHERE lower(username) = lower(?) AND disabled = 0', [username])
    : undefined;
  const ok = await verifyPasswordAsync(String(password ?? ''), user?.password_hash);
  if (!user || !ok) throw new GatewayError(401, 'INVALID_CREDENTIALS', 'invalid username or password');
  await run('UPDATE admin_users SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), user.id]);
  const token = signJwt(
    { iss: JWT_ISSUER, sub: user.username, sv: user.session_version, role: user.role, scopes: JSON.parse(user.scopes) },
    getSecrets().jwtSecret, { expiresInSec: ttlSec },
  );
  return { access_token: token, token_type: 'Bearer', expires_in: ttlSec, role: user.role, scopes: JSON.parse(user.scopes) };
}
