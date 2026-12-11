// scrypt password hashing (node:crypto) — format: scrypt$N$r$p$saltB64$hashB64
import { scrypt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const N = 16384, R = 8, P = 1, KEYLEN = 64;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

// Used when the username does not exist so the response time does not reveal it.
const DUMMY = hashPassword(randomBytes(12).toString('hex'));

function parse(stored) {
  const [alg, n, r, p, saltB64, hashB64] = String(stored ?? DUMMY).split('$');
  if (alg !== 'scrypt') return null;
  return { salt: Buffer.from(saltB64, 'base64'), expected: Buffer.from(hashB64, 'base64'), options: { N: +n, r: +r, p: +p } };
}
const matches = (actual, h, stored) => timingSafeEqual(actual, h.expected) && stored !== undefined && stored !== null;

export function verifyPassword(password, stored) {
  const h = parse(stored);
  return Boolean(h) && matches(scryptSync(String(password), h.salt, h.expected.length, h.options), h, stored);
}

/** Same check on the libuv thread pool: for servers that must keep serving while it runs. */
export async function verifyPasswordAsync(password, stored) {
  const h = parse(stored);
  return Boolean(h) && matches(await scryptAsync(String(password), h.salt, h.expected.length, h.options), h, stored);
}
