// Read-only HTTP client for Monitoring CS API (v1.10.0).
// Credentials live strictly in server env (MONITORING_CS_API_BASE_URL, MONITORING_CS_API_KEY) and are never logged.

const DEFAULT_BASE_URL = 'https://monitor-cs.rajaemas.cloud/api/crm/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CURSOR_PAGES = 2000;

export class MoncsError extends Error {
  constructor(message, { status = null, code = 'MONCS_ERROR' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function getMoncsConfig() {
  const baseUrl = String(process.env.MONITORING_CS_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.MONITORING_CS_API_KEY || '').trim();
  const allowLocal = process.env.MONITORING_CS_ALLOW_LOCAL === '1';
  return { baseUrl, apiKey, configured: Boolean(apiKey), allowLocal };
}

function assertSafeBaseUrl(baseUrl, allowLocal) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new MoncsError('MONITORING_CS_API_BASE_URL tidak valid', { code: 'INVALID_CONFIG' }); }
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(allowLocal && isLocal && url.protocol === 'http:')) {
    throw new MoncsError('MONITORING_CS_API_BASE_URL wajib memakai https://', { code: 'INVALID_CONFIG' });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function moncsGet(path, params = {}, { maxRetries = 3, retryBaseMs = 5000, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { baseUrl, apiKey, configured, allowLocal } = getMoncsConfig();
  if (!configured) throw new MoncsError('MONITORING_CS_API_KEY belum diisi di environment server', { status: 400, code: 'NOT_CONFIGURED' });
  assertSafeBaseUrl(baseUrl, allowLocal);

  const url = new URL(baseUrl + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          'User-Agent': 'rapig-core',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(Math.min(60_000, retryBaseMs * 2 ** attempt));
        continue;
      }
      throw new MoncsError(`gagal menghubungi Monitoring CS: ${err.code ?? err.message}`, { code: 'NETWORK_ERROR' });
    }

    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const retryAfterSec = Number(res.headers.get('retry-after') || 0);
      const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : Math.min(60_000, retryBaseMs * 2 ** attempt);
      await sleep(waitMs);
      continue;
    }

    let body = {};
    try { body = await res.json(); } catch { body = {}; }
    if (!res.ok) {
      const code = body?.error?.code || (res.status === 401 ? 'unauthorized' : `HTTP_${res.status}`);
      const msg = body?.error?.message || `Monitoring CS menjawab HTTP ${res.status}`;
      throw new MoncsError(msg, { status: res.status, code });
    }
    return body;
  }
}

export const checkConnection = (opts) => moncsGet('/me', {}, opts);
export const fetchBranches = (opts) => moncsGet('/branches', {}, opts);

/**
 * Cursor sync engine for Monitoring CS incremental resources (/customers, /visits, /google-reviews, /queue-calls, /ionbit-visits).
 * Keeps params identical across cursor pages and only returns next_updated_since after has_more === false.
 * Supports resuming from `startCursor` and bounding a single batch with `maxPages`.
 */
export async function fetchCursorPages(resource, { updatedSince = null, startCursor = null, params = {}, limit = 200, maxPages = MAX_CURSOR_PAGES, onPage, opts = {} }) {
  let cursor = startCursor;
  let pages = 0;
  let totalRows = 0;
  for (;;) {
    pages++;
    const query = { ...params, limit, ...(updatedSince ? { updated_since: updatedSince } : {}), ...(cursor ? { cursor } : {}) };
    const body = await moncsGet(`/${resource}`, query, opts);
    const rows = Array.isArray(body?.data) ? body.data : [];
    totalRows += rows.length;
    if (onPage) await onPage(rows, body);
    if (!body?.has_more) {
      return { pages, totalRows, nextUpdatedSince: body?.next_updated_since ?? null, nextCursor: null, hasMore: false };
    }
    if (!body?.next_cursor) throw new MoncsError(`Monitoring CS tidak mengirim next_cursor untuk ${resource}`, { code: 'BAD_CURSOR' });
    cursor = body.next_cursor;
    if (pages >= maxPages) {
      return { pages, totalRows, nextUpdatedSince: null, nextCursor: cursor, hasMore: true };
    }
  }
}
