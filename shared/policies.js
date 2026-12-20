// Load / validate / atomically persist config/policies.json.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { POLICIES_PATH } from './secrets.js';

export const CLUSTERS = ['karyawan', 'transactions', 'outlets', 'customer_services', 'monitoring_cs', 'products', 'lms'];
const DEFAULT_OPEN_READONLY_POLICY = {
  enabled: true,
  timeoutMs: 5000,
  maxUploadBytes: 1048576,
  ingressBytesPerSec: 0,
  bandwidthBytesPerSec: 0,
  operatingHours: { enabled: false, start: '00:00', end: '24:00' },
  ipWhitelist: [],
  auth: ['apikey', 'jwt'],
  requireNonce: true,
  rateLimit: { windowMs: 60000, max: 600 },
  ipWhitelistJwt: [],
};
const AUTH_METHODS = ['apikey', 'jwt'];
const HHMM = /^([01]\d|2[0-4]):([0-5]\d)$/;

const intIn = (v, min, max, name, errors) => {
  if (!Number.isInteger(v) || v < min || v > max) errors.push(`${name} must be an integer in [${min}, ${max}]`);
};

function validateCidr(entry) {
  if (typeof entry !== 'string') return false;
  const [ip, bits] = entry.split('/');
  if (ip.includes(':')) return bits === undefined || (/^\d+$/.test(bits) && +bits <= 128);
  const oct = ip.split('.');
  if (oct.length !== 4 || !oct.every((o) => /^\d{1,3}$/.test(o) && +o <= 255)) return false;
  return bits === undefined || (/^\d+$/.test(bits) && +bits <= 32);
}

/** Returns { ok, errors, value } — value is a normalized deep copy. */
export function validatePolicies(input) {
  const errors = [];
  if (!input || typeof input !== 'object') return { ok: false, errors: ['policies must be an object'] };
  const p = structuredClone(input);
  const g = p.global ?? (errors.push('global missing'), {});
  if (typeof g.timezone !== 'string') errors.push('global.timezone must be a string');
  else {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: g.timezone }); } catch { errors.push('global.timezone invalid'); }
  }
  g.trustProxy = Boolean(g.trustProxy);
  intIn(g.maxClockSkewMs, 1000, 3_600_000, 'global.maxClockSkewMs', errors);
  intIn(g.rateLimit?.windowMs, 1000, 3_600_000, 'global.rateLimit.windowMs', errors);
  intIn(g.rateLimit?.max, 1, 1_000_000, 'global.rateLimit.max', errors);

  if (!p.clusters || typeof p.clusters !== 'object') errors.push('clusters missing');
  for (const name of CLUSTERS) {
    const c = p.clusters?.[name];
    const pre = `clusters.${name}`;
    if (!c) { errors.push(`${pre} missing`); continue; }
    c.enabled = c.enabled !== false;
    intIn(c.timeoutMs, 100, 120_000, `${pre}.timeoutMs`, errors);
    intIn(c.maxUploadBytes, 0, 50 * 1024 * 1024, `${pre}.maxUploadBytes`, errors);
    intIn(c.ingressBytesPerSec, 0, 1024 ** 3, `${pre}.ingressBytesPerSec`, errors);
    intIn(c.bandwidthBytesPerSec, 0, 1024 ** 3, `${pre}.bandwidthBytesPerSec`, errors);
    const oh = c.operatingHours;
    if (!oh || typeof oh !== 'object') errors.push(`${pre}.operatingHours missing`);
    else {
      oh.enabled = Boolean(oh.enabled);
      if (!HHMM.test(oh.start ?? '') || !HHMM.test(oh.end ?? '')) errors.push(`${pre}.operatingHours start/end must be HH:MM`);
    }
    if (!Array.isArray(c.ipWhitelist) || !c.ipWhitelist.every(validateCidr)) errors.push(`${pre}.ipWhitelist must be an array of IPs/CIDRs`);
    c.ipWhitelistJwt ??= []; // extra limit for signed-in users, e.g. the office network; API keys are not affected
    if (!Array.isArray(c.ipWhitelistJwt) || !c.ipWhitelistJwt.every(validateCidr)) errors.push(`${pre}.ipWhitelistJwt must be an array of IPs/CIDRs`);
    if (!Array.isArray(c.auth) || c.auth.length === 0 || !c.auth.every((a) => AUTH_METHODS.includes(a))) {
      errors.push(`${pre}.auth must be a non-empty subset of ${AUTH_METHODS.join(',')}`);
    }
    c.requireNonce = Boolean(c.requireNonce);
    intIn(c.rateLimit?.windowMs, 1000, 3_600_000, `${pre}.rateLimit.windowMs`, errors);
    intIn(c.rateLimit?.max, 1, 1_000_000, `${pre}.rateLimit.max`, errors);
  }
  return { ok: errors.length === 0, errors, value: p };
}

/**
 * Files written before frontoffice and backoffice became "karyawan". Branch apps keep the frontoffice rules;
 * the IP whitelist that protected head office data now applies to signed-in users, who are the ones that can read it.
 */
export function upgradePolicies(p) {
  let next = p;
  const { frontoffice: fo, backoffice: bo, ...rest } = next?.clusters ?? {};
  if (fo && bo && !rest.karyawan) {
    const karyawan = {
      ...fo,
      timeoutMs: Math.max(fo.timeoutMs, bo.timeoutMs),
      maxUploadBytes: Math.max(fo.maxUploadBytes, bo.maxUploadBytes),
      ipWhitelistJwt: bo.ipWhitelist,
      auth: [...new Set([...fo.auth, ...bo.auth])],
      requireNonce: fo.requireNonce || bo.requireNonce,
    };
    next = { ...next, clusters: { karyawan, ...rest } };
  }
  if (next?.clusters && !next.clusters.outlets) {
    next = { ...next, clusters: { ...next.clusters, outlets: structuredClone(DEFAULT_OPEN_READONLY_POLICY) } };
  }
  if (next?.clusters && !next.clusters.customer_services) {
    next = { ...next, clusters: { ...next.clusters, customer_services: structuredClone(DEFAULT_OPEN_READONLY_POLICY) } };
  }
  if (next?.clusters && !next.clusters.monitoring_cs) {
    next = { ...next, clusters: { ...next.clusters, monitoring_cs: structuredClone(DEFAULT_OPEN_READONLY_POLICY) } };
  }
  if (next?.clusters && !next.clusters.products) {
    next = { ...next, clusters: { ...next.clusters, products: structuredClone(DEFAULT_OPEN_READONLY_POLICY) } };
  }
  if (next?.clusters && !next.clusters.lms) {
    next = { ...next, clusters: { ...next.clusters, lms: structuredClone(DEFAULT_OPEN_READONLY_POLICY) } };
  }
  return next;
}

export function loadPolicies(path = POLICIES_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const { ok, errors, value } = validatePolicies(upgradePolicies(raw));
  if (!ok) throw new Error(`Invalid policies.json: ${errors.join('; ')}`);
  return value;
}

/** Atomic write (tmp + rename) so fs.watch readers never see a half-written file. */
export function savePolicies(policies, path = POLICIES_PATH) {
  const { ok, errors, value } = validatePolicies(policies);
  if (!ok) throw Object.assign(new Error('invalid policies'), { errors });
  value.version = (Number(value.version) || 0) + 1;
  value.updatedAt = new Date().toISOString();
  const tmp = `${path}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
  return value;
}
