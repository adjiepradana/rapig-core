// Gives a test file its own throw-away PostgreSQL database.
// TEST_DATABASE_URL must point to a server where the user may create databases (docker compose up -d db).
import { randomBytes } from 'node:crypto';
import pg from 'pg';

export async function createTestDatabase() {
  const base = process.env.TEST_DATABASE_URL ?? 'postgres://rapig:rapig@127.0.0.1:5432/rapig';
  const name = `rapig_uji_${randomBytes(6).toString('hex')}`;
  const admin = async (sql) => {
    const client = new pg.Client({ connectionString: base });
    await client.connect();
    try { await client.query(sql); } finally { await client.end(); }
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}
