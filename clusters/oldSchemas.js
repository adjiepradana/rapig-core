// The first PostgreSQL release kept its tables in four schemas (control, frontoffice, backoffice,
// transactions) of the same database. Their rows are copied into the current tables once; the old
// schemas are only read.
import { all, get, run, transaction } from './dbManager.js';
import { convertScopes, createStaging, dropStaging, mergeEmployees, STAGING } from './mergeEmployees.js';

const PREFIX = (process.env.RAPIG_PG_SCHEMA_PREFIX || '').replace(/[^a-zA-Z0-9_]/g, '');
const old = (schema, table) => `"${PREFIX}${schema}".${table}`;
const exists = async (schema, table) => (await get('SELECT to_regclass(?) IS NOT NULL AS ada', [old(schema, table)])).ada;

// [schema, old table, new table, { new column: SQL expression } for columns that are not simply copied]
const PLAN = [
  ['control', 'api_keys', 'api_keys'],
  ['control', 'admin_users', 'admin_users', { role: "CASE role WHEN 'backoffice' THEN 'karyawan' ELSE role END" }],
  ['control', 'revoked_sessions', 'revoked_sessions'],
  ['control', 'audit_logs', 'audit_logs'],
  ['control', 'used_nonces', 'used_nonces'],
  ['frontoffice', 'frontoffice_employees', STAGING, {
    klaster: "'frontoffice'", jabatan: 'jenis_pekerjaan', divisi: "NULLIF(sub_divisi, '')",
    kategori_jabatan: "NULLIF(kategori_jabatan, '')", perusahaan: "NULLIF(perusahaan, '')",
  }],
  ['backoffice', 'backoffice_employees', STAGING, {
    klaster: "'backoffice'", kota: 'asal_kota_kabupaten', jabatan: "NULLIF(jabatan, '')", perusahaan: "NULLIF(perusahaan, '')",
  }],
  ['transactions', 'transaction_users', 'transaction_users'],
  ['transactions', 'gold_transactions', 'gold_transactions'],
  ['transactions', 'audit_trail', 'audit_trail'],
];
const BUSINESS = PLAN.filter(([schema]) => schema !== 'control');

/** null when there are no old schemas, otherwise whether they hold employees, customers or transactions. */
export async function inspectOldSchemas() {
  if (!await exists('control', 'admin_users')) return null;
  for (const [schema, table] of BUSINESS) {
    if (await exists(schema, table) && await get(`SELECT 1 AS ada FROM ${old(schema, table)} LIMIT 1`)) return { hasData: true };
  }
  return { hasData: false };
}

const columnsOf = async (schema, table) => new Map((await all(
  `SELECT column_name AS name, data_type AS type FROM information_schema.columns
   WHERE table_schema = ${schema === null ? 'current_schema()' : `'${PREFIX}${schema}'`} AND table_name = ?`, [table])).map((c) => [c.name, c.type]));

/** Copies everything into the empty current tables, all or nothing. Returns { table: rows }. */
export async function moveOldSchemas(advanceSequences) {
  return transaction(async () => {
    const plan = [];
    for (const step of PLAN) if (await exists(step[0], step[1])) plan.push(step);
    // Readers may go on; a writer that is still running has to wait, so the copy is complete.
    await run(`LOCK TABLE ${plan.map(([schema, table]) => old(schema, table)).join(', ')} IN SHARE MODE`);
    const report = {};
    await createStaging();
    for (const [schema, table, target, mapped = {}] of plan) {
      const source = await columnsOf(schema, table);
      const select = { ...mapped };
      for (const column of (await columnsOf(null, target)).keys()) {
        if (column in select || !source.has(column)) continue;
        // Timestamps are ISO-8601 text now.
        select[column] = source.get(column).startsWith('timestamp')
          ? `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` : column;
      }
      const copied = await run(`INSERT INTO ${target} (${Object.keys(select).join(', ')}) SELECT ${Object.values(select).join(', ')} FROM ${old(schema, table)}`);
      const { n } = await get(`SELECT COUNT(*) AS n FROM ${old(schema, table)}`);
      if (copied !== n) throw new Error(`${schema}.${table}: ${n} baris, ${copied} tersalin`);
      report[table] = copied;
    }
    Object.assign(report, await mergeEmployees(STAGING));
    await dropStaging();
    await convertScopes();
    await advanceSequences();
    return report;
  }, { ledger: true });
}
