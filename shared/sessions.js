// A signed token is only half the check: the account behind it must still be active and the
// token must not have been revoked. Used by the gateway (JWT) and the dashboard (cookie).
import { getDb } from '../clusters/dbManager.js';

/** True if the token's account is enabled, unchanged since issue, and the session not logged out. */
export function sessionAlive({ sub, sv, jti }) {
  const db = getDb('control');
  const user = db.prepare('SELECT disabled, session_version FROM admin_users WHERE username = ?').get(String(sub));
  if (!user || user.disabled || user.session_version !== sv) return false;
  return !db.prepare('SELECT 1 FROM revoked_sessions WHERE jti = ?').get(String(jti));
}

/** Logout: kills this one token. */
export function revokeSession({ jti, exp }) {
  const db = getDb('control');
  db.prepare('DELETE FROM revoked_sessions WHERE expires_at < ?').run(Math.floor(Date.now() / 1000));
  db.prepare('INSERT OR IGNORE INTO revoked_sessions (jti, expires_at) VALUES (?, ?)').run(String(jti), exp);
}
