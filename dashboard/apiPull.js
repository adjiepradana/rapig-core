// Pulls records from an external application's API. Runs on the server with a URL typed by an admin,
// so it must not become a door into this machine: loopback and link-local addresses are refused,
// redirects are not followed and later pages must stay on the same origin.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import { MAX_IMPORT_BYTES } from '../shared/limits.js';

const MAX_PAGES = 1000;
const REQUEST_TIMEOUT = 60_000;
const TOTAL_TIMEOUT = 150_000; // the import itself still has to fit in the browser's 5 minutes
const LIST_KEYS = ['data', 'items', 'results', 'records', 'rows'];

export class PullError extends Error {}

const blocked = new BlockList();
const lan = new BlockList();
for (const [net, bits, type] of [['0.0.0.0', 8, 'ipv4'], ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['224.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6']]) blocked.addSubnet(net, bits, type);
for (const [net, bits, type] of [['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['fc00::', 7, 'ipv6']]) lan.addSubnet(net, bits, type);

/** Applies to the address actually connected to, so a DNS name cannot smuggle in a refused one. */
function checkAddress(address, secure) {
  if (process.env.RAPIG_PULL_ALLOW_LOCAL === '1') return;
  const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  if (blocked.check(address, type)) {
    throw new PullError('alamat lokal (localhost / link-local) ditolak; set RAPIG_PULL_ALLOW_LOCAL=1 bila aplikasinya ada di server ini');
  }
  if (!secure && !lan.check(address, type)) throw new PullError('API di internet harus memakai https:// (http hanya untuk jaringan lokal)');
}

function parseUrl(raw, base) {
  let url;
  try { url = new URL(raw, base); } catch { throw new PullError('URL tidak valid'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new PullError('URL harus http:// atau https://');
  if (url.username || url.password) throw new PullError('jangan taruh password di URL; pakai header');
  return url;
}

function get(url, headers, signal, budget) {
  const secure = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) checkAddress(host, secure);
  const lookup = (name, options, callback) => dns.lookup(name, options, (err, address, family) => {
    if (err) return callback(err);
    try { for (const a of Array.isArray(address) ? address : [{ address }]) checkAddress(a.address, secure); }
    catch (refused) { return callback(refused); }
    return callback(null, address, family);
  });

  return new Promise((resolve, reject) => {
    const fail = (err) => reject(err instanceof PullError ? err
      : new PullError(signal.aborted ? 'waktu penarikan habis' : `gagal menghubungi API: ${err.code ?? err.message}`));
    const req = (secure ? https : http).get(url, {
      headers: { accept: 'application/json, text/csv, */*', 'accept-encoding': 'identity', 'user-agent': 'rapig-core', ...headers },
      lookup, agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode > 299) {
        res.destroy();
        const to = res.headers.location ? ` (dialihkan ke ${res.headers.location.slice(0, 200)}; pakai URL itu)` : '';
        return reject(new PullError(`API menjawab HTTP ${res.statusCode}${to}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > budget) { req.destroy(); reject(new PullError('data dari API melebihi batas 100 MB')); } else chunks.push(c);
      });
      res.on('error', fail);
      res.on('end', () => {
        try {
          const decode = { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync }[res.headers['content-encoding']];
          const body = Buffer.concat(chunks);
          resolve({ body: decode ? decode(body, { maxOutputLength: budget }) : body, headers: res.headers });
        } catch { reject(new PullError('respons terkompresi rusak atau melebihi batas')); }
      });
    });
    req.on('error', fail);
  });
}

const walk = (doc, path) => path.split('.').reduce((v, k) => (v !== null && typeof v === 'object' && Object.hasOwn(v, k) ? v[k] : undefined), doc);

/** The array of records inside a response; `path` such as "data.items" says where when it cannot be guessed. */
export function findList(doc, path = '') {
  if (path) {
    const found = walk(doc, path);
    if (!Array.isArray(found)) throw new PullError(`"${path}" bukan daftar di respons API`);
    return found;
  }
  if (Array.isArray(doc)) return doc;
  for (const key of LIST_KEYS) {
    if (Array.isArray(doc?.[key])) return doc[key];
    for (const inner of LIST_KEYS) if (Array.isArray(doc?.[key]?.[inner])) return doc[key][inner];
  }
  const arrays = Object.values(doc ?? {}).filter(Array.isArray);
  if (arrays.length === 1) return arrays[0];
  throw new PullError(`daftar data tidak ditemukan; isi "Lokasi data". Kunci yang ada: ${Object.keys(doc ?? {}).slice(0, 20).join(', ')}`);
}

function nextLink(headers, doc) {
  const header = /<([^>]*)>\s*;[^,]*rel="?next"?/.exec(headers.link ?? '')?.[1];
  const inBody = ['next', 'links.next', 'next_page_url', 'pagination.next'].map((p) => walk(doc, p))
    .find((v) => typeof v === 'string' && /^(https?:\/\/|\/|\?)/.test(v));
  return header ?? inBody ?? null;
}

function cleanHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (['host', 'content-length', 'connection', 'transfer-encoding'].includes(name.toLowerCase())) continue;
    try { http.validateHeaderName(name); http.validateHeaderValue(name, String(value)); }
    catch { throw new PullError(`header tidak valid: ${name.slice(0, 50)}`); }
    out[name.toLowerCase()] = String(value);
  }
  return out;
}

/**
 * Returns { buffer, pages, source }. JSON pages are merged into one array; any other format
 * (CSV, XML, XLSX, ...) is handed to the importer as it is.
 */
export async function pullApi({ url, headers, path = '', pageParam = '' }) {
  let next = parseUrl(String(url ?? ''));
  const origin = next.origin;
  const source = origin + next.pathname; // without the query string, which may carry a token
  const sent = cleanHeaders(headers);
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT);
  let page = pageParam ? Number(next.searchParams.get(pageParam) ?? 1) || 1 : 0;
  if (pageParam) next.searchParams.set(pageParam, page);

  const records = [];
  let budget = MAX_IMPORT_BYTES;
  let previous = null;
  let prevOffset = -1;
  for (let pages = 1; ; pages++) {
    const res = await get(next, sent, signal, budget);
    budget -= res.body.length;
    const text = res.body.toString('utf8', 0, 64).replace(/^﻿/, '').trimStart();
    if (!text.startsWith('{') && !text.startsWith('[')) {
      if (pages > 1 || pageParam || nextLink(res.headers)) throw new PullError('halaman bertingkat hanya didukung untuk API JSON');
      return { buffer: res.body, pages, source };
    }
    let doc;
    try { doc = JSON.parse(res.body.toString('utf8').replace(/^﻿/, '')); } catch {
      if (pages === 1) return { buffer: res.body, pages, source }; // JSON Lines
      throw new PullError(`halaman ${pages} bukan JSON yang valid`);
    }
    const list = findList(doc, path);
    // APIs that ignore an out-of-range page number repeat the last one.
    const current = pageParam ? JSON.stringify(list) : null;
    if (pageParam && (!list.length || current === previous)) return done(records, pages - 1, source);
    previous = current;
    for (const record of list) records.push(record);

    const meta = doc?.meta;
    const hasMetaPage = meta && typeof meta.current_page === 'number' && typeof meta.last_page === 'number';
    if (hasMetaPage && meta.current_page >= meta.last_page) return done(records, pages, source);
    const hasMetaNext = hasMetaPage && list.length > 0 && meta.current_page < meta.last_page;

    const link = pageParam || hasMetaNext ? null : nextLink(res.headers, doc);
    const hasOffsetNext = !pageParam && !hasMetaNext && !link && typeof doc?.total === 'number' && typeof doc?.offset === 'number'
      && list.length > 0 && doc.offset > prevOffset && doc.offset + list.length < doc.total;
    if (!pageParam && !hasMetaNext && !link && !hasOffsetNext) return done(records, pages, source);
    if (pages >= MAX_PAGES) throw new PullError(`lebih dari ${MAX_PAGES} halaman; perbesar jumlah data per halaman`);
    if (pageParam || hasMetaNext) {
      const param = pageParam || 'page';
      page = hasMetaNext ? meta.current_page + 1 : page + 1;
      next.searchParams.set(param, String(page));
    } else if (hasOffsetNext) {
      prevOffset = doc.offset;
      const url2 = new URL(next.href);
      url2.searchParams.set('offset', String(doc.offset + list.length));
      if (!url2.searchParams.has('limit') && typeof doc.limit === 'number' && doc.limit > 0) {
        url2.searchParams.set('limit', String(doc.limit));
      }
      next = url2;
    } else {
      const url2 = parseUrl(link, next);
      if (url2.origin !== origin) throw new PullError('halaman berikutnya menunjuk ke server lain; ditolak');
      if (url2.href === next.href) throw new PullError('API menunjuk ke halaman yang sama terus-menerus');
      next = url2;
    }
  }
}

function done(records, pages, source) {
  if (!records.length) throw new PullError('API tidak mengembalikan data');
  return { buffer: Buffer.from(JSON.stringify(records)), pages, source };
}
