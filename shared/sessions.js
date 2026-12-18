// A signed token is only half the check: the account behind it must still be active and the
// token must not have been revoked. Used by the gateway (JWT) and the dashboard (cookie).
import { getDb, schemaOf } from '../clusters/dbManager.js';

const tbl = (name) => `"${schemaOf('control')}".${name}`;

/** True if the token's account is enabled, unchanged since issue, and the session not logged out. */
export async function sessionAlive({ sub, sv, jti }) {
  const db = getDb('control');
  const user = await db.one(
    `SELECT disabled, session_version FROM ${tbl('admin_users')} WHERE LOWER(username) = LOWER($1)`,
    [String(sub)],
  );
  if (!user || user.disabled || user.session_version !== sv) return false;
  const revoked = await db.one(`SELECT 1 FROM ${tbl('revoked_sessions')} WHERE jti = $1`, [String(jti)]);
  return !revoked;
}

/** Logout: kills this one token. */
export async function revokeSession({ jti, exp }) {
  const db = getDb('control');
  await db.run(`DELETE FROM ${tbl('revoked_sessions')} WHERE expires_at < $1`, [Math.floor(Date.now() / 1000)]);
  await db.run(
    `INSERT INTO ${tbl('revoked_sessions')} (jti, expires_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING`,
    [String(jti), exp],
  );
}
