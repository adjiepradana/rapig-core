// Shared PII helpers for Monitoring CS data (UU PDP compliance).
import { encrypt, decrypt, blindIndex, PURPOSE } from '../cryptoVault.js';

export const normalizeNik = (raw) => String(raw ?? '').trim().toUpperCase();
export const nikIndex = (nik) => blindIndex(normalizeNik(nik), PURPOSE.MONCS_CUSTOMER_IDENTITY);

export function maskNik(raw) {
  const s = normalizeNik(raw);
  if (!s) return '–';
  if (s.length <= 6) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}${'*'.repeat(Math.max(4, s.length - 8))}${s.slice(-4)}`;
}

/** Normalizes Indonesian phone numbers to +628... for Monitoring CS blind index lookup. */
export function normalizePhoneE164(raw) {
  if (!raw) return null;
  let p = String(raw).replace(/[\s\-().]/g, '');
  if (p.startsWith('+62')) p = p;
  else if (p.startsWith('62')) p = '+' + p;
  else if (p.startsWith('0')) p = '+62' + p.slice(1);
  else if (p.startsWith('8')) p = '+62' + p;
  return p || null;
}

/** Converts +628... to 08... for matching existing transaction_users blind indexes. */
export function toLocalMobile(raw) {
  const e164 = normalizePhoneE164(raw);
  if (!e164) return null;
  const local = e164.startsWith('+62') ? '0' + e164.slice(3) : e164;
  return /^08\d{7,12}$/.test(local) ? local : null;
}

export function maskPhone(raw) {
  const local = toLocalMobile(raw) ?? String(raw ?? '').replace(/\s+/g, '');
  if (!local) return null;
  if (local.length <= 6) return `${local.slice(0, 2)}****`;
  return `${local.slice(0, 4)}${'*'.repeat(Math.max(2, local.length - 8))}${local.slice(-4)}`;
}

export const phoneE164Index = (raw) => {
  const e164 = normalizePhoneE164(raw);
  return e164 ? blindIndex(e164, PURPOSE.MONCS_CUSTOMER_PHONE) : null;
};

export const normalizeName = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

export const encIdentity = (v) => (v !== undefined && v !== null && v !== '' ? encrypt(String(v), PURPOSE.MONCS_CUSTOMER_IDENTITY) : null);
export const decIdentity = (v) => (v ? decrypt(v, PURPOSE.MONCS_CUSTOMER_IDENTITY) : null);
export const encPhone = (v) => (v !== undefined && v !== null && v !== '' ? encrypt(String(v), PURPOSE.MONCS_CUSTOMER_PHONE) : null);
export const decPhone = (v) => (v ? decrypt(v, PURPOSE.MONCS_CUSTOMER_PHONE) : null);
