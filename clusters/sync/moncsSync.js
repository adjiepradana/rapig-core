// Monitoring CS synchronization worker:
//  - Fase 1: connection check (/me) & /branches -> outlets
//  - Fase 2: /customers -> moncs_customers & /google-reviews -> moncs_google_reviews (UU PDP encrypted)
// Uses sync_state for tracking status/cursors and guards against overlapping runs.
import { all, get, run, transaction } from '../dbManager.js';
import { blindIndex, encryptJson, PURPOSE } from '../cryptoVault.js';
import { nowIso } from '../handlers/common.js';
import { getMoncsConfig, checkConnection, fetchBranches, fetchCursorPages } from './moncsClient.js';
import {
  normalizeNik, nikIndex, maskNik, normalizePhoneE164, toLocalMobile, maskPhone,
  phoneE164Index, normalizeName, encIdentity, encPhone,
} from './moncsPii.js';

const SOURCE = 'monitoring_cs';
const RESOURCES = ['branches', 'customers', 'visits', 'google_reviews', 'queue_calls', 'ionbit_visits'];
const IMPLEMENTED = new Set(['branches', 'customers', 'visits', 'google_reviews', 'queue_calls', 'ionbit_visits']);
const inFlight = new Set();

const jsonOrNull = (v) => (v !== undefined && v !== null ? JSON.stringify(v) : null);

export async function getSyncStatus() {
  const { configured, baseUrl } = getMoncsConfig();
  const rows = await all('SELECT * FROM sync_state WHERE source = ? ORDER BY resource', [SOURCE]);
  const byRes = new Map(rows.map((r) => [r.resource, r]));
  const resources = RESOURCES.map((resource) => {
    const r = byRes.get(resource);
    return {
      resource,
      implemented: IMPLEMENTED.has(resource),
      next_updated_since: r?.next_updated_since ?? null,
      last_cursor: r?.last_cursor ?? null,
      last_started_at: r?.last_started_at ?? null,
      last_finished_at: r?.last_finished_at ?? null,
      last_status: r?.last_status ?? 'never',
      last_error: r?.last_error ?? null,
      last_count: r?.last_count ?? 0,
      total_synced: r?.total_synced ?? 0,
      running: inFlight.has(resource),
    };
  });
  return {
    configured,
    baseUrl,
    syncEnabled: process.env.MONITORING_CS_SYNC_ENABLED === '1',
    resources,
  };
}

export async function testMoncsConnection(opts) {
  return checkConnection(opts);
}

export async function resetSyncCursor(resource) {
  if (!IMPLEMENTED.has(resource)) {
    throw Object.assign(new Error(`resource "${resource}" belum diimplementasikan`), { status: 400 });
  }
  await run(
    `UPDATE sync_state SET next_updated_since = NULL, last_cursor = NULL, last_error = NULL, updated_at = ?
     WHERE source = ? AND resource = ?`,
    [nowIso(), SOURCE, resource],
  );
  return { resource, reset: true };
}

