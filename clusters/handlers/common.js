// Shared helpers for the cluster repositories.

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what = 'resource') => new HttpError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg) => new HttpError(403, 'FORBIDDEN', msg);

/** Field validator. spec: { field: { type, required, enum, max, min, pattern, trim } } */
export function validate(body, spec, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_BODY', 'JSON object body required');
  }
  const out = {};
  const errors = [];
  for (const [field, rule] of Object.entries(spec)) {
    let v = body[field];
    if (v === undefined || v === null || v === '') {
      if (rule.required && !partial) errors.push(`${field} is required`);
      continue;
    }
    switch (rule.type) {
      case 'string':
        if (typeof v !== 'string') { errors.push(`${field} must be a string`); continue; }
        v = v.trim().replace(/\s+/g, ' ');
        if (rule.lower) v = v.toLowerCase();
        if (rule.upper) v = v.toUpperCase();
        if (v.length > (rule.max ?? 200)) { errors.push(`${field} too long (max ${rule.max ?? 200})`); continue; }
        if (rule.pattern && !rule.pattern.test(v)) { errors.push(`${field} has invalid format`); continue; }
        break;
      case 'int':
        v = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v;
        if (!Number.isSafeInteger(v)) { errors.push(`${field} must be an integer`); continue; }
        break;
      case 'number':
        v = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${field} must be a number`); continue; }
        break;
      case 'bool':
        if (v === true || v === 1 || v === '1' || v === 'true') v = 1;
        else if (v === false || v === 0 || v === '0' || v === 'false') v = 0;
        else { errors.push(`${field} must be boolean`); continue; }
        break;
      case 'object':
        if (typeof v !== 'object' || Array.isArray(v)) { errors.push(`${field} must be an object`); continue; }
        if (JSON.stringify(v).length > (rule.maxBytes ?? 4096)) { errors.push(`${field} too large`); continue; }
        break;
      default:
        throw new Error(`unknown rule type ${rule.type}`);
    }
    if (rule.enum && !rule.enum.includes(v)) { errors.push(`${field} must be one of ${rule.enum.join(', ')}`); continue; }
    if (rule.min !== undefined && v < rule.min) { errors.push(`${field} must be >= ${rule.min}`); continue; }
    if (rule.max !== undefined && rule.type !== 'string' && v > rule.max) { errors.push(`${field} must be <= ${rule.max}`); continue; }
    out[field] = v;
  }
  if (errors.length) throw new HttpError(422, 'VALIDATION_FAILED', 'validation failed', errors);
  if (partial && Object.keys(out).length === 0) throw new HttpError(422, 'VALIDATION_FAILED', 'no updatable fields supplied');
  return out;
}

export function pagination(query, { defLimit = 50, maxLimit = 500 } = {}) {
  const limit = Math.min(Math.max(parseInt(query.get('limit') ?? defLimit, 10) || defLimit, 1), maxLimit);
  const offset = Math.max(parseInt(query.get('offset') ?? 0, 10) || 0, 0);
  return { limit, offset };
}

/**
 * Builds a parameterized PostgreSQL WHERE clause from exact-match filters in the querystring.
 * Column names come from the allowlist only; values are always bound parameters ($1, $2, ...).
 */
export function buildWhere(query, exactCols, { like = null, extra = [] } = {}) {
  const clauses = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };
  for (const col of exactCols) {
    const v = query.get(col);
    if (v !== null && v !== '') clauses.push(`${col} = ${push(v)}`);
  }
  if (like) {
    const q = query.get('q');
    if (q) {
      const p = push(`%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      clauses.push(`(${like.map((c) => `${c} ILIKE ${p} ESCAPE '\\'`).join(' OR ')})`);
    }
  }
  for (const [sqlOrFn, ...vals] of extra) {
    const placeholders = vals.map(push);
    clauses.push(typeof sqlOrFn === 'function' ? sqlOrFn(...placeholders) : sqlOrFn);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export const parseId = (s) => {
  if (!/^\d{1,15}$/.test(s ?? '')) throw new HttpError(400, 'INVALID_ID', 'id must be a positive integer');
  return Number(s);
};

export const isUniqueViolation = (err) => err?.code === '23505';

export const nowIso = () => new Date().toISOString();
