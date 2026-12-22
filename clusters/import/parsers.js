// Raw data file -> [{ source, line, record }]. Supports CSV/TSV, JSON, NDJSON, XML, Excel (.xlsx),
// SQLite, SQL dumps, and any of those gzipped. Nested objects become prefixed columns (a.b -> a_b).
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { xmlRows } from './xml.js';
import { xlsxRows } from './xlsx.js';
import { sqlRows } from './sql.js';
import { HttpError } from '../handlers/common.js';
import { unescapeCell } from '../../shared/csv.js';
import { MAX_IMPORT_ROWS } from '../../shared/limits.js';

const SQLITE_MAGIC = 'SQLite format 3\0';

const bad = (message) => new HttpError(422, 'IMPORT_UNREADABLE', message);

function push(rows, source, line, record) {
  if (rows.length >= MAX_IMPORT_ROWS) throw new HttpError(413, 'IMPORT_TOO_MANY_ROWS', `maksimal ${MAX_IMPORT_ROWS} baris per berkas`);
  rows.push({ source, line, record: flatten(record) });
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);

function flatten(record, prefix = '', depth = 0, out = {}) {
  for (const [k, v] of Object.entries(record)) {
    if (isObject(v) && k !== 'data_tambahan' && depth < 3) flatten(v, `${prefix}${k}_`, depth + 1, out);
    else out[prefix + k] = v;
  }
  return out;
}

/** RFC 4180 parser; the delimiter is whichever candidate is most frequent in the header line. */
export function parseCsv(text) {
  const head = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
  const delim = [',', ';', '\t', '|'].reduce((best, d) => (head.split(d).length > head.split(best).length ? d : best), ',');
  const out = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); out.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (quoted) throw bad('CSV: tanda kutip tidak ditutup');
  if (field !== '' || row.length) { row.push(field); out.push(row); }
  return out;
}

function fromCsv(text) {
  const [header, ...body] = parseCsv(text);
  if (!header || !body.length) throw bad('CSV harus berisi baris judul dan minimal satu baris data');
  const rows = [];
  body.forEach((cells, i) => {
    if (cells.every((c) => c.trim() === '')) return;
    push(rows, 'csv', i + 2, Object.fromEntries(header.map((h, j) => [h, unescapeCell(cells[j] ?? '')])));
  });
  return rows;
}

function fromJson(text) {
  let doc;
  try { doc = JSON.parse(text); } catch {
    // JSON Lines: one object per line.
    try { doc = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch { throw bad('JSON tidak valid'); }
  }
  // Either an array of rows, or an object of named arrays ("tables").
  let tables = Array.isArray(doc) ? [['json', doc]] : Object.entries(doc ?? {}).filter(([, v]) => Array.isArray(v));
  if (!tables.length && isObject(doc) && Object.keys(doc).length) tables = [['json', [doc]]]; // a single record
  const rows = [];
  for (const [name, list] of tables) {
    list.forEach((record, i) => {
      if (record && typeof record === 'object' && !Array.isArray(record)) push(rows, name, i + 1, record);
      else throw bad(`JSON: ${name}[${i}] bukan objek`);
    });
  }
  return rows;
}

function fromSqlite(buffer) {
  const dir = mkdtempSync(join(tmpdir(), 're-import-'));
  let db;
  try {
    const file = join(dir, 'upload.db');
    writeFileSync(file, buffer, { mode: 0o600 });
    db = new DatabaseSync(file, { readOnly: true });
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
                               AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`).all();
    const rows = [];
    for (const { name } of tables) {
      let line = 0;
      for (const record of db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate()) {
        push(rows, name, ++line, record);
      }
    }
    return rows;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad(`SQLite tidak bisa dibaca: ${err.message}`);
  } finally {
    try { db?.close(); } catch { /* never opened */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a reader and reports its failures as "unreadable file". */
function collect(label, read) {
  const rows = [];
  try { read(rows); } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad(`${label} tidak bisa dibaca: ${err.message}`);
  }
  if (!rows.length) throw bad(`${label}: tidak ada baris data`);
  return rows;
}

const MAX_UNZIPPED = 400 * 1024 * 1024;

/** Format is detected from the content, not from the file name. */
export function parseUpload(buffer, { unzipped = false } = {}) {
  if (!buffer.length) throw bad('berkas kosong');
  const magic = buffer.subarray(0, 16).toString('latin1');
  if (magic === SQLITE_MAGIC) return { format: 'sqlite', rows: fromSqlite(buffer) };
  if (magic.startsWith('\x1f\x8b') && !unzipped) {
    let data;
    try { data = gunzipSync(buffer, { maxOutputLength: MAX_UNZIPPED }); } catch { throw bad('gzip rusak atau isinya terlalu besar'); }
    return parseUpload(data, { unzipped: true });
  }
  if (magic.startsWith('PK')) {
    return { format: 'xlsx', rows: collect('Excel', (rows) => xlsxRows(buffer, (sheet, line, record) => push(rows, sheet, line, record))) };
  }
  if (magic.startsWith('\xd0\xcf\x11\xe0')) throw bad('Excel lama (.xls) belum didukung — simpan sebagai .xlsx atau CSV');
  if (magic.startsWith('PGDMP')) throw bad('dump PostgreSQL format biner belum didukung — gunakan pg_dump --format=plain');
  if (buffer.includes(0)) throw bad('berkas biner tidak dikenal (gunakan CSV, JSON, XML, XLSX, SQL, atau SQLite)');
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (/^\s*[[{]/.test(text)) return { format: 'json', rows: fromJson(text) };
  if (/^\s*<(!doctype html|html)/i.test(text)) throw bad('isinya halaman HTML, bukan data');
  if (/^\s*</.test(text)) {
    return { format: 'xml', rows: collect('XML', (rows) => xmlRows(text).forEach(({ source, record }, i) => push(rows, source, i + 1, record))) };
  }
  if (/^\s*(--|\/\*|#|(CREATE|INSERT|REPLACE|SET|BEGIN|PRAGMA|DROP|LOCK|USE|COPY|START|SELECT)\b)/i.test(text)
      && /^\s*(INSERT\s|REPLACE\s+INTO|COPY\s|CREATE\s+TABLE)/im.test(text)) {
    let line = 0;
    return { format: 'sql', rows: collect('SQL', (rows) => sqlRows(text, (table, record) => push(rows, table, ++line, record))) };
  }
  return { format: 'csv', rows: fromCsv(text) };
}