async function getSavedSince(resource) {
  const row = await get('SELECT next_updated_since FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, resource]);
  return row?.next_updated_since ?? null;
}

async function markStart(resource) {
  const now = nowIso();
  await run(
    `INSERT INTO sync_state (source, resource, last_started_at, last_status, last_error, updated_at)
     VALUES (?, ?, ?, 'running', NULL, ?)
     ON CONFLICT (source, resource) DO UPDATE SET
       last_started_at = excluded.last_started_at,
       last_status = 'running',
       last_error = NULL,
       updated_at = excluded.updated_at`,
    [SOURCE, resource, now, now],
  );
}

async function getSavedCursor(resource) {
  const row = await get('SELECT next_updated_since, last_cursor FROM sync_state WHERE source = ? AND resource = ?', [SOURCE, resource]);
  return { updatedSince: row?.next_updated_since ?? null, cursor: row?.last_cursor ?? null };
}

async function saveCursorProgress(resource, cursor) {
  await run(
    'UPDATE sync_state SET last_cursor = ?, updated_at = ? WHERE source = ? AND resource = ?',
    [cursor ?? null, nowIso(), SOURCE, resource],
  );
}

async function markDone(resource, { count, nextUpdatedSince = null, nextCursor = null, totalOverride = null, status = 'ok' }) {
  const now = nowIso();
  await run(
    `UPDATE sync_state SET
       last_finished_at = ?,
       last_status = ?,
       last_error = NULL,
       last_count = ?,
       total_synced = COALESCE(?, total_synced + ?),
       next_updated_since = COALESCE(?, next_updated_since),
       last_cursor = ?,
       updated_at = ?
     WHERE source = ? AND resource = ?`,
    [now, status, count, totalOverride, count, nextUpdatedSince, nextCursor, now, SOURCE, resource],
  );
}

async function markError(resource, err) {
  const now = nowIso();
  const msg = String(err?.message ?? err).slice(0, 500);
  await run(
    `UPDATE sync_state SET
       last_finished_at = ?,
       last_status = 'error',
       last_error = ?,
       updated_at = ?
     WHERE source = ? AND resource = ?`,
    [now, msg, now, SOURCE, resource],
  );
}

/**
 * Syncs GET /branches into the local outlets table.
 * Matches by moncs_branch_id first, then crm_outlet_id (= outlets.external_id), else inserts.
 * Never overwrites non-null phone/address/city_name with null.
 */
export async function syncBranches(opts) {
  const resource = 'branches';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi branches sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const body = await fetchBranches(opts);
    const branches = Array.isArray(body?.data) ? body.data : [];
    const now = nowIso();
    let inserted = 0;
    let updated = 0;
    let linked = 0;

    await transaction(async () => {
      for (const b of branches) {
        if (!b?.id || !b?.name) continue;
        const moncsId = String(b.id);
        const crmOutletId = b.crm_outlet_id !== null && b.crm_outlet_id !== undefined ? String(b.crm_outlet_id) : null;
        let existing = await get('SELECT * FROM outlets WHERE moncs_branch_id = ?', [moncsId]);
        if (!existing && crmOutletId) {
          existing = await get('SELECT * FROM outlets WHERE external_id = ?', [crmOutletId]);
          if (existing) linked++;
        }
        const vals = {
          moncs_branch_id: moncsId,
          external_id: crmOutletId,
          rei_branch_id: Number.isSafeInteger(b.rei_branch_id) ? b.rei_branch_id : null,
          code: b.code ? String(b.code).trim() : null,
          name: String(b.name).trim(),
          address: b.address ? String(b.address).trim() : null,
          city_name: b.city ? String(b.city).trim() : null,
          phone: b.phone ? String(b.phone).trim() : null,
          opening_hours: b.opening_hours ? String(b.opening_hours).trim() : null,
          opening_note: b.opening_note ? String(b.opening_note).trim() : null,
          maps_url: b.maps_url ? String(b.maps_url).trim() : null,
          gold_price_per_gram: Number.isSafeInteger(b.gold_price_per_gram) ? b.gold_price_per_gram : null,
          gold_price_updated_at: b.gold_price_updated_at ? String(b.gold_price_updated_at) : null,
          counter_count: Number.isSafeInteger(b.counter_count) ? b.counter_count : null,
          moncs_synced_at: now,
        };
        if (existing) {
          await run(
            `UPDATE outlets SET
               moncs_branch_id = ?,
               external_id = COALESCE(external_id, ?),
               rei_branch_id = COALESCE(?, rei_branch_id),
               code = COALESCE(?, code),
               name = ?,
               address = COALESCE(?, address),
               city_name = COALESCE(?, city_name),
               phone = COALESCE(?, phone),
               opening_hours = COALESCE(?, opening_hours),
               opening_note = COALESCE(?, opening_note),
               maps_url = COALESCE(?, maps_url),
               gold_price_per_gram = ?,
               gold_price_updated_at = ?,
               counter_count = ?,
               moncs_synced_at = ?,
               updated_at = ?
             WHERE id = ?`,
            [
              vals.moncs_branch_id,
              vals.external_id,
              vals.rei_branch_id,
              vals.code,
              vals.name,
              vals.address,
              vals.city_name,
              vals.phone,
              vals.opening_hours,
              vals.opening_note,
              vals.maps_url,
              vals.gold_price_per_gram,
              vals.gold_price_updated_at,
              vals.counter_count,
              vals.moncs_synced_at,
              now,
              existing.id,
            ],
          );
          updated++;
        } else {
          await run(
            `INSERT INTO outlets (
               external_id, moncs_branch_id, rei_branch_id, code, name, phone, address, city_name,
               opening_hours, opening_note, maps_url, gold_price_per_gram, gold_price_updated_at,
               counter_count, moncs_synced_at, status_aktif, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            [
              vals.external_id,
              vals.moncs_branch_id,
              vals.rei_branch_id,
              vals.code,
              vals.name,
              vals.phone,
              vals.address,
              vals.city_name,
              vals.opening_hours,
              vals.opening_note,
              vals.maps_url,
              vals.gold_price_per_gram,
              vals.gold_price_updated_at,
              vals.counter_count,
              vals.moncs_synced_at,
              now,
              now,
            ],
          );
          inserted++;
        }
      }
    });

    const { n: linkedTotal } = await get('SELECT COUNT(*) AS n FROM outlets WHERE moncs_branch_id IS NOT NULL');
    await markDone(resource, { count: branches.length, totalOverride: linkedTotal });
    return { resource, totalFetched: branches.length, inserted, updated, linked, syncedAt: now };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

/**
 * Safe Ionbit customer matching (section 5.4):
 * matches ONLY when BOTH normalized phone_e164 AND normalized name match exactly.
 * Never merges by phone number alone (families share numbers).
 */
async function matchTransactionUserId(phoneRaw, nameRaw) {
  const local = toLocalMobile(phoneRaw);
  const normName = normalizeName(nameRaw);
  if (!local || !normName) return null;
  const pidx = blindIndex(local, PURPOSE.CUSTOMER_PHONE);
  const matches = await all('SELECT id, nama_user FROM transaction_users WHERE no_telepon_idx = ?', [pidx]);
  const hit = matches.find((m) => normalizeName(m.nama_user) === normName);
  return hit ? hit.id : null;
}

/**
 * Syncs GET /customers into moncs_customers (UU PDP encrypted).
 * Merge rules:
 *  - Never overwrites non-null values with null.
 *  - Overwrites name, birth_date_enc, id_number_enc only when identity.verified === true (or existing is empty).
 *  - Saves next_updated_since ONLY after has_more === false.
 */
export async function syncCustomers(opts) {
  const resource = 'customers';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi customers sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const updatedSince = await getSavedSince(resource);
    let inserted = 0;
    let updated = 0;
    let matchedIonbit = 0;
    const now = nowIso();

    const result = await fetchCursorPages('customers', {
      updatedSince,
      limit: 200,
      opts,
      onPage: async (rows) => {
        if (!rows.length) return;
        await transaction(async () => {
          for (const c of rows) {
            const nik = normalizeNik(c?.nik);
            if (!nik || !c?.name) continue;
            const nIdx = nikIndex(nik);
            const verified = c.identity?.verified === true ? 1 : 0;
            const phoneE164 = normalizePhoneE164(c.phone_e164 ?? c.phone);
            const existing = await get('SELECT nik_idx, identity_verified, name, birth_date_enc, id_number_enc, transaction_user_id FROM moncs_customers WHERE nik_idx = ?', [nIdx]);
            let txUserId = existing?.transaction_user_id ?? null;
            if (!txUserId && (c.phone_e164 || c.phone)) {
              txUserId = await matchTransactionUserId(c.phone_e164 ?? c.phone, c.name);
              if (txUserId) matchedIonbit++;
            }

            const vals = {
              nik_idx: nIdx,
              nik_enc: encIdentity(nik),
              nik_mask: maskNik(nik),
              id_type: c.id_type ? String(c.id_type) : null,
              id_number_enc: encIdentity(c.id_number),
              nationality: c.nationality ? String(c.nationality) : null,
              name: normalizeName(c.name),
              birth_date_enc: encIdentity(c.birth_date),
              address_enc: encIdentity(c.address),
              phone_enc: encPhone(c.phone),
              phone_e164_enc: encPhone(phoneE164),
              phone_e164_idx: phoneE164Index(phoneE164),
              phone_mask: maskPhone(phoneE164 ?? c.phone),
              identity_verified: verified,
              identity_json: jsonOrNull(c.identity),
              first_visit_at: c.first_visit_at ?? null,
              last_visit_at: c.last_visit_at ?? null,
              first_branch_json: jsonOrNull(c.first_branch),
              last_branch_json: jsonOrNull(c.last_branch),
              branches_visited_json: jsonOrNull(c.branches_visited),
              last_staff_json: jsonOrNull(c.last_staff),
              acquisition_source: c.acquisition_source ? String(c.acquisition_source) : null,
              last_cancellation_json: jsonOrNull(c.last_cancellation),
              stats_json: jsonOrNull(c.stats),
              review_json: jsonOrNull(c.review),
              transaction_user_id: txUserId,
              moncs_created_at: c.created_at ?? null,
              moncs_updated_at: c.updated_at ?? null,
            };

            if (existing) {
              const overwriteIdentity = verified === 1;
              await run(
                `UPDATE moncs_customers SET
                   nik_enc = ?,
                   nik_mask = ?,
                   id_type = COALESCE(?, id_type),
                   id_number_enc = CASE WHEN ? = 1 OR id_number_enc IS NULL THEN COALESCE(?, id_number_enc) ELSE id_number_enc END,
                   nationality = COALESCE(?, nationality),
                   name = CASE WHEN ? = 1 OR name IS NULL OR name = '' THEN ? ELSE name END,
                   birth_date_enc = CASE WHEN ? = 1 OR birth_date_enc IS NULL THEN COALESCE(?, birth_date_enc) ELSE birth_date_enc END,
                   address_enc = COALESCE(?, address_enc),
                   phone_enc = COALESCE(?, phone_enc),
                   phone_e164_enc = COALESCE(?, phone_e164_enc),
                   phone_e164_idx = COALESCE(?, phone_e164_idx),
                   phone_mask = COALESCE(?, phone_mask),
                   identity_verified = GREATEST(identity_verified, ?),
                   identity_json = COALESCE(?::jsonb, identity_json),
                   first_visit_at = COALESCE(?, first_visit_at),
                   last_visit_at = COALESCE(?, last_visit_at),
                   first_branch_json = COALESCE(?::jsonb, first_branch_json),
                   last_branch_json = COALESCE(?::jsonb, last_branch_json),
                   branches_visited_json = COALESCE(?::jsonb, branches_visited_json),
                   last_staff_json = COALESCE(?::jsonb, last_staff_json),
                   acquisition_source = COALESCE(?, acquisition_source),
                   last_cancellation_json = COALESCE(?::jsonb, last_cancellation_json),
                   stats_json = COALESCE(?::jsonb, stats_json),
                   review_json = COALESCE(?::jsonb, review_json),
                   transaction_user_id = COALESCE(transaction_user_id, ?),
                   moncs_created_at = COALESCE(moncs_created_at, ?),
                   moncs_updated_at = COALESCE(?, moncs_updated_at),
                   synced_at = ?
                 WHERE nik_idx = ?`,
                [
                  vals.nik_enc, vals.nik_mask, vals.id_type,
                  overwriteIdentity ? 1 : 0, vals.id_number_enc,
                  vals.nationality,
                  overwriteIdentity ? 1 : 0, vals.name,
                  overwriteIdentity ? 1 : 0, vals.birth_date_enc,
                  vals.address_enc, vals.phone_enc, vals.phone_e164_enc, vals.phone_e164_idx, vals.phone_mask,
                  vals.identity_verified, vals.identity_json,
                  vals.first_visit_at, vals.last_visit_at,
                  vals.first_branch_json, vals.last_branch_json, vals.branches_visited_json, vals.last_staff_json,
                  vals.acquisition_source, vals.last_cancellation_json, vals.stats_json, vals.review_json,
                  vals.transaction_user_id, vals.moncs_created_at, vals.moncs_updated_at, now,
                  nIdx,
                ],
              );
              updated++;
            } else {
              await run(
                `INSERT INTO moncs_customers (
                   nik_idx, nik_enc, nik_mask, id_type, id_number_enc, nationality, name, birth_date_enc, address_enc,
                   phone_enc, phone_e164_enc, phone_e164_idx, phone_mask, identity_verified, identity_json,
                   first_visit_at, last_visit_at, first_branch_json, last_branch_json, branches_visited_json, last_staff_json,
                   acquisition_source, last_cancellation_json, stats_json, review_json, transaction_user_id,
                   moncs_created_at, moncs_updated_at, synced_at
                 ) VALUES (
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb,
                   ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?,
                   ?, ?, ?
                 )`,
                [
                  vals.nik_idx, vals.nik_enc, vals.nik_mask, vals.id_type, vals.id_number_enc, vals.nationality, vals.name, vals.birth_date_enc, vals.address_enc,
                  vals.phone_enc, vals.phone_e164_enc, vals.phone_e164_idx, vals.phone_mask, vals.identity_verified, vals.identity_json,
                  vals.first_visit_at, vals.last_visit_at, vals.first_branch_json, vals.last_branch_json, vals.branches_visited_json, vals.last_staff_json,
                  vals.acquisition_source, vals.last_cancellation_json, vals.stats_json, vals.review_json, vals.transaction_user_id,
                  vals.moncs_created_at, vals.moncs_updated_at, now,
                ],
              );
              inserted++;
            }
          }
        });
      },
    });

    const { n: total } = await get('SELECT COUNT(*) AS n FROM moncs_customers');
    await markDone(resource, { count: result.totalRows, nextUpdatedSince: result.nextUpdatedSince, totalOverride: total });
    return { resource, pages: result.pages, totalFetched: result.totalRows, inserted, updated, matchedIonbit, nextUpdatedSince: result.nextUpdatedSince, syncedAt: now };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

/**
 * Syncs GET /google-reviews into moncs_google_reviews.
 * Stores proof_url as link only (never downloads images).
 */
export async function syncGoogleReviews(opts) {
  const resource = 'google_reviews';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi google_reviews sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const updatedSince = await getSavedSince(resource);
    let inserted = 0;
    let updated = 0;
    const now = nowIso();

    const result = await fetchCursorPages('google-reviews', {
      updatedSince,
      limit: 200,
      opts,
      onPage: async (rows) => {
        if (!rows.length) return;
        await transaction(async () => {
          for (const r of rows) {
            const nik = normalizeNik(r?.nik);
            if (!nik || !r?.name) continue;
            const nIdx = nikIndex(nik);
            const phoneE164 = normalizePhoneE164(r.phone_e164 ?? r.phone);
            const reviewed = r.google_reviewed === true ? 1 : 0;
            const exists = await get('SELECT nik_idx FROM moncs_google_reviews WHERE nik_idx = ?', [nIdx]);
            await run(
              `INSERT INTO moncs_google_reviews (
                 nik_idx, nik_mask, id_type, name, phone_mask, phone_e164_idx, ionbit_customer_id,
                 google_reviewed, status, status_label, known_from, reviewed_at, reviewed_visit_json,
                 proof_url, last_requested_at, visit_count, last_visit_at, last_branch_json,
                 moncs_updated_at, synced_at
               ) VALUES (
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?::jsonb, ?, ?
               )
               ON CONFLICT (nik_idx) DO UPDATE SET
                 nik_mask = excluded.nik_mask,
                 id_type = COALESCE(excluded.id_type, moncs_google_reviews.id_type),
                 name = excluded.name,
                 phone_mask = COALESCE(excluded.phone_mask, moncs_google_reviews.phone_mask),
                 phone_e164_idx = COALESCE(excluded.phone_e164_idx, moncs_google_reviews.phone_e164_idx),
                 ionbit_customer_id = COALESCE(excluded.ionbit_customer_id, moncs_google_reviews.ionbit_customer_id),
                 google_reviewed = GREATEST(moncs_google_reviews.google_reviewed, excluded.google_reviewed),
                 status = excluded.status,
                 status_label = COALESCE(excluded.status_label, moncs_google_reviews.status_label),
                 known_from = COALESCE(excluded.known_from, moncs_google_reviews.known_from),
                 reviewed_at = COALESCE(excluded.reviewed_at, moncs_google_reviews.reviewed_at),
                 reviewed_visit_json = COALESCE(excluded.reviewed_visit_json, moncs_google_reviews.reviewed_visit_json),
                 proof_url = COALESCE(excluded.proof_url, moncs_google_reviews.proof_url),
                 last_requested_at = COALESCE(excluded.last_requested_at, moncs_google_reviews.last_requested_at),
                 visit_count = excluded.visit_count,
                 last_visit_at = COALESCE(excluded.last_visit_at, moncs_google_reviews.last_visit_at),
                 last_branch_json = COALESCE(excluded.last_branch_json, moncs_google_reviews.last_branch_json),
                 moncs_updated_at = COALESCE(excluded.moncs_updated_at, moncs_google_reviews.moncs_updated_at),
                 synced_at = excluded.synced_at`,
              [
                nIdx,
                maskNik(nik),
                r.id_type ? String(r.id_type) : null,
                normalizeName(r.name),
                maskPhone(phoneE164 ?? r.phone),
                phoneE164Index(phoneE164),
                Number.isSafeInteger(r.ionbit_customer_id) ? r.ionbit_customer_id : null,
                reviewed,
                r.status ? String(r.status) : (reviewed ? 'sudah' : 'belum'),
                r.status_label ? String(r.status_label) : null,
                r.known_from ? String(r.known_from) : null,
                r.reviewed_at ?? null,
                jsonOrNull(r.reviewed_visit),
                r.proof_url ? String(r.proof_url) : null,
                r.last_requested_at ?? null,
                Number.isSafeInteger(r.visit_count) ? r.visit_count : 0,
                r.last_visit_at ?? null,
                jsonOrNull(r.last_branch),
                r.updated_at ?? null,
                now,
              ],
            );
            if (exists) updated++;
            else inserted++;
          }
        });
      },
    });

    const { n: total } = await get('SELECT COUNT(*) AS n FROM moncs_google_reviews');
    await markDone(resource, { count: result.totalRows, nextUpdatedSince: result.nextUpdatedSince, totalOverride: total });
    return { resource, pages: result.pages, totalFetched: result.totalRows, inserted, updated, nextUpdatedSince: result.nextUpdatedSince, syncedAt: now };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

/**
 * Syncs GET /visits?exclude_demo=true into moncs_visits.
 * Encrypts customer_snapshot (UU PDP), stores document/photo URLs only,
 * and saves next_updated_since ONLY after has_more === false.
 */
export async function syncVisits(opts) {
  const resource = 'visits';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi visits sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const updatedSince = await getSavedSince(resource);
    let inserted = 0;
    let updated = 0;
    const now = nowIso();

    const result = await fetchCursorPages('visits', {
      updatedSince,
      params: { exclude_demo: 'true' },
      limit: 100,
      opts,
      onPage: async (rows) => {
        if (!rows.length) return;
        await transaction(async () => {
          for (const v of rows) {
            if (!v?.id) continue;
            const id = String(v.id);
            const nik = normalizeNik(v.customer_nik ?? v.customer_snapshot?.id_number);
            const nIdx = nik ? nikIndex(nik) : null;
            const nMask = nik ? maskNik(nik) : null;
            const custName = v.customer_snapshot?.name ? normalizeName(v.customer_snapshot.name) : null;
            const snapEnc = v.customer_snapshot ? encryptJson(v.customer_snapshot, PURPOSE.MONCS_CUSTOMER_IDENTITY) : null;
            const branchId = v.branch?.id ? String(v.branch.id) : null;
            const crmOutletId = v.branch?.crm_outlet_id !== null && v.branch?.crm_outlet_id !== undefined ? String(v.branch.crm_outlet_id) : null;
            const crmCsId = v.staff?.crm_cs_id !== null && v.staff?.crm_cs_id !== undefined ? String(v.staff.crm_cs_id) : null;
            const notaTotal = Number.isSafeInteger(v.totals?.nota_total) ? v.totals.nota_total : null;
            const deal = typeof v.deal === 'boolean' ? v.deal : null;
            const rating = typeof v.rating === 'number' && Number.isFinite(v.rating) ? v.rating : null;
            const exists = await get('SELECT id FROM moncs_visits WHERE id = ?', [id]);

            await run(
              `INSERT INTO moncs_visits (
                 id, number, customer_nik_idx, customer_nik_mask, customer_name, customer_snapshot_enc,
                 branch_id, crm_outlet_id, branch_json, counter_json, staff_json, crm_cs_id,
                 transaction_type, transaction_type_label, status, status_label, step, step_label,
                 outcome, deal, cancel_reason, invalidation_json, cancellation_json, is_demo,
                 gold_price_per_gram, price_list_json, survey_json, identity_check_json, ownership_json,
                 documents_json, items_json, totals_json, nota_total, payout_json, payment_json,
                 purchased_bars_json, rating, rating_comment, google_review_json, nota_url, check_result_url,
                 moncs_created_at, approved_at, signed_at, paid_at, received_at, completed_at, cancelled_at,
                 whatsapp_sent_at, moncs_updated_at, synced_at
               ) VALUES (
                 ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?,
                 ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb,
                 ?::jsonb, ?::jsonb, ?::jsonb, ?, ?::jsonb, ?::jsonb,
                 ?::jsonb, ?, ?, ?::jsonb, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
               )
               ON CONFLICT (id) DO UPDATE SET
                 number = COALESCE(excluded.number, moncs_visits.number),
                 customer_nik_idx = COALESCE(excluded.customer_nik_idx, moncs_visits.customer_nik_idx),
                 customer_nik_mask = COALESCE(excluded.customer_nik_mask, moncs_visits.customer_nik_mask),
                 customer_name = COALESCE(excluded.customer_name, moncs_visits.customer_name),
                 customer_snapshot_enc = COALESCE(excluded.customer_snapshot_enc, moncs_visits.customer_snapshot_enc),
                 branch_id = COALESCE(excluded.branch_id, moncs_visits.branch_id),
                 crm_outlet_id = COALESCE(excluded.crm_outlet_id, moncs_visits.crm_outlet_id),
                 branch_json = COALESCE(excluded.branch_json, moncs_visits.branch_json),
                 counter_json = COALESCE(excluded.counter_json, moncs_visits.counter_json),
                 staff_json = COALESCE(excluded.staff_json, moncs_visits.staff_json),
                 crm_cs_id = COALESCE(excluded.crm_cs_id, moncs_visits.crm_cs_id),
                 transaction_type = COALESCE(excluded.transaction_type, moncs_visits.transaction_type),
                 transaction_type_label = COALESCE(excluded.transaction_type_label, moncs_visits.transaction_type_label),
                 status = excluded.status,
                 status_label = excluded.status_label,
                 step = excluded.step,
                 step_label = excluded.step_label,
                 outcome = excluded.outcome,
                 deal = excluded.deal,
                 cancel_reason = excluded.cancel_reason,
                 invalidation_json = excluded.invalidation_json,
                 cancellation_json = excluded.cancellation_json,
                 is_demo = excluded.is_demo,
                 gold_price_per_gram = COALESCE(excluded.gold_price_per_gram, moncs_visits.gold_price_per_gram),
                 price_list_json = COALESCE(excluded.price_list_json, moncs_visits.price_list_json),
                 survey_json = COALESCE(excluded.survey_json, moncs_visits.survey_json),
                 identity_check_json = COALESCE(excluded.identity_check_json, moncs_visits.identity_check_json),
                 ownership_json = COALESCE(excluded.ownership_json, moncs_visits.ownership_json),
                 documents_json = COALESCE(excluded.documents_json, moncs_visits.documents_json),
                 items_json = COALESCE(excluded.items_json, moncs_visits.items_json),
                 totals_json = COALESCE(excluded.totals_json, moncs_visits.totals_json),
                 nota_total = COALESCE(excluded.nota_total, moncs_visits.nota_total),
                 payout_json = COALESCE(excluded.payout_json, moncs_visits.payout_json),
                 payment_json = COALESCE(excluded.payment_json, moncs_visits.payment_json),
                 purchased_bars_json = COALESCE(excluded.purchased_bars_json, moncs_visits.purchased_bars_json),
                 rating = COALESCE(excluded.rating, moncs_visits.rating),
                 rating_comment = COALESCE(excluded.rating_comment, moncs_visits.rating_comment),
                 google_review_json = COALESCE(excluded.google_review_json, moncs_visits.google_review_json),
                 nota_url = COALESCE(excluded.nota_url, moncs_visits.nota_url),
                 check_result_url = COALESCE(excluded.check_result_url, moncs_visits.check_result_url),
                 moncs_created_at = COALESCE(moncs_visits.moncs_created_at, excluded.moncs_created_at),
                 approved_at = COALESCE(excluded.approved_at, moncs_visits.approved_at),
                 signed_at = COALESCE(excluded.signed_at, moncs_visits.signed_at),
                 paid_at = COALESCE(excluded.paid_at, moncs_visits.paid_at),
                 received_at = COALESCE(excluded.received_at, moncs_visits.received_at),
                 completed_at = COALESCE(excluded.completed_at, moncs_visits.completed_at),
                 cancelled_at = COALESCE(excluded.cancelled_at, moncs_visits.cancelled_at),
                 whatsapp_sent_at = COALESCE(excluded.whatsapp_sent_at, moncs_visits.whatsapp_sent_at),
                 moncs_updated_at = COALESCE(excluded.moncs_updated_at, moncs_visits.moncs_updated_at),
                 synced_at = excluded.synced_at`,
              [
                id, v.number ?? null, nIdx, nMask, custName, snapEnc,
                branchId, crmOutletId, jsonOrNull(v.branch), jsonOrNull(v.counter), jsonOrNull(v.staff), crmCsId,
                v.transaction_type ?? null, v.transaction_type_label ?? null, v.status ?? null, v.status_label ?? null,
                v.step ?? null, v.step_label ?? null, v.outcome ?? null, deal, v.cancel_reason ?? null,
                jsonOrNull(v.invalidation), jsonOrNull(v.cancellation), v.is_demo === true ? 1 : 0,
                Number.isSafeInteger(v.gold_price_per_gram) ? v.gold_price_per_gram : null,
                jsonOrNull(v.price_list), jsonOrNull(v.survey), jsonOrNull(v.identity_check), jsonOrNull(v.ownership),
                jsonOrNull(v.documents), jsonOrNull(v.items), jsonOrNull(v.totals), notaTotal,
                jsonOrNull(v.payout), jsonOrNull(v.payment), jsonOrNull(v.purchased_bars),
                rating, v.rating_comment ?? null, jsonOrNull(v.google_review),
                v.nota_url ?? null, v.check_result_url ?? null,
                v.created_at ?? null, v.approved_at ?? null, v.signed_at ?? null, v.paid_at ?? null,
                v.received_at ?? null, v.completed_at ?? null, v.cancelled_at ?? null, v.whatsapp_sent_at ?? null,
                v.updated_at ?? null, now,
              ],
            );
            if (exists) updated++;
            else inserted++;
          }
        });
      },
    });

    const { n: total } = await get('SELECT COUNT(*) AS n FROM moncs_visits');
    await markDone(resource, { count: result.totalRows, nextUpdatedSince: result.nextUpdatedSince, totalOverride: total });
    return { resource, pages: result.pages, totalFetched: result.totalRows, inserted, updated, nextUpdatedSince: result.nextUpdatedSince, syncedAt: now };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

/**
 * Syncs GET /queue-calls into moncs_queue_calls.
 * Saves next_updated_since ONLY after has_more === false.
 */
export async function syncQueueCalls(opts) {
  const resource = 'queue_calls';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi queue_calls sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const updatedSince = await getSavedSince(resource);
    let inserted = 0;
    let updated = 0;
    const now = nowIso();

    const result = await fetchCursorPages('queue-calls', {
      updatedSince,
      limit: 200,
      opts,
      onPage: async (rows) => {
        if (!rows.length) return;
        await transaction(async () => {
          for (const q of rows) {
            if (!q?.id) continue;
            const id = String(q.id);
            const branchId = q.branch?.id ? String(q.branch.id) : null;
            const crmOutletId = q.branch?.crm_outlet_id !== null && q.branch?.crm_outlet_id !== undefined ? String(q.branch.crm_outlet_id) : null;
            const crmCsId = q.staff?.crm_cs_id !== null && q.staff?.crm_cs_id !== undefined ? String(q.staff.crm_cs_id) : null;
            const visitId = q.visit?.id ? String(q.visit.id) : null;
            const nik = normalizeNik(q.visit?.customer?.nik);
            const nIdx = nik ? nikIndex(nik) : null;
            const exists = await get('SELECT id FROM moncs_queue_calls WHERE id = ?', [id]);

            await run(
              `INSERT INTO moncs_queue_calls (
                 id, ticket, service, service_type, service_type_label, source, status, status_label, recalls,
                 called_at, started_at, expires_at, served_at, call_to_service_seconds,
                 branch_id, crm_outlet_id, branch_json, counter_json, staff_json, crm_cs_id,
                 visit_id, visit_json, customer_nik_idx, moncs_updated_at, synced_at
               ) VALUES (
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?, ?::jsonb, ?, ?, ?
               )
               ON CONFLICT (id) DO UPDATE SET
                 ticket = excluded.ticket,
                 service = excluded.service,
                 service_type = excluded.service_type,
                 service_type_label = excluded.service_type_label,
                 source = excluded.source,
                 status = excluded.status,
                 status_label = excluded.status_label,
                 recalls = excluded.recalls,
                 called_at = COALESCE(excluded.called_at, moncs_queue_calls.called_at),
                 started_at = COALESCE(excluded.started_at, moncs_queue_calls.started_at),
                 expires_at = excluded.expires_at,
                 served_at = COALESCE(excluded.served_at, moncs_queue_calls.served_at),
                 call_to_service_seconds = COALESCE(excluded.call_to_service_seconds, moncs_queue_calls.call_to_service_seconds),
                 branch_id = COALESCE(excluded.branch_id, moncs_queue_calls.branch_id),
                 crm_outlet_id = COALESCE(excluded.crm_outlet_id, moncs_queue_calls.crm_outlet_id),
                 branch_json = COALESCE(excluded.branch_json, moncs_queue_calls.branch_json),
                 counter_json = COALESCE(excluded.counter_json, moncs_queue_calls.counter_json),
                 staff_json = COALESCE(excluded.staff_json, moncs_queue_calls.staff_json),
                 crm_cs_id = COALESCE(excluded.crm_cs_id, moncs_queue_calls.crm_cs_id),
                 visit_id = COALESCE(excluded.visit_id, moncs_queue_calls.visit_id),
                 visit_json = COALESCE(excluded.visit_json, moncs_queue_calls.visit_json),
                 customer_nik_idx = COALESCE(excluded.customer_nik_idx, moncs_queue_calls.customer_nik_idx),
                 moncs_updated_at = COALESCE(excluded.moncs_updated_at, moncs_queue_calls.moncs_updated_at),
                 synced_at = excluded.synced_at`,
              [
                id, q.ticket ?? null, q.service ?? null, q.service_type ?? null, q.service_type_label ?? null,
                q.source ?? null, q.status ?? null, q.status_label ?? null, Number.isSafeInteger(q.recalls) ? q.recalls : 0,
                q.called_at ?? null, q.started_at ?? null, q.expires_at ?? null, q.served_at ?? null,
                Number.isSafeInteger(q.call_to_service_seconds) ? q.call_to_service_seconds : null,
                branchId, crmOutletId, jsonOrNull(q.branch), jsonOrNull(q.counter), jsonOrNull(q.staff), crmCsId,
                visitId, jsonOrNull(q.visit), nIdx, q.updated_at ?? null, now,
              ],
            );
            if (exists) updated++;
            else inserted++;
          }
        });
      },
    });

    const { n: total } = await get('SELECT COUNT(*) AS n FROM moncs_queue_calls');
    await markDone(resource, { count: result.totalRows, nextUpdatedSince: result.nextUpdatedSince, totalOverride: total });
    return { resource, pages: result.pages, totalFetched: result.totalRows, inserted, updated, nextUpdatedSince: result.nextUpdatedSince, syncedAt: now };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

export async function listCutoffs() {
  return all('SELECT * FROM branch_cutoffs ORDER BY crm_outlet_id ASC');
}

export async function upsertCutoff({ crm_outlet_id, moncs_started_at, note = null }) {
  const outletId = String(crm_outlet_id ?? '').trim();
  const startedAt = String(moncs_started_at ?? '').trim();
  if (!outletId) throw Object.assign(new Error('crm_outlet_id wajib diisi'), { status: 422 });
  if (!startedAt) throw Object.assign(new Error('moncs_started_at wajib diisi'), { status: 422 });
  const now = nowIso();
  return get(
    `INSERT INTO branch_cutoffs (crm_outlet_id, moncs_started_at, note, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (crm_outlet_id) DO UPDATE SET
       moncs_started_at = excluded.moncs_started_at,
       note = excluded.note,
       updated_at = excluded.updated_at
     RETURNING *`,
    [outletId, startedAt, note ? String(note).trim() : null, now],
  );
}

export async function deleteCutoff(crmOutletId) {
  return (await run('DELETE FROM branch_cutoffs WHERE crm_outlet_id = ?', [String(crmOutletId ?? '').trim()])) > 0;
}

export async function syncIonbitVisits(opts = {}) {
  const resource = 'ionbit_visits';
  if (inFlight.has(resource)) {
    throw Object.assign(new Error('sinkronisasi ionbit_visits sedang berjalan'), { status: 409 });
  }
  inFlight.add(resource);
  await markStart(resource);
  try {
    const { updatedSince, cursor: startCursor } = await getSavedCursor(resource);
    const maxPages = Math.min(Math.max(parseInt(opts.maxPages ?? process.env.MONITORING_CS_IONBIT_VISITS_MAX_PAGES ?? '200', 10) || 200, 1), 5000);
    let inserted = 0;
    let updated = 0;
    let lastSyncMeta = null;
    const now = nowIso();

    const result = await fetchCursorPages('ionbit-visits', {
      updatedSince,
      startCursor,
      limit: 200,
      maxPages,
      opts,
      onPage: async (rows, body) => {
        if (body?.sync) lastSyncMeta = body.sync;
        if (!rows.length) return;
        await transaction(async () => {
          for (const v of rows) {
            if (!v?.id) continue;
            const id = String(v.id);
            const rawPhone = v.customer?.phone ?? v.customer?.phone_e164 ?? null;
            const phoneE164 = normalizePhoneE164(v.customer?.phone_e164 ?? rawPhone);
            const phoneEnc = encPhone(rawPhone);
            const phoneE164Enc = encPhone(phoneE164);
            const phoneIdx = phoneE164 ? phoneE164Index(phoneE164) : null;
            const phoneMask = maskPhone(rawPhone);
            const nik = normalizeNik(v.customer?.nik);
            const nIdx = nik ? nikIndex(nik) : null;
            const nMask = nik ? maskNik(nik) : null;
            const ionbitCustId = Number.isSafeInteger(v.customer?.ionbit_customer_id) ? v.customer.ionbit_customer_id : null;
            const ionbitOutletId = Number.isSafeInteger(v.outlet?.ionbit_outlet_id) ? v.outlet.ionbit_outlet_id : null;
            const branchId = v.branch?.id ? String(v.branch.id) : null;
            const crmOutletId = v.branch?.crm_outlet_id !== null && v.branch?.crm_outlet_id !== undefined
              ? String(v.branch.crm_outlet_id)
              : (ionbitOutletId !== null ? String(ionbitOutletId) : null);
            const exists = await get('SELECT id FROM moncs_ionbit_visits WHERE id = ?', [id]);

            await run(
              `INSERT INTO moncs_ionbit_visits (
                 id, visit_date, date_suspect, recorded_at,
                 ionbit_customer_id, customer_name, customer_phone_enc, customer_phone_e164_enc, customer_phone_e164_idx, customer_phone_mask,
                 customer_nik_idx, customer_nik_mask,
                 ionbit_outlet_id, outlet_name, branch_id, crm_outlet_id, branch_json, staff_json,
                 transaction_count, total, grand_total, transactions_json, deleted, moncs_updated_at, synced_at
               ) VALUES (
                 ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?,
                 ?, ?,
                 ?, ?, ?, ?, ?::jsonb, ?::jsonb,
                 ?, ?, ?, ?::jsonb, ?, ?, ?
               )
               ON CONFLICT (id) DO UPDATE SET
                 visit_date = COALESCE(excluded.visit_date, moncs_ionbit_visits.visit_date),
                 date_suspect = excluded.date_suspect,
                 recorded_at = COALESCE(excluded.recorded_at, moncs_ionbit_visits.recorded_at),
                 ionbit_customer_id = COALESCE(excluded.ionbit_customer_id, moncs_ionbit_visits.ionbit_customer_id),
                 customer_name = COALESCE(excluded.customer_name, moncs_ionbit_visits.customer_name),
                 customer_phone_enc = COALESCE(excluded.customer_phone_enc, moncs_ionbit_visits.customer_phone_enc),
                 customer_phone_e164_enc = COALESCE(excluded.customer_phone_e164_enc, moncs_ionbit_visits.customer_phone_e164_enc),
                 customer_phone_e164_idx = COALESCE(excluded.customer_phone_e164_idx, moncs_ionbit_visits.customer_phone_e164_idx),
                 customer_phone_mask = COALESCE(excluded.customer_phone_mask, moncs_ionbit_visits.customer_phone_mask),
                 customer_nik_idx = COALESCE(excluded.customer_nik_idx, moncs_ionbit_visits.customer_nik_idx),
                 customer_nik_mask = COALESCE(excluded.customer_nik_mask, moncs_ionbit_visits.customer_nik_mask),
                 ionbit_outlet_id = COALESCE(excluded.ionbit_outlet_id, moncs_ionbit_visits.ionbit_outlet_id),
                 outlet_name = COALESCE(excluded.outlet_name, moncs_ionbit_visits.outlet_name),
                 branch_id = COALESCE(excluded.branch_id, moncs_ionbit_visits.branch_id),
                 crm_outlet_id = COALESCE(excluded.crm_outlet_id, moncs_ionbit_visits.crm_outlet_id),
                 branch_json = COALESCE(excluded.branch_json, moncs_ionbit_visits.branch_json),
                 staff_json = COALESCE(excluded.staff_json, moncs_ionbit_visits.staff_json),
                 transaction_count = excluded.transaction_count,
                 total = excluded.total,
                 grand_total = excluded.grand_total,
                 transactions_json = COALESCE(excluded.transactions_json, moncs_ionbit_visits.transactions_json),
                 deleted = excluded.deleted,
                 moncs_updated_at = COALESCE(excluded.moncs_updated_at, moncs_ionbit_visits.moncs_updated_at),
                 synced_at = excluded.synced_at`,
              [
                id,
                v.date ?? null,
                v.date_suspect ? 1 : 0,
                v.recorded_at ?? null,
                ionbitCustId,
                v.customer?.name ?? null,
                phoneEnc,
                phoneE164Enc,
                phoneIdx,
                phoneMask,
                nIdx,
                nMask,
                ionbitOutletId,
                v.outlet?.name ?? null,
                branchId,
                crmOutletId,
                jsonOrNull(v.branch),
                jsonOrNull(v.staff),
                Number.isSafeInteger(v.transaction_count) ? v.transaction_count : (Array.isArray(v.transactions) ? v.transactions.length : 0),
                Number.isSafeInteger(v.total) ? v.total : 0,
                Number.isSafeInteger(v.grand_total) ? v.grand_total : 0,
                jsonOrNull(v.transactions),
                v.deleted ? 1 : 0,
                v.updated_at ?? null,
                now,
              ],
            );
            if (exists) updated++;
            else inserted++;
          }
        });
        if (body?.has_more && body?.next_cursor) {
          await saveCursorProgress(resource, body.next_cursor);
        }
      },
    });

    const { n: total } = await get('SELECT COUNT(*) AS n FROM moncs_ionbit_visits');
    await markDone(resource, {
      count: result.totalRows,
      nextUpdatedSince: result.hasMore ? null : result.nextUpdatedSince,
      nextCursor: result.hasMore ? result.nextCursor : null,
      totalOverride: total,
      status: result.hasMore ? 'partial' : 'ok',
    });
    return {
      resource,
      pages: result.pages,
      totalFetched: result.totalRows,
      inserted,
      updated,
      hasMore: Boolean(result.hasMore),
      nextUpdatedSince: result.nextUpdatedSince,
      syncMeta: lastSyncMeta,
      syncedAt: now,
    };
  } catch (err) {
    await markError(resource, err);
    throw err;
  } finally {
    inFlight.delete(resource);
  }
}

export async function runMoncsSync(resource, opts) {
  if (resource === 'branches') return syncBranches(opts);
  if (resource === 'customers') return syncCustomers(opts);
  if (resource === 'visits') return syncVisits(opts);
  if (resource === 'google_reviews') return syncGoogleReviews(opts);
  if (resource === 'queue_calls') return syncQueueCalls(opts);
  if (resource === 'ionbit_visits') return syncIonbitVisits(opts);
  throw Object.assign(new Error(`sinkronisasi "${resource}" tidak dikenal`), { status: 400 });
}

/**
 * Optional background auto-sync scheduler (enabled only when MONITORING_CS_SYNC_ENABLED=1).
 * Runs resources sequentially to stay safely within the 300 req/min rate limit.
 */
export function startMoncsScheduler() {
  if (process.env.MONITORING_CS_SYNC_ENABLED !== '1') return () => {};
  const { configured } = getMoncsConfig();
  if (!configured) {
    console.warn('[moncs] auto-sync enabled but MONITORING_CS_API_KEY is empty; scheduler not started');
    return () => {};
  }
  const intervalMs = Math.max(Number(process.env.MONITORING_CS_SYNC_INTERVAL_MS) || 600_000, 60_000);
  const branchesMs = Math.max(Number(process.env.MONITORING_CS_BRANCHES_INTERVAL_MS) || 86_400_000, 300_000);
  let stopped = false;

  const runSeq = async (list) => {
    for (const r of list) {
      if (stopped) return;
      try { await runMoncsSync(r); }
      catch (err) { console.error(`[moncs] scheduled sync ${r} failed:`, err.message); }
    }
  };

  const tBranches = setInterval(() => runSeq(['branches']), branchesMs);
  const incr = ['customers', 'visits', 'google_reviews', 'queue_calls'];
  if (process.env.MONITORING_CS_SYNC_IONBIT_VISITS === '1') incr.push('ionbit_visits');
  const tIncr = setInterval(() => runSeq(incr), intervalMs);
  tBranches.unref();
  tIncr.unref();
  console.log(`[moncs] auto-sync scheduler active (incremental=${intervalMs}ms, branches=${branchesMs}ms)`);
  return () => { stopped = true; clearInterval(tBranches); clearInterval(tIncr); };
}
