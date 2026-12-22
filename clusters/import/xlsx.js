// .xlsx reader: a ZIP of XML files, read with node:zlib only.
import { inflateRawSync } from 'node:zlib';
import { decodeXml, attributes } from './xml.js';

const MAX_ENTRY = 450 * 1024 * 1024; // zip-bomb guard (and below V8's maximum string length)

function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('ZIP rusak');
  const entries = new Map();
  let p = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP rusak');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    entries.set(buf.toString('utf8', p + 46, p + 46 + nameLen), { method, size, local });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return (name) => {
    const e = entries.get(name);
    if (!e) return null;
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const raw = buf.subarray(start, start + e.size);
    const data = e.method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_ENTRY }) : raw;
    const xml = data.toString('utf8');
    // Some writers prefix every element (<x:row>); drop the prefix.
    return /^(<\?[^>]*>\s*)?<\w+:/.test(xml.replace(/^\uFEFF/, '')) ? xml.replace(/<(\/?)\w+:/g, '<$1') : xml;
  };
}

const textRuns = (xml) => decodeXml([...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => m[1]).join(''));

/** Style indexes whose number format shows a date. */
function dateStyles(xml) {
  const custom = new Map([...xml.matchAll(/<numFmt\b([^>]*?)\/?>/g)].map((m) => attributes(m[1])).map((a) => [a.numFmtId, a.formatCode]));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? '';
  const out = new Set();
  [...xfs.matchAll(/<xf\b([^>]*?)\/?>/g)].forEach((m, i) => {
    const id = Number(attributes(m[1]).numFmtId);
    const code = custom.get(String(id))?.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (code && /[ydh]/i.test(code))) out.add(i);
  });
  return out;
}

function excelDate(serial, date1904) {
  const ms = Math.round((serial + (date1904 ? 1462 : 0) - 25569) * 86_400_000);
  const iso = new Date(ms).toISOString();
  return serial % 1 ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

const columnIndex = (ref) => [...ref.replace(/\d+$/, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** Calls onRow(sheetName, lineNumber, record) for every data row; the first filled row of a sheet is its header. */
export function xlsxRows(buffer, onRow) {
  const read = unzip(buffer);
  const workbook = read('xl/workbook.xml');
  if (!workbook) throw new Error('bukan berkas .xlsx (ODS dan ZIP biasa belum didukung)');
  const targets = new Map([...(read('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*?)\/?>/g)]
    .map((m) => attributes(m[1])).map((a) => [a.Id, a.Target.startsWith('/') ? a.Target.slice(1) : `xl/${a.Target}`]));
  const shared = [...(read('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => textRuns(m[1] ?? ''));
  const dates = dateStyles(read('xl/styles.xml') ?? '');
  const date1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(workbook);

  for (const [, raw] of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const sheet = attributes(raw);
    const xml = read(targets.get(sheet['r:id']));
    if (!xml) continue; // chart sheets and the like
    let header = null;
    let line = 0;
    for (const [, rowAttrs, body = ''] of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      line = Number(attributes(rowAttrs).r) || line + 1;
      const cells = [];
      let next = 0;
      for (const [, cellAttrs, inner = ''] of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const a = attributes(cellAttrs);
        const i = a.r ? columnIndex(a.r) : next;
        next = i + 1;
        if (i >= 500) continue;
        let value = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
        if (a.t === 'inlineStr') value = textRuns(inner);
        else if (value === undefined || a.t === 'e') continue;
        else if (a.t === 's') value = shared[Number(value)] ?? '';
        else if (a.t === 'str') value = decodeXml(value);
        else if (a.t === 'b') value = value === '1' ? 'ya' : 'tidak';
        else if (dates.has(Number(a.s))) value = excelDate(Number(value), date1904);
        else value = String(Number(value));
        cells[i] = value;
      }
      if (!cells.some((v) => String(v ?? '').trim() !== '')) continue;
      if (!header) header = cells;
      else onRow(sheet.name, line, Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']).filter(([h]) => h)));
    }
  }
}
