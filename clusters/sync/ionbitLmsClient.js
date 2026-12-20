// Read-only HTTP client for Ionbit / RajaEmas CRM API v1 LMS endpoints.
// Credentials live strictly in server env (IONBIT_API_BASE_URL, IONBIT_API_KEY) and are never logged.

const DEFAULT_BASE_URL = 'https://emas-crm.ionbit.id/api/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PAGES = 500;

export class IonbitError extends Error {
  constructor(message, { status = null, code = 'IONBIT_ERROR' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function getIonbitConfig() {
  const baseUrl = String(process.env.IONBIT_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.IONBIT_API_KEY || '').trim();
  const allowLocal = process.env.IONBIT_ALLOW_LOCAL === '1';
  return { baseUrl, apiKey, configured: Boolean(apiKey), allowLocal };
}

function assertSafeBaseUrl(baseUrl, allowLocal) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new IonbitError('IONBIT_API_BASE_URL tidak valid', { code: 'INVALID_CONFIG' }); }
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(allowLocal && isLocal && url.protocol === 'http:')) {
    throw new IonbitError('IONBIT_API_BASE_URL wajib memakai https://', { code: 'INVALID_CONFIG' });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ionbitGet(path, params = {}, { maxRetries = 3, retryBaseMs = 2000, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { baseUrl, apiKey, configured, allowLocal } = getIonbitConfig();
  if (!configured) throw new IonbitError('IONBIT_API_KEY belum diisi di .env server', { status: 400, code: 'NOT_CONFIGURED' });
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
        headers: { 'X-API-Key': apiKey, Accept: 'application/json', 'User-Agent': 'rapig-core' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt < maxRetries) { await sleep(Math.min(30_000, retryBaseMs * 2 ** attempt)); continue; }
      throw new IonbitError(`gagal menghubungi Ionbit LMS: ${err.code ?? err.message}`, { code: 'NETWORK_ERROR' });
    }

    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const retryAfterSec = Number(res.headers.get('retry-after') || 0);
      const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : Math.min(30_000, retryBaseMs * 2 ** attempt);
      await sleep(waitMs);
      continue;
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new IonbitError(body?.message || `Ionbit LMS menjawab HTTP ${res.status}`, { status: res.status, code: `HTTP_${res.status}` });
    }
    return body;
  }
}

export async function ionbitGetAllPages(path, params = {}, { perPage = 100, maxPages = MAX_PAGES, onPage, opts = {} } = {}) {
  const allRows = [];
  let lastMeta = null;
  let pages = 0;
  for (let page = 1; page <= maxPages; page++) {
    pages = page;
    const body = await ionbitGet(path, { ...params, per_page: perPage, page }, opts);
    const rows = Array.isArray(body?.data) ? body.data : [];
    lastMeta = body?.meta ?? lastMeta;
    if (onPage) await onPage(rows, body);
    else allRows.push(...rows);
    const current = Number(body?.meta?.current_page ?? page);
    const last = Number(body?.meta?.last_page ?? page);
    if (!rows.length || current >= last) break;
  }
  return { pages, rows: allRows, meta: lastMeta };
}
