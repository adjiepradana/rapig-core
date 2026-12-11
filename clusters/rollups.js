// Read-side structures of transactions.db that keep reads fast as the ledger grows.
// The data engine is single-threaded and SQLite is synchronous: one slow aggregate stalls
// every other request. So totals are not computed from the ledger on demand; triggers keep
// them up to date inside the same SQL transaction as the write (a rollback undoes both).
// `cabang` is '' for customers without a branch.

const ADD_USER = (row, delta) => `
  INSERT INTO rollup_users (cabang, provinsi, users) VALUES (COALESCE(${row}.cabang_toko, ''), ${row}.provinsi, ${delta})
  ON CONFLICT (cabang, provinsi) DO UPDATE SET users = users + excluded.users;`;

const LEDGER_UPSERT = `ON CONFLICT (cabang, provinsi, jenis) DO UPDATE SET
  n = n + excluded.n, gramasi = gramasi + excluded.gramasi, nominal = nominal + excluded.nominal`;

/** Moves (sign 1) or removes (sign -1) all ledger totals of one customer under `row`'s branch and province. */
const MOVE_LEDGER = (row, sign) => `
  INSERT INTO rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
  SELECT COALESCE(${row}.cabang_toko, ''), ${row}.provinsi, jenis_aktivitas,
         ${sign} * COUNT(*), ${sign} * SUM(gramasi), ${sign} * SUM(nominal)
  FROM gold_transactions WHERE user_id = ${row}.id GROUP BY jenis_aktivitas
  ${LEDGER_UPSERT};`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS rollup_users (
    cabang   TEXT NOT NULL,
    provinsi TEXT NOT NULL,
    users    INTEGER NOT NULL,
    PRIMARY KEY (cabang, provinsi)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rollup_ledger (
    cabang   TEXT NOT NULL,
    provinsi TEXT NOT NULL,
    jenis    TEXT NOT NULL,
    n        INTEGER NOT NULL,
    gramasi  REAL NOT NULL,
    nominal  INTEGER NOT NULL,
    PRIMARY KEY (cabang, provinsi, jenis)
  ) WITHOUT ROWID;

  CREATE TRIGGER IF NOT EXISTS trg_rollup_user_insert AFTER INSERT ON transaction_users
  BEGIN ${ADD_USER('NEW', 1)} END;
  CREATE TRIGGER IF NOT EXISTS trg_rollup_user_delete AFTER DELETE ON transaction_users
  BEGIN ${ADD_USER('OLD', -1)} END;
  CREATE TRIGGER IF NOT EXISTS trg_rollup_user_move AFTER UPDATE OF provinsi, cabang_toko ON transaction_users
  WHEN OLD.provinsi IS NOT NEW.provinsi OR OLD.cabang_toko IS NOT NEW.cabang_toko
  BEGIN ${ADD_USER('OLD', -1)} ${ADD_USER('NEW', 1)} ${MOVE_LEDGER('OLD', -1)} ${MOVE_LEDGER('NEW', 1)} END;
  CREATE TRIGGER IF NOT EXISTS trg_rollup_ledger_insert AFTER INSERT ON gold_transactions
  BEGIN
    INSERT INTO rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
    SELECT COALESCE(cabang_toko, ''), provinsi, NEW.jenis_aktivitas, 1, NEW.gramasi, NEW.nominal
    FROM transaction_users WHERE id = NEW.user_id
    ${LEDGER_UPSERT};
  END;
`;

const BACKFILL = `
  INSERT INTO rollup_users (cabang, provinsi, users)
  SELECT COALESCE(cabang_toko, ''), provinsi, COUNT(*) FROM transaction_users GROUP BY 1, 2;
  INSERT INTO rollup_ledger (cabang, provinsi, jenis, n, gramasi, nominal)
  SELECT COALESCE(u.cabang_toko, ''), u.provinsi, t.jenis_aktivitas, COUNT(*), SUM(t.gramasi), SUM(t.nominal)
  FROM gold_transactions t JOIN transaction_users u ON u.id = t.user_id GROUP BY 1, 2, 3;
`;

// Created here, not in the base schema: some columns only exist after the column migrations.
const INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_tu_kota_nocase ON transaction_users(
    kota_kabupaten COLLATE NOCASE, kecamatan COLLATE NOCASE, status_jual, status_beli, transaksi_lama);
  CREATE INDEX IF NOT EXISTS idx_tu_status ON transaction_users(status_jual, status_beli);
  CREATE INDEX IF NOT EXISTS idx_gt_jenis_id ON gold_transactions(jenis_aktivitas); -- newest first per activity
  CREATE INDEX IF NOT EXISTS idx_gt_waktu_cover ON gold_transactions(waktu_transaksi, jenis_aktivitas, nominal);
  DROP INDEX IF EXISTS idx_gt_waktu; -- prefix of the covering index above
`;

/** Idempotent. On an existing database the totals are filled in once, from the data already there. */
export function setupRollups(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rollup_users'").get();
    db.exec(INDEXES);
    db.exec(SCHEMA);
    if (!exists) db.exec(BACKFILL);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
