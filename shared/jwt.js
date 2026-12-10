// Minimal HS256 JWT (RFC 7519) using node:crypto only.
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

export function signJwt(payload, secret, { expiresInSec = 3600 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ iat: now, exp: now + expiresInSec, jti: randomUUID(), ...payload }));
  const sig = createHmac('sha256', secret).update(`${HEADER}.${body}`).digest('base64url');
  return `${HEADER}.${body}.${sig}`;
}

/** Returns the payload or throws an Error with .code. */
export function verifyJwt(token, secret, { issuer } = {}) {
  const fail = (msg) => Object.assign(new Error(msg), { code: 'INVALID_TOKEN' });
  if (typeof token !== 'string') throw fail('token missing');
  const parts = token.split('.');
  if (parts.length !== 3) throw fail('malformed token');
  const [h, p, s] = parts;
  let header;
  try { header = JSON.parse(Buffer.from(h, 'base64url')); } catch { throw fail('malformed header'); }
  if (header.alg !== 'HS256') throw fail('unsupported alg');
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw fail('bad signature');
  let payload;
  try { payload = JSON.parse(Buffer.from(p, 'base64url')); } catch { throw fail('malformed payload'); }
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) throw Object.assign(new Error('token expired'), { code: 'TOKEN_EXPIRED' });
  if (payload.nbf && payload.nbf > now + 30) throw fail('token not yet valid');
  if (issuer && payload.iss !== issuer) throw fail('bad issuer');
  return payload;
}
