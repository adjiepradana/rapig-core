// Gives a test file its own throw-away PostgreSQL database.
// Uses TEST_DATABASE_URL, else DATABASE_URL, else the PG* variables of .env (docker compose up -d). Only the
// server matters: the user must be allowed to create databases, existing databases are not touched.
import { randomBytes } from 'node:crypto';
import pg from 'pg';

export async function createTestDatabase() {
  const { TEST_DATABASE_URL, DATABASE_URL, PGHOST = '127.0.0.1', PGPORT = '5432', PGDATABASE = 'rapig_core', PGUSER = 'rapig', PGPASSWORD = '' } = process.env;
  const base = TEST_DATABASE_URL || DATABASE_URL
    || `postgres://${encodeURIComponent(PGUSER)}:${encodeURIComponent(PGPASSWORD)}@${PGHOST}:${PGPORT}/${PGDATABASE}`;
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
