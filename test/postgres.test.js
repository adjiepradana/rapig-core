// Unit tests for PostgreSQL DDL, query builder, and schema isolation (runs without a live DB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWhere } from '../clusters/handlers/common.js';
import { buildSchemaDdl, schemaOf } from '../clusters/dbManager.js';
import { buildRollupDdl } from '../clusters/rollups.js';

test('buildWhere generates positional $1..$n PostgreSQL placeholders and ILIKE search', () => {
  const q = new URLSearchParams({ provinsi: 'Bali', q: '100%_test', status_aktif: '1' });
  const { where, params } = buildWhere(q, ['provinsi', 'kota', 'status_aktif'], {
    like: ['nama_lengkap', 'nip'],
    extra: [[(p) => `cabang_toko = ${p}`, 'Sunter']],
  });
  assert.equal(
    where,
    `WHERE provinsi = $1 AND status_aktif = $2 AND (nama_lengkap ILIKE $3 ESCAPE '\\' OR nip ILIKE $3 ESCAPE '\\') AND cabang_toko = $4`,
  );
  assert.deepEqual(params, ['Bali', '1', '%100\\%\\_test%', 'Sunter']);
});

test('PostgreSQL DDL covers all 4 schemas, BIGSERIAL/IDENTITY, append-only & rollup triggers', () => {
  const ddl = buildSchemaDdl().join('\n');
  for (const s of ['control', 'frontoffice', 'backoffice', 'transactions']) {
    assert.match(ddl, new RegExp(`CREATE SCHEMA IF NOT EXISTS "${schemaOf(s)}"`));
  }
  assert.match(ddl, /nominal\s+BIGINT NOT NULL/);
  assert.match(ddl, /trg_gt_no_delete/);
  assert.match(ddl, /trg_at_no_delete/);
  assert.doesNotMatch(ddl, /WITHOUT ROWID|AUTOINCREMENT|COLLATE NOCASE/i);

  const rollup = buildRollupDdl(schemaOf('transactions')).join('\n');
  assert.match(rollup, /trg_rollup_user_move/);
  assert.match(rollup, /IS DISTINCT FROM/);
});
