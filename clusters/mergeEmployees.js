// Earlier versions kept branch employees (frontoffice) and head office employees (backoffice) apart, each with
// its own ids and its own unique NIPs. This turns such rows into the one `karyawan` table.
import { get, run } from './dbManager.js';
import { KARYAWAN } from './schema.js';

/** Where rows of earlier versions are collected before they are merged. */
export const STAGING = 'karyawan_gabung';
export const createStaging = () => run(`CREATE TABLE ${STAGING} (
  klaster TEXT NOT NULL, id BIGINT NOT NULL, nip TEXT, nama_lengkap TEXT, divisi TEXT, jabatan TEXT, kategori_jabatan TEXT, cabang_toko TEXT,
  perusahaan TEXT, provinsi TEXT, kota TEXT, kecamatan TEXT, status_aktif SMALLINT, data_sensitif_enc TEXT, created_at TEXT, updated_at TEXT)`);
export const dropStaging = () => run(`DROP TABLE ${STAGING}`);

/**
 * Fills the empty table karyawan from `source`. No row is dropped:
 *  - ids: branch employees keep theirs, head office employees are numbered after them;
 *  - same NIP and same name on both sides = one person, merged. An active branch record leads, otherwise the
 *    head office record; work location follows the leading record, other blanks are filled from the other one;
 *  - same NIP but another name = two people: the head office one gets "-BO<old id>" behind the NIP.
 * Head office had no status (who left was deleted), so those employees are active.
 */
export async function mergeEmployees(source) {
  const lead = "ORDER BY CASE WHEN klaster = 'frontoffice' AND status_aktif = 1 THEN 0 WHEN klaster = 'backoffice' THEN 1 ELSE 2 END";
  const place = (c) => `NULLIF((array_agg(${c} ${lead}))[1], 'Tidak diketahui')`;
  const filled = (c) => `(array_agg(${c} ${lead}) FILTER (WHERE ${c} <> ''))[1]`;
  const total = (await get(`SELECT COUNT(*) AS n FROM ${source}`)).n;
  const karyawan = await run(`
    INSERT INTO karyawan (id, nip, nama_lengkap, divisi, jabatan, kategori_jabatan, cabang_toko, perusahaan, provinsi, kota, kecamatan,
                          status_aktif, data_sensitif_enc, created_at, updated_at)
    SELECT COALESCE(MIN(id) FILTER (WHERE klaster = 'frontoffice'),
                    MIN(id) + (SELECT COALESCE(MAX(id), 0) FROM ${source} WHERE klaster = 'frontoffice')),
           CASE WHEN bool_or(klaster = 'frontoffice') OR NOT EXISTS (SELECT 1 FROM ${source} f WHERE f.klaster = 'frontoffice' AND f.nip = s.nip)
                THEN nip ELSE nip || '-BO' || MIN(id) END,
           ${filled('nama_lengkap')}, ${filled('divisi')}, ${filled('jabatan')}, ${filled('kategori_jabatan')}, ${place('cabang_toko')},
           ${filled('perusahaan')}, ${place('provinsi')}, ${place('kota')}, ${place('kecamatan')},
           MAX(COALESCE(status_aktif, 1)), ${filled('data_sensitif_enc')}, MIN(created_at), MAX(updated_at)
    FROM ${source} s GROUP BY nip, lower(btrim(nama_lengkap))`);
  const renamed = (await get(`SELECT COUNT(*) AS n FROM karyawan k WHERE NOT EXISTS (SELECT 1 FROM ${source} s WHERE s.nip = k.nip)`)).n;
  return { karyawan, orang_sama_digabung: total - karyawan, nip_kembar_diberi_akhiran_BO: renamed };
}

/** The scopes "frontoffice" and "backoffice" became "karyawan". API keys never had access to head office data. */
export async function convertScopes() {
  await run(`UPDATE api_keys SET scopes = (
      SELECT COALESCE(json_agg(DISTINCT CASE s WHEN 'frontoffice' THEN 'karyawan' ELSE s END), '[]')::text
      FROM json_array_elements_text(scopes::json) s WHERE s <> 'backoffice')
    WHERE scopes LIKE '%office%'`);
  // Tokens carry their scopes, so the old ones end here: everyone signs in once more.
  await run(`UPDATE admin_users SET session_version = session_version + 1,
    scopes = CASE role WHEN 'admin' THEN '["karyawan","transactions"]' ELSE '["karyawan"]' END WHERE scopes LIKE '%office%'`);
}

/** Schema version 1 already had one table, but still split by a column klaster. Runs inside initDb()'s transaction. */
export async function upgradeFrom1() {
  await run('CREATE TABLE karyawan_lama AS SELECT * FROM karyawan');
  await run('DROP TABLE karyawan CASCADE'); // with its two views
  await run('DROP SEQUENCE karyawan_frontoffice_id_seq, karyawan_backoffice_id_seq');
  await run(KARYAWAN);
  const report = await mergeEmployees('karyawan_lama');
  await run("SELECT setval(pg_get_serial_sequence('karyawan', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM karyawan), false)");
  // Merging two records keeps one value per column: then the originals stay for reference.
  if (!report.orang_sama_digabung) await run('DROP TABLE karyawan_lama');
  await run('ALTER TABLE admin_users DROP CONSTRAINT admin_users_role_check');
  await run("UPDATE admin_users SET role = 'karyawan' WHERE role = 'backoffice'");
  await run("ALTER TABLE admin_users ADD CONSTRAINT admin_users_role_check CHECK (role IN ('admin','karyawan'))");
  await convertScopes();
  console.log('[db] skema naik ke versi 2, karyawan frontoffice dan backoffice disatukan:', report);
}
