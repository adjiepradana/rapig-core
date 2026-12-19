// A signed token is only half the check: the account behind it must still be active and the
// token must not have been revoked. Used by the gateway (JWT) and the dashboard (cookie).
import { get, run } from '../clusters/dbManager.js';

/** True if the token's account is enabled, unchanged since issue, and the session not logged out. */
export async function sessionAlive({ sub, sv, jti }) {
  const user = await get(`SELECT disabled, session_version, EXISTS (SELECT 1 FROM revoked_sessions WHERE jti = ?) AS revoked
                          FROM admin_users WHERE lower(username) = lower(?)`, [String(jti), String(sub)]);
  return Boolean(user) && !user.disabled && user.session_version === sv && !user.revoked;
}

/** Logout: kills this one token. */
export async function revokeSession({ jti, exp }) {
  await run('DELETE FROM revoked_sessions WHERE expires_at < ?', [Math.floor(Date.now() / 1000)]);
  await run('INSERT INTO revoked_sessions (jti, expires_at) VALUES (?, ?) ON CONFLICT DO NOTHING', [String(jti), exp]);
}
