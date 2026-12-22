// Dashboard static files: read once at start-up, pre-compressed (brotli + gzip), ETag + 304,
// and content-hashed URLs (?v=) for CSS/JS so browsers may cache them as immutable for a year.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, extname } from 'node:path';
import { brotliCompressSync, gzipSync, constants as z } from 'node:zlib';

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };
const COMPRESSIBLE = new Set(['.html', '.css', '.js']);
const hash = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);

export function loadAssets(dir, routes) {
  const files = new Map();
  for (const file of new Set(Object.values(routes))) files.set(file, readFileSync(join(dir, file)));
  const version = {};
  for (const [file, buf] of files) if (['.css', '.js'].includes(extname(file))) version[`/${file}`] = hash(buf);

  const assets = new Map();
  for (const [path, file] of Object.entries(routes)) {
    let body = files.get(file);
    const ext = extname(file);
    if (ext === '.html') {
      let html = body.toString('utf8');
      for (const [url, v] of Object.entries(version)) html = html.replaceAll(`"${url}"`, `"${url}?v=${v}"`);
      body = Buffer.from(html);
    }
    const compress = COMPRESSIBLE.has(ext) && body.length >= 1024;
    assets.set(path, {
      type: MIME[ext], body, etag: `"${hash(body)}"`,
      br: compress ? brotliCompressSync(body, { params: { [z.BROTLI_PARAM_QUALITY]: 11 } }) : null,
      gz: compress ? gzipSync(body, { level: 9 }) : null,
      version: version[path] ?? null,
      kind: ext === '.html' ? 'html' : ext === '.woff2' ? 'font' : 'versioned',
    });
  }
  return assets;
}

/** Returns { status, headers, body } for a GET of a known asset. */
export function respond(asset, req, query) {
  const ae = String(req.headers['accept-encoding'] ?? '');
  const enc = asset.br && /(^|[\s,])br\s*(,|;|$)/i.test(ae) ? 'br' : asset.gz && /(^|[\s,])gzip\s*(,|;|$)/i.test(ae) ? 'gzip' : null;
  const body = enc === 'br' ? asset.br : enc === 'gzip' ? asset.gz : asset.body;
  const immutable = asset.kind === 'versioned' && query.get('v') === asset.version;
  const headers = {
    'content-type': asset.type,
    // html and unversioned requests must revalidate (cheap 304); a matching ?v= can never go stale.
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : asset.kind === 'font' ? 'public, max-age=2592000' : 'no-cache',
    etag: asset.etag, vary: 'accept-encoding',
  };
  if (enc) headers['content-encoding'] = enc;
  if (req.headers['if-none-match'] === asset.etag) return { status: 304, headers, body: null };
  headers['content-length'] = body.length;
  return { status: 200, headers, body };
}
