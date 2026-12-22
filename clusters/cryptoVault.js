// AES-256-GCM column encryption + HMAC blind indexes (node:crypto only).
// Each purpose gets its own key derived from the master key with HKDF-SHA256, so a leak
// of one derived key does not expose other columns.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { getSecrets } from '../shared/secrets.js';

const VERSION = 'v1';
const IV_LEN = 12;
const TAG_LEN = 16;
const keyCache = new Map();

function deriveKey(purpose) {
  let k = keyCache.get(purpose);
  if (!k) {
    const master = Buffer.from(getSecrets().masterKey, 'hex');
    k = Buffer.from(hkdfSync('sha256', master, 'raja-emas-vault', `purpose:${purpose}`, 32));
    keyCache.set(purpose, k);
  }
  return k;
}

/** Encrypts a UTF-8 string. Output: "v1.<base64url(iv|tag|ciphertext)>". The purpose is bound as AAD. */
export function encrypt(plaintext, purpose) {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(purpose), iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(purpose));
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url')}`;
}

export function decrypt(token, purpose) {
  if (typeof token !== 'string' || !token.startsWith(`${VERSION}.`)) throw new Error('unsupported ciphertext');
  const raw = Buffer.from(token.slice(VERSION.length + 1), 'base64url');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(purpose), raw.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(raw.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([decipher.update(raw.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8');
}

export const encryptJson = (obj, purpose) => encrypt(JSON.stringify(obj), purpose);
export const decryptJson = (token, purpose) => JSON.parse(decrypt(token, purpose));

/** Deterministic keyed hash for equality lookups / uniqueness on encrypted columns. */
export function blindIndex(value, purpose) {
  return createHmac('sha256', deriveKey(`bidx:${purpose}`)).update(String(value)).digest('hex');
}

export const PURPOSE = Object.freeze({
  EMPLOYEE_PII: 'backoffice.data_sensitif', // never change: stored data is encrypted with this name
  CUSTOMER_PHONE: 'transactions.no_telepon',
  CUSTOMER_EXTRA: 'transactions.data_tambahan',
  API_HMAC_SECRET: 'control.api_hmac_secret',
  MONCS_CUSTOMER_IDENTITY: 'moncs.customer_identity',
  MONCS_CUSTOMER_PHONE: 'moncs.customer_phone',
});
