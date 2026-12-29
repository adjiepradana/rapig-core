// Cells that a spreadsheet would execute as a formula are prefixed with an apostrophe;
// the CSV importer removes it again.
const FORMULA = /^[=+\-@\t\r]/;

export function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (typeof v === 'string' && FORMULA.test(s)) s = `'${s}`;
  return /[",;\t|\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export const csvLine = (values) => `${values.map(csvCell).join(',')}\r\n`;

export function toCsv(rows) {
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return `\uFEFF${[columns, ...rows.map((r) => columns.map((c) => r[c]))].map(csvLine).join('')}`;
}

export const unescapeCell = (s) => (s[0] === "'" && FORMULA.test(s.slice(1)) ? s.slice(1) : s);
