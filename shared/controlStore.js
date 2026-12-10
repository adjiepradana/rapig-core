// control.db helpers: branch API keys and admin/backoffice users.
import { randomBytes, createHash } from 'node:crypto';
import { getDb } from '../clusters/dbManager.js';
import { encrypt, PURPOSE } from '../clusters/cryptoVault.js';
import { hashPassword } from './passwords.js';
import { CLUSTERS } from './policies.js';

const ROLE_SCOPES = {
  admin: ['frontoffice', 'backoffice', 'transactions'],
  backoffice: ['backoffice'],
};

/** Creates a branch API key. The plaintext key and HMAC secret are returned ONCE. */
export function createApiKey({ label, cabangToko = null, scopes = ['frontoffice', 'transactions'] }) {
  if (typeof label !== 'string' || !label.trim() || label.length > 120) throw new Error('label required (max 120 chars)');
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => CLUSTERS.includes(s))) {
    throw new Error(`scopes must be a non-empty subset of ${CLUSTERS.join(', ')}`);
  }
  const keyId = randomBytes(6).toString('hex');
  const apiKey = `rek_${keyId}_${randomBytes(32).toString('base64url')}`;
  const hmacSecret = randomBytes(32).toString('hex');
  const r = getDb('control').prepare(`
    INSERT INTO api_keys (key_id, key_hash, hmac_secret_enc, label, cabang_toko, scopes) VALUES (?, ?, ?, ?, ?, ?)`).run(
    keyId, createHash('sha256').update(apiKey).digest('hex'), encrypt(hmacSecret, PURPOSE.API_HMAC_SECRET),
    label.trim(), cabangToko?.trim() || null, JSON.stringify([...new Set(scopes)]),
  );
  return { id: Number(r.lastInsertRowid), keyId, apiKey, hmacSecret, label: label.trim(), cabangToko, scopes };
}

export function listApiKeys() {
  return getDb('control').prepare(`SELECT id, key_id, label, cabang_toko, scopes, status, created_at, last_used_at, revoked_at
                                   FROM api_keys ORDER BY id DESC`).all()
    .map((r) => ({ ...r, scopes: JSON.parse(r.scopes) }));
}

export function revokeApiKey(id) {
  return getDb('control').prepare(`UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'`)
    .run(new Date().toISOString(), id).changes > 0;
}

export function createUser({ username, password, role }) {
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username ?? '')) throw new Error('username must be 3-40 chars [A-Za-z0-9._-]');
  assertPassword(password);
  if (!ROLE_SCOPES[role]) throw new Error(`role must be one of ${Object.keys(ROLE_SCOPES).join(', ')}`);
  const r = getDb('control').prepare('INSERT INTO admin_users (username, password_hash, role, scopes) VALUES (?, ?, ?, ?)')
    .run(username, hashPassword(password), role, JSON.stringify(ROLE_SCOPES[role]));
  return { id: Number(r.lastInsertRowid), username, role, scopes: ROLE_SCOPES[role] };
}

export function listUsers() {
  return getDb('control').prepare('SELECT id, username, role, scopes, disabled, created_at, last_login_at FROM admin_users ORDER BY id')
    .all().map((r) => ({ ...r, scopes: JSON.parse(r.scopes) }));
}

export function setUserDisabled(id, disabled) {
  // Bumping the version ends existing sessions for good: re-enabling does not revive them.
  return getDb('control').prepare('UPDATE admin_users SET disabled = ?, session_version = session_version + 1 WHERE id = ?')
    .run(disabled ? 1 : 0, id).changes > 0;
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < 10) throw new Error('password must be at least 10 characters');
}

/** Sets a new password and signs the account out everywhere. */
export function setPassword(username, password) {
  assertPassword(password);
  return getDb('control').prepare('UPDATE admin_users SET password_hash = ?, session_version = session_version + 1 WHERE username = ?')
    .run(hashPassword(password), username).changes > 0;
}

export function adminAudit({ actor, ip, action, detail }) {
  getDb('control').prepare(`INSERT INTO audit_logs (category, actor, actor_type, ip, method, path, detail)
                            VALUES ('admin', ?, 'dashboard', ?, 'ADMIN', ?, ?)`)
    .run(actor, ip ?? null, action, detail ? JSON.stringify(detail) : null);
}
