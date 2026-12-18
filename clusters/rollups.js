// Read-side rollup tables and PostgreSQL triggers in the `transactions` schema.
// Totals stay synced inside the same SQL transaction as writes; rollbacks undo both.

export function buildRollupDdl(txSchema) {
  const q = `"${txSchema}"`;
  return [
    `CREATE TABLE IF NOT EXISTS ${q}.rollup_users (
      cabang   TEXT NOT NULL,
      provinsi TEXT NOT NULL,
      users    BIGINT NOT NULL,
      PRIMARY KEY (cabang, provinsi)
    )`,
    `CREATE TABLE IF NOT EXISTS ${q}.rollup_ledger (
      cabang   TEXT NOT NULL,
      provinsi TEXT NOT NULL,
      jenis    TEXT NOT NULL,
      n        BIGINT NOT NULL,
      gramasi  DOUBLE PRECISION NOT NULL,
      nominal  BIGINT NOT NULL,
      PRIMARY KEY (cabang, provinsi, jenis)
    )`,
    `CREATE OR REPLACE FUNCTION ${q}.fn_rollup_user_insert() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO ${q}.rollup_users (cabang, provinsi, users)
      VALUES (COALESCE(NEW.cabang_toko, ''), NEW.provinsi, 1)
      ON CONFLICT (cabang, provinsi) DO UPDATE SET users = ${q}.rollup_users.users + 1;
      RETURN NULL;
    END;
    $$`,
    `CREATE OR REPLACE FUNCTION ${q}.fn_rollup_user_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO ${q}.rollup_users (cabang, provinsi, users)
      VALUES (COALESCE(OLD.cabang_toko, ''), OLD.provinsi, -1)
      ON CONFLICT (cabang, provinsi) DO UPDATE SET users = ${q}.rollup_users.users - 1;
      RETURN NULL;
    END;
    $$`,
    `CREATE OR REPLACE FUNCTION ${q}.fn_rollup_user_move() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO ${q}.rollup_users (cabang, provinsi, users)
      VALUES (COALESCE(OLD.cabang_toko, ''), OLD.provinsi, -1)
      ON CONFLICT (cabang, provinsi) DO UPDATE SET users = ${q}.rollup_users.users - 1;
      INSERT INTO ${q}.rollup_users (cabang, provinsi, users)
      VALUES (COALESCE(NEW.cabang_toko, ''), NEW.provinsi, 1)
      ON CONFLICT (cabang, provinsi) DO UPDATE SET users = ${q}.rollup_users.users + 1;

      INSERT INTO ${q}.rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
      SELECT COALESCE(OLD.cabang_toko, ''), OLD.provinsi, jenis_aktivitas,
             -COUNT(*), -SUM(gramasi), -SUM(nominal)
      FROM ${q}.gold_transactions WHERE user_id = OLD.id GROUP BY jenis_aktivitas
      ON CONFLICT (cabang, provinsi, jenis) DO UPDATE SET
        n = ${q}.rollup_ledger.n + EXCLUDED.n,
        gramasi = ${q}.rollup_ledger.gramasi + EXCLUDED.gramasi,
        nominal = ${q}.rollup_ledger.nominal + EXCLUDED.nominal;

      INSERT INTO ${q}.rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
      SELECT COALESCE(NEW.cabang_toko, ''), NEW.provinsi, jenis_aktivitas,
             COUNT(*), SUM(gramasi), SUM(nominal)
      FROM ${q}.gold_transactions WHERE user_id = NEW.id GROUP BY jenis_aktivitas
      ON CONFLICT (cabang, provinsi, jenis) DO UPDATE SET
        n = ${q}.rollup_ledger.n + EXCLUDED.n,
        gramasi = ${q}.rollup_ledger.gramasi + EXCLUDED.gramasi,
        nominal = ${q}.rollup_ledger.nominal + EXCLUDED.nominal;
      RETURN NULL;
    END;
    $$`,
    `CREATE OR REPLACE FUNCTION ${q}.fn_rollup_ledger_insert() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO ${q}.rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
      SELECT COALESCE(cabang_toko, ''), provinsi, NEW.jenis_aktivitas, 1, NEW.gramasi, NEW.nominal
      FROM ${q}.transaction_users WHERE id = NEW.user_id
      ON CONFLICT (cabang, provinsi, jenis) DO UPDATE SET
        n = ${q}.rollup_ledger.n + 1,
        gramasi = ${q}.rollup_ledger.gramasi + EXCLUDED.gramasi,
        nominal = ${q}.rollup_ledger.nominal + EXCLUDED.nominal;
      RETURN NULL;
    END;
    $$`,
    `DROP TRIGGER IF EXISTS trg_rollup_user_insert ON ${q}.transaction_users`,
    `CREATE TRIGGER trg_rollup_user_insert AFTER INSERT ON ${q}.transaction_users FOR EACH ROW EXECUTE FUNCTION ${q}.fn_rollup_user_insert()`,
    `DROP TRIGGER IF EXISTS trg_rollup_user_delete ON ${q}.transaction_users`,
    `CREATE TRIGGER trg_rollup_user_delete AFTER DELETE ON ${q}.transaction_users FOR EACH ROW EXECUTE FUNCTION ${q}.fn_rollup_user_delete()`,
    `DROP TRIGGER IF EXISTS trg_rollup_user_move ON ${q}.transaction_users`,
    `CREATE TRIGGER trg_rollup_user_move AFTER UPDATE OF provinsi, cabang_toko ON ${q}.transaction_users
     FOR EACH ROW WHEN (OLD.provinsi IS DISTINCT FROM NEW.provinsi OR OLD.cabang_toko IS DISTINCT FROM NEW.cabang_toko)
     EXECUTE FUNCTION ${q}.fn_rollup_user_move()`,
    `DROP TRIGGER IF EXISTS trg_rollup_ledger_insert ON ${q}.gold_transactions`,
    `CREATE TRIGGER trg_rollup_ledger_insert AFTER INSERT ON ${q}.gold_transactions FOR EACH ROW EXECUTE FUNCTION ${q}.fn_rollup_ledger_insert()`,
  ];
}

export async function backfillRollups(client, txSchema) {
  const q = `"${txSchema}"`;
  await client.query(`DELETE FROM ${q}.rollup_users`);
  await client.query(`DELETE FROM ${q}.rollup_ledger`);
  await client.query(`
    INSERT INTO ${q}.rollup_users (cabang, provinsi, users)
    SELECT COALESCE(cabang_toko, ''), provinsi, COUNT(*) FROM ${q}.transaction_users GROUP BY 1, 2`);
  await client.query(`
    INSERT INTO ${q}.rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
    SELECT COALESCE(u.cabang_toko, ''), u.provinsi, t.jenis_aktivitas, COUNT(*), SUM(t.gramasi), SUM(t.nominal)
    FROM ${q}.gold_transactions t JOIN ${q}.transaction_users u ON u.id = t.user_id GROUP BY 1, 2, 3`);
}

/** Idempotent. On a fresh rollup table, backfills totals from existing rows once. */
export async function setupRollups(client, txSchema) {
  const exists = (await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'rollup_users'`,
    [txSchema],
  )).rowCount > 0;
  for (const stmt of buildRollupDdl(txSchema)) await client.query(stmt);
  if (!exists) await backfillRollups(client, txSchema);
}
