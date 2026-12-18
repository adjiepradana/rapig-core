// control schema helpers: branch API keys and admin/backoffice users.
import { randomBytes, createHash } from 'node:crypto';
import { getDb, schemaOf } from '../clusters/dbManager.js';
import { encrypt, PURPOSE } from '../clusters/cryptoVault.js';
import { hashPassword } from './passwords.js';
import { CLUSTERS } from './policies.js';

const ROLE_SCOPES = {
  admin: ['frontoffice', 'backoffice', 'transactions'],
  backoffice: ['backoffice'],
};

const tbl = (name) => `"${schemaOf('control')}".${name}`;

/** Creates a branch API key. The plaintext key and HMAC secret are returned ONCE. */
export async function createApiKey({ label, cabangToko = null, scopes = ['frontoffice', 'transactions'] }) {
  if (typeof label !== 'string' || !label.trim() || label.length > 120) throw new Error('label required (max 120 chars)');
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => CLUSTERS.includes(s))) {
    throw new Error(`scopes must be a non-empty subset of ${CLUSTERS.join(', ')}`);
  }
  const keyId = randomBytes(6).toString('hex');
  const apiKey = `rek_${keyId}_${randomBytes(32).toString('base64url')}`;
  const hmacSecret = randomBytes(32).toString('hex');
  const row = await getDb('control').one(
    `INSERT INTO ${tbl('api_keys')} (key_id, key_hash, hmac_secret_enc, label, cabang_toko, scopes)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      keyId, createHash('sha256').update(apiKey).digest('hex'), encrypt(hmacSecret, PURPOSE.API_HMAC_SECRET),
      label.trim(), cabangToko?.trim() || null, JSON.stringify([...new Set(scopes)]),
    ],
  );
  return { id: row.id, keyId, apiKey, hmacSecret, label: label.trim(), cabangToko, scopes };
}

export async function listApiKeys() {
  const rows = await getDb('control').all(
    `SELECT id, key_id, label, cabang_toko, scopes, status, created_at, last_used_at, revoked_at
     FROM ${tbl('api_keys')} ORDER BY id DESC`,
  );
  return rows.map((r) => ({ ...r, scopes: JSON.parse(r.scopes) }));
}

export async function revokeApiKey(id) {
  const r = await getDb('control').run(
    `UPDATE ${tbl('api_keys')} SET status = 'revoked', revoked_at = $1 WHERE id = $2 AND status = 'active'`,
    [new Date().toISOString(), id],
  );
  return r.rowCount > 0;
}

export async function createUser({ username, password, role }) {
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username ?? '')) throw new Error('username must be 3-40 chars [A-Za-z0-9._-]');
  assertPassword(password);
  if (!ROLE_SCOPES[role]) throw new Error(`role must be one of ${Object.keys(ROLE_SCOPES).join(', ')}`);
  const row = await getDb('control').one(
    `INSERT INTO ${tbl('admin_users')} (username, password_hash, role, scopes) VALUES ($1, $2, $3, $4) RETURNING id`,
    [username, hashPassword(password), role, JSON.stringify(ROLE_SCOPES[role])],
  );
  return { id: row.id, username, role, scopes: ROLE_SCOPES[role] };
}

export async function listUsers() {
  const rows = await getDb('control').all(
    `SELECT id, username, role, scopes, disabled, created_at, last_login_at FROM ${tbl('admin_users')} ORDER BY id`,
  );
  return rows.map((r) => ({ ...r, scopes: JSON.parse(r.scopes) }));
}

export async function setUserDisabled(id, disabled) {
  const r = await getDb('control').run(
    `UPDATE ${tbl('admin_users')} SET disabled = $1, session_version = session_version + 1 WHERE id = $2`,
    [disabled ? 1 : 0, id],
  );
  return r.rowCount > 0;
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < 10) throw new Error('password must be at least 10 characters');
}

/** Sets a new password and signs the account out everywhere. */
export async function setPassword(username, password) {
  assertPassword(password);
  const r = await getDb('control').run(
    `UPDATE ${tbl('admin_users')} SET password_hash = $1, session_version = session_version + 1 WHERE LOWER(username) = LOWER($2)`,
    [hashPassword(password), username],
  );
  return r.rowCount > 0;
}

export async function adminAudit({ actor, ip, action, detail }) {
  await getDb('control').run(
    `INSERT INTO ${tbl('audit_logs')} (category, actor, actor_type, ip, method, path, detail)
     VALUES ('admin', $1, 'dashboard', $2, 'ADMIN', $3, $4)`,
    [actor, ip ?? null, action, detail ? JSON.stringify(detail) : null],
  );
}
