// Secret material shared by all three processes.
// Priority: environment variables -> data/.secrets.json (generated on first run, mode 0600).
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
export const DATA_DIR = process.env.RAPIG_DATA_DIR || join(ROOT_DIR, 'data');
export const CONFIG_DIR = process.env.RAPIG_CONFIG_DIR || join(ROOT_DIR, 'config');
export const POLICIES_PATH = join(CONFIG_DIR, 'policies.json');

const SECRETS_FILE = join(DATA_DIR, '.secrets.json');

/** Generates the secrets file once. Only the master process should call this. */
export function ensureSecrets() {
  if (existsSync(SECRETS_FILE)) return;
  const secrets = {
    masterKey: randomBytes(32).toString('hex'),   // AES-256-GCM root key (HKDF per purpose)
    jwtSecret: randomBytes(48).toString('hex'),   // HS256 signing key
    internalToken: randomBytes(32).toString('hex'), // gateway/dashboard -> cluster service
    createdAt: new Date().toISOString(),
  };
  writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600, flag: 'wx' });
}

let cached;
export function getSecrets() {
  if (cached) return cached;
  let file = {};
  if (existsSync(SECRETS_FILE)) file = JSON.parse(readFileSync(SECRETS_FILE, 'utf8'));
  const s = {
    masterKey: process.env.RAPIG_MASTER_KEY || file.masterKey,
    jwtSecret: process.env.RAPIG_JWT_SECRET || file.jwtSecret,
    internalToken: process.env.RAPIG_INTERNAL_TOKEN || file.internalToken,
  };
  for (const [k, v] of Object.entries(s)) {
    if (!v) throw new Error(`Missing secret "${k}" (run main.js once or set env)`);
  }
  if (!/^[0-9a-f]{64}$/i.test(s.masterKey)) throw new Error('masterKey must be 32 bytes hex');
  cached = Object.freeze(s);
  return cached;
}
