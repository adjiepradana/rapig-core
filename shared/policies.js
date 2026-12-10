// Load / validate / atomically persist config/policies.json.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { POLICIES_PATH } from './secrets.js';

export const CLUSTERS = ['frontoffice', 'backoffice', 'transactions'];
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
    if (!Array.isArray(c.auth) || c.auth.length === 0 || !c.auth.every((a) => AUTH_METHODS.includes(a))) {
      errors.push(`${pre}.auth must be a non-empty subset of ${AUTH_METHODS.join(',')}`);
    }
    c.requireNonce = Boolean(c.requireNonce);
    intIn(c.rateLimit?.windowMs, 1000, 3_600_000, `${pre}.rateLimit.windowMs`, errors);
    intIn(c.rateLimit?.max, 1, 1_000_000, `${pre}.rateLimit.max`, errors);
  }
  return { ok: errors.length === 0, errors, value: p };
}

export function loadPolicies(path = POLICIES_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const { ok, errors, value } = validatePolicies(raw);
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
