// SQL dump reader (MySQL/MariaDB, PostgreSQL, SQLite). The SQL is only read, never executed:
// rows come from INSERT ... VALUES and PostgreSQL COPY ... FROM stdin.
const SKIP = /(?:\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)+/y;
const PLAIN = /'[^']*(?:''[^']*)*'/y;
const ESCAPED = /'[^'\\]*(?:(?:\\[\s\S]|'')[^'\\]*)*'/y;
const OTHER = /"[^"]*(?:""[^"]*)*"|`[^`]*`|\[[^\]\n]*\]|(\$\w*\$)[\s\S]*?\1|[\w.$+]+|-(?!-)|\S/y;
const MYSQL_ESCAPES = { n: '\n', r: '\r', t: '\t', 0: '\0' };
const COPY_ESCAPES = { n: '\n', r: '\r', t: '\t' };
const NOT_COLUMN = new Set(['PRIMARY', 'KEY', 'UNIQUE', 'CONSTRAINT', 'FOREIGN', 'INDEX', 'CHECK', 'FULLTEXT', 'SPATIAL', 'EXCLUDE', 'LIKE']);

const name = (t = '') => t.replace(/^["`[]|["`\]]$/g, '');

/** Calls onRow(table, record) for every row in the dump. */
export function sqlRows(text, onRow) {
  const backslash = text.includes('`') || /(MySQL|MariaDB) dump/i.test(text.slice(0, 2000));
  const string = backslash ? ESCAPED : PLAIN;
  const columnsOf = new Map();
  let pos = 0;

  const match = (re) => {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (m) pos = re.lastIndex;
    return m?.[0];
  };
  const next = () => {
    match(SKIP);
    if (pos >= text.length) return null;
    if (text[pos] !== "'") return match(OTHER);
    const s = match(string);
    if (!s) throw new Error('tanda kutip tidak ditutup');
    return s;
  };
  const unquote = (s) => (backslash
    ? s.slice(1, -1).replace(/''|\\([\s\S])/g, (m, c) => (c === undefined ? "'" : MYSQL_ESCAPES[c] ?? c))
    : s.slice(1, -1).replaceAll("''", "'"));

  /** Reads "( a, b(1,2), 'c' )" after the "(" and returns the tokens of each item. */
  const list = () => {
    const items = [[]];
    for (let depth = 0, t = next(); t !== null; t = next()) {
      if (t === ')' && depth === 0) return items;
      if (t === ',' && depth === 0) { items.push([]); continue; }
      if (t === '(') depth++;
      if (t === ')') depth--;
      items[items.length - 1].push(t);
    }
    throw new Error('kurung tidak ditutup');
  };
  const value = (tokens) => {
    const quoted = tokens.find((t) => t[0] === "'");
    if (quoted) return unquote(quoted);
    const s = tokens.join('');
    return /^null$/i.test(s) ? '' : s;
  };
  const record = (columns, values) => Object.fromEntries(values.map((v, i) => [columns?.[i] ?? `kolom_${i + 1}`, v]));
  const tableName = (first) => {
    let t = first;
    // "schema"."table" arrives as separate tokens.
    while (text[pos] === '.' || t?.endsWith('.')) { const part = next(); t = part === '.' ? next() : part; }
    return name(t?.split('.').pop());
  };
  const toEnd = (t) => { while (t !== null && t !== ';') t = next(); };

  function copyData(table, columns) {
    pos = text.indexOf('\n', pos) + 1;
    while (pos > 0 && pos < text.length) {
      let end = text.indexOf('\n', pos);
      if (end < 0) end = text.length;
      const line = text.slice(pos, end).replace(/\r$/, '');
      pos = end + 1;
      if (line === '\\.') return;
      onRow(table, record(columns, line.split('\t').map((c) => (c === '\\N' ? '' : c.replace(/\\(.)/g, (m, e) => COPY_ESCAPES[e] ?? e)))));
    }
  }

  for (let t = next(); t !== null; t = next()) {
    const word = t.toUpperCase();
    if (word === 'CREATE') {
      let k = next();
      while (k !== null && k !== ';' && k.toUpperCase() !== 'TABLE') k = k.toUpperCase() === 'VIEW' || k === '(' ? ';' : next();
      if (k === ';' || k === null) continue;
      let first = next();
      if (first?.toUpperCase() === 'IF') { next(); next(); first = next(); }
      const table = tableName(first);
      k = next();
      if (k === '(') columnsOf.set(table, list().filter((i) => i.length && !NOT_COLUMN.has(i[0].toUpperCase())).map((i) => name(i[0])));
      toEnd(next());
    } else if (word === 'INSERT' || word === 'REPLACE') {
      let k = next();
      while (k !== null && k !== ';' && k.toUpperCase() !== 'INTO') k = next();
      if (k === ';' || k === null) continue;
      const table = tableName(next());
      let columns = columnsOf.get(table);
      k = next();
      if (k === '(') { columns = list().map((i) => name(i[0])); k = next(); }
      if (k?.toUpperCase() === 'VALUES') {
        for (k = next(); k === '('; k = next()) {
          onRow(table, record(columns, list().map(value)));
          if ((k = next()) !== ',') break;
        }
      }
      toEnd(k);
    } else if (word === 'COPY') {
      const table = tableName(next());
      let columns = columnsOf.get(table);
      let k = next();
      if (k === '(') { columns = list().map((i) => name(i[0])); k = next(); }
      const fromStdin = k?.toUpperCase() === 'FROM' && next()?.toLowerCase() === 'stdin';
      toEnd(next());
      if (fromStdin) copyData(table, columns);
    } else toEnd(t);
  }
}
