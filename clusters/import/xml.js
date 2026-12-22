// Minimal XML reader (no DTD, no custom entities) and the XML -> rows conversion.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export const decodeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, e) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()];
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

export const attributes = (s) => {
  const out = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decodeXml(m[2] ?? m[3]);
  return out;
};

const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|</g;

function parseTree(text) {
  const root = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const [, cdata, close, open, attrs, selfClosing, chars] of text.matchAll(TOKEN)) {
    const top = stack[stack.length - 1];
    if (open) {
      const node = { name: open, attrs: attributes(attrs), children: [], text: '' };
      top.children.push(node);
      if (!selfClosing) {
        if (stack.length > 20) throw new Error('XML terlalu dalam');
        stack.push(node);
      }
    } else if (close) {
      if (stack.length === 1 || top.name !== close) throw new Error(`tag </${close}> tidak berpasangan`);
      stack.pop();
    } else if (cdata !== undefined) top.text += cdata;
    else if (chars !== undefined) top.text += decodeXml(chars);
  }
  if (stack.length !== 1 || !root.children.length) throw new Error('struktur tidak lengkap');
  return root.children[0];
}

function flatten(node, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(node.attrs)) if (!k.startsWith('xmlns')) out[prefix + k] ??= v;
  for (const child of node.children) {
    if (child.children.length || Object.keys(child.attrs).length) flatten(child, `${prefix}${child.name}_`, out);
    if (!child.children.length && child.text.trim()) out[prefix + child.name] ??= child.text.trim();
  }
  return out;
}

/** [{ source, record }]: wrappers around the list are skipped, then every child element is one row. */
export function xmlRows(text) {
  let node = parseTree(text);
  while (node.children.length === 1 && node.children[0].children.some((c) => c.children.length || Object.keys(c.attrs).length)) {
    node = node.children[0];
  }
  return node.children.map((child) => ({ source: child.name, record: flatten(child) }));
}
