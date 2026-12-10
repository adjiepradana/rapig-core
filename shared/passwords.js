// scrypt password hashing (node:crypto) — format: scrypt$N$r$p$saltB64$hashB64
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

const N = 16384, R = 8, P = 1, KEYLEN = 64;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

// Used when the username does not exist so the response time does not reveal it.
const DUMMY = hashPassword(randomBytes(12).toString('hex'));

export function verifyPassword(password, stored) {
  const [alg, n, r, p, saltB64, hashB64] = String(stored ?? DUMMY).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, { N: +n, r: +r, p: +p });
  return timingSafeEqual(actual, expected) && stored !== undefined && stored !== null;
}
