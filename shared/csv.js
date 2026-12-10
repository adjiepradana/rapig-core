// Cells that a spreadsheet would execute as a formula are prefixed with an apostrophe;
// the CSV importer removes it again.
const FORMULA = /^[=+\-@\t\r]/;

export function toCsv(rows) {
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (typeof v === 'string' && FORMULA.test(s)) s = `'${s}`;
    return /[",;\t|\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((line) => line.map(cell).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}

export const unescapeCell = (s) => (s[0] === "'" && FORMULA.test(s.slice(1)) ? s.slice(1) : s);
