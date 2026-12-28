// Monitoring CS synchronization worker:
//  - Fase 1: connection check (/me) & /branches -> outlets
//  - Fase 2: /customers -> moncs_customers & /google-reviews -> moncs_google_reviews (UU PDP encrypted)
// Uses sync_state for tracking status/cursors and guards against overlapping runs.
import { all, get, run, bulkInsert, transaction } from '../dbManager.js';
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

/**
 * Splits items into conflict-free waves by key so each bulkInsert statement
 * hits every conflict key at most once while preserving exact sequential merge order
 * when a page ever contains duplicate keys.
 */
function splitConflictWaves(items, keyFn) {
  const waves = [];
  for (const item of items) {
    const key = keyFn(item);
    let wave = null;
    for (const w of waves) {
      if (!w.has(key)) { wave = w; break; }
    }
    if (!wave) { wave = new Map(); waves.push(wave); }
    wave.set(key, item);
  }
  return waves.map((w) => Array.from(w.values()));
}

const BRANCH_INSERT_TYPES = {
  external_id: 'text',
  moncs_branch_id: 'text',
  rei_branch_id: 'bigint',
  code: 'text',
  name: 'text',
  phone: 'text',
  address: 'text',
  city_name: 'text',
  opening_hours: 'text',
  opening_note: 'text',
  maps_url: 'text',
  gold_price_per_gram: 'bigint',
  gold_price_updated_at: 'text',
  counter_count: 'int',
  moncs_synced_at: 'text',
  status_aktif: 'smallint',
  created_at: 'text',
  updated_at: 'text',
};

const CUSTOMER_TYPES = {
  nik_idx: 'text',
  nik_enc: 'text',
  nik_mask: 'text',
  id_type: 'text',
  id_number_enc: 'text',
  nationality: 'text',
  name: 'text',
  birth_date_enc: 'text',
  address_enc: 'text',
  phone_enc: 'text',
  phone_e164_enc: 'text',
  phone_e164_idx: 'text',
  phone_mask: 'text',
  identity_verified: 'smallint',
  identity_json: 'jsonb',
  first_visit_at: 'text',
  last_visit_at: 'text',
  first_branch_json: 'jsonb',
  last_branch_json: 'jsonb',
  branches_visited_json: 'jsonb',
  last_staff_json: 'jsonb',
  acquisition_source: 'text',
  last_cancellation_json: 'jsonb',
  stats_json: 'jsonb',
  review_json: 'jsonb',
  transaction_user_id: 'bigint',
  moncs_created_at: 'text',
  moncs_updated_at: 'text',
  synced_at: 'text',
};

const CUSTOMER_UPSERT_SUFFIX = `ON CONFLICT (nik_idx) DO UPDATE SET
  nik_enc = excluded.nik_enc,
  nik_mask = excluded.nik_mask,
  id_type = COALESCE(excluded.id_type, moncs_customers.id_type),
  id_number_enc = CASE WHEN excluded.identity_verified = 1 OR moncs_customers.id_number_enc IS NULL THEN COALESCE(excluded.id_number_enc, moncs_customers.id_number_enc) ELSE moncs_customers.id_number_enc END,
  nationality = COALESCE(excluded.nationality, moncs_customers.nationality),
  name = CASE WHEN excluded.identity_verified = 1 OR moncs_customers.name IS NULL OR moncs_customers.name = '' THEN excluded.name ELSE moncs_customers.name END,
  birth_date_enc = CASE WHEN excluded.identity_verified = 1 OR moncs_customers.birth_date_enc IS NULL THEN COALESCE(excluded.birth_date_enc, moncs_customers.birth_date_enc) ELSE moncs_customers.birth_date_enc END,
  address_enc = COALESCE(excluded.address_enc, moncs_customers.address_enc),
  phone_enc = COALESCE(excluded.phone_enc, moncs_customers.phone_enc),
  phone_e164_enc = COALESCE(excluded.phone_e164_enc, moncs_customers.phone_e164_enc),
  phone_e164_idx = COALESCE(excluded.phone_e164_idx, moncs_customers.phone_e164_idx),
  phone_mask = COALESCE(excluded.phone_mask, moncs_customers.phone_mask),
  identity_verified = GREATEST(moncs_customers.identity_verified, excluded.identity_verified),
  identity_json = COALESCE(excluded.identity_json, moncs_customers.identity_json),
  first_visit_at = COALESCE(excluded.first_visit_at, moncs_customers.first_visit_at),
  last_visit_at = COALESCE(excluded.last_visit_at, moncs_customers.last_visit_at),
  first_branch_json = COALESCE(excluded.first_branch_json, moncs_customers.first_branch_json),
  last_branch_json = COALESCE(excluded.last_branch_json, moncs_customers.last_branch_json),
  branches_visited_json = COALESCE(excluded.branches_visited_json, moncs_customers.branches_visited_json),
  last_staff_json = COALESCE(excluded.last_staff_json, moncs_customers.last_staff_json),
  acquisition_source = COALESCE(excluded.acquisition_source, moncs_customers.acquisition_source),
  last_cancellation_json = COALESCE(excluded.last_cancellation_json, moncs_customers.last_cancellation_json),
  stats_json = COALESCE(excluded.stats_json, moncs_customers.stats_json),
  review_json = COALESCE(excluded.review_json, moncs_customers.review_json),
  transaction_user_id = COALESCE(moncs_customers.transaction_user_id, excluded.transaction_user_id),
  moncs_created_at = COALESCE(moncs_customers.moncs_created_at, excluded.moncs_created_at),
  moncs_updated_at = COALESCE(excluded.moncs_updated_at, moncs_customers.moncs_updated_at),
  synced_at = excluded.synced_at`;

const REVIEW_TYPES = {
  nik_idx: 'text',
  nik_mask: 'text',
  id_type: 'text',
  name: 'text',
  phone_mask: 'text',
  phone_e164_idx: 'text',
  ionbit_customer_id: 'bigint',
  google_reviewed: 'smallint',
  status: 'text',
  status_label: 'text',
  known_from: 'text',
  reviewed_at: 'text',
  reviewed_visit_json: 'jsonb',
  proof_url: 'text',
  last_requested_at: 'text',
  visit_count: 'int',
  last_visit_at: 'text',
  last_branch_json: 'jsonb',
  moncs_updated_at: 'text',
  synced_at: 'text',
};

const REVIEW_UPSERT_SUFFIX = `ON CONFLICT (nik_idx) DO UPDATE SET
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
  synced_at = excluded.synced_at`;

const VISIT_TYPES = {
  id: 'text',
  number: 'text',
  customer_nik_idx: 'text',
  customer_nik_mask: 'text',
  customer_name: 'text',
  customer_snapshot_enc: 'text',
  branch_id: 'text',
  crm_outlet_id: 'text',
  branch_json: 'jsonb',
  counter_json: 'jsonb',
  staff_json: 'jsonb',
  crm_cs_id: 'text',
  transaction_type: 'text',
  transaction_type_label: 'text',
  status: 'text',
  status_label: 'text',
  step: 'text',
  step_label: 'text',
  outcome: 'text',
  deal: 'boolean',
  cancel_reason: 'text',
  invalidation_json: 'jsonb',
  cancellation_json: 'jsonb',
  is_demo: 'smallint',
  gold_price_per_gram: 'bigint',
  price_list_json: 'jsonb',
  survey_json: 'jsonb',
  identity_check_json: 'jsonb',
  ownership_json: 'jsonb',
  documents_json: 'jsonb',
  items_json: 'jsonb',
  totals_json: 'jsonb',
  nota_total: 'bigint',
  payout_json: 'jsonb',
  payment_json: 'jsonb',
  purchased_bars_json: 'jsonb',
  rating: 'numeric',
  rating_comment: 'text',
  google_review_json: 'jsonb',
  nota_url: 'text',
  check_result_url: 'text',
  moncs_created_at: 'text',
  approved_at: 'text',
  signed_at: 'text',
  paid_at: 'text',
  received_at: 'text',
  completed_at: 'text',
  cancelled_at: 'text',
  whatsapp_sent_at: 'text',
  moncs_updated_at: 'text',
  synced_at: 'text',
};

const VISIT_UPSERT_SUFFIX = `ON CONFLICT (id) DO UPDATE SET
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
  synced_at = excluded.synced_at`;

const QUEUE_CALL_TYPES = {
  id: 'text',
  ticket: 'text',
  service: 'text',
  service_type: 'text',
  service_type_label: 'text',
  source: 'text',
  status: 'text',
  status_label: 'text',
  recalls: 'int',
  called_at: 'text',
  started_at: 'text',
  expires_at: 'text',
  served_at: 'text',
  call_to_service_seconds: 'int',
  branch_id: 'text',
  crm_outlet_id: 'text',
  branch_json: 'jsonb',
  counter_json: 'jsonb',
  staff_json: 'jsonb',
  crm_cs_id: 'text',
  visit_id: 'text',
  visit_json: 'jsonb',
  customer_nik_idx: 'text',
  moncs_updated_at: 'text',
  synced_at: 'text',
};

const QUEUE_CALL_UPSERT_SUFFIX = `ON CONFLICT (id) DO UPDATE SET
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
  synced_at = excluded.synced_at`;

const IONBIT_VISIT_TYPES = {
  id: 'text',
  visit_date: 'text',
  date_suspect: 'smallint',
  recorded_at: 'text',
  ionbit_customer_id: 'bigint',
  customer_name: 'text',
  customer_phone_enc: 'text',
  customer_phone_e164_enc: 'text',
  customer_phone_e164_idx: 'text',
  customer_phone_mask: 'text',
  customer_nik_idx: 'text',
  customer_nik_mask: 'text',
  ionbit_outlet_id: 'bigint',
  outlet_name: 'text',
  branch_id: 'text',
  crm_outlet_id: 'text',
  branch_json: 'jsonb',
  staff_json: 'jsonb',
  transaction_count: 'int',
  total: 'bigint',
  grand_total: 'bigint',
  transactions_json: 'jsonb',
  deleted: 'smallint',
  moncs_updated_at: 'text',
  synced_at: 'text',
};

const IONBIT_VISIT_UPSERT_SUFFIX = `ON CONFLICT (id) DO UPDATE SET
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
  synced_at = excluded.synced_at`;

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
      const prepared = [];
      const moncsIds = [];
      const extIds = [];
      for (const b of branches) {
        if (!b?.id || !b?.name) continue;
        const moncsId = String(b.id);
        const crmOutletId = b.crm_outlet_id !== null && b.crm_outlet_id !== undefined ? String(b.crm_outlet_id) : null;
        moncsIds.push(moncsId);
        if (crmOutletId) extIds.push(crmOutletId);
        prepared.push({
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
          status_aktif: 1,
          created_at: now,
          updated_at: now,
        });
      }
      if (!prepared.length) return;

      const existingRows = await all(
        `SELECT id, moncs_branch_id, external_id FROM outlets
         WHERE moncs_branch_id = ANY(?::text[]) OR external_id = ANY(?::text[])`,
        [Array.from(new Set(moncsIds)), Array.from(new Set(extIds))],
      );
      const byMoncsId = new Map();
      const byExtId = new Map();
      for (const r of existingRows) {
        if (r.moncs_branch_id) byMoncsId.set(r.moncs_branch_id, r);
        if (r.external_id) byExtId.set(r.external_id, r);
      }

      const toUpdate = [];
      const toInsert = [];
      for (const vals of prepared) {
        let existing = byMoncsId.get(vals.moncs_branch_id) ?? null;
        if (!existing && vals.external_id) {
          existing = byExtId.get(vals.external_id) ?? null;
          if (existing) linked++;
        }
        if (existing) {
          toUpdate.push({ id: existing.id, ...vals });
          updated++;
        } else {
          toInsert.push(vals);
          inserted++;
        }
      }

      for (const wave of splitConflictWaves(toUpdate, (r) => r.id)) {
        await run(
          `UPDATE outlets AS o SET
             moncs_branch_id = v.moncs_branch_id,
             external_id = COALESCE(o.external_id, v.external_id),
             rei_branch_id = COALESCE(v.rei_branch_id, o.rei_branch_id),
             code = COALESCE(v.code, o.code),
             name = v.name,
             address = COALESCE(v.address, o.address),
             city_name = COALESCE(v.city_name, o.city_name),
             phone = COALESCE(v.phone, o.phone),
             opening_hours = COALESCE(v.opening_hours, o.opening_hours),
             opening_note = COALESCE(v.opening_note, o.opening_note),
             maps_url = COALESCE(v.maps_url, o.maps_url),
             gold_price_per_gram = v.gold_price_per_gram,
             gold_price_updated_at = v.gold_price_updated_at,
             counter_count = v.counter_count,
             moncs_synced_at = v.moncs_synced_at,
             updated_at = v.updated_at
           FROM unnest(
             ?::bigint[], ?::text[], ?::text[], ?::bigint[], ?::text[], ?::text[],
             ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[],
             ?::bigint[], ?::text[], ?::int[], ?::text[], ?::text[]
           ) AS v(
             id, moncs_branch_id, external_id, rei_branch_id, code, name,
             address, city_name, phone, opening_hours, opening_note, maps_url,
             gold_price_per_gram, gold_price_updated_at, counter_count, moncs_synced_at, updated_at
           )
           WHERE o.id = v.id`,
          [
            wave.map((r) => r.id),
            wave.map((r) => r.moncs_branch_id),
            wave.map((r) => r.external_id),
            wave.map((r) => r.rei_branch_id),
            wave.map((r) => r.code),
            wave.map((r) => r.name),
            wave.map((r) => r.address),
            wave.map((r) => r.city_name),
            wave.map((r) => r.phone),
            wave.map((r) => r.opening_hours),
            wave.map((r) => r.opening_note),
            wave.map((r) => r.maps_url),
            wave.map((r) => r.gold_price_per_gram),
            wave.map((r) => r.gold_price_updated_at),
            wave.map((r) => r.counter_count),
            wave.map((r) => r.moncs_synced_at),
            wave.map((r) => r.updated_at),
          ],
        );
      }

      for (const wave of splitConflictWaves(toInsert, (r) => r.moncs_branch_id)) {
        await bulkInsert('outlets', BRANCH_INSERT_TYPES, wave);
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
 * Safe Ionbit customer matching (section 5.4), batched per page:
 * matches ONLY when BOTH normalized phone_e164 AND normalized name match exactly.
 * Never merges by phone number alone (families share numbers).
 */
async function batchMatchTransactionUsers(phoneBlindIndexes) {
  const unique = Array.from(new Set(phoneBlindIndexes.filter(Boolean)));
  if (!unique.length) return new Map();
  const rows = await all(
    'SELECT id, no_telepon_idx, nama_user FROM transaction_users WHERE no_telepon_idx = ANY(?::text[])',
    [unique],
  );
  const map = new Map();
  for (const r of rows) {
    let list = map.get(r.no_telepon_idx);
    if (!list) { list = []; map.set(r.no_telepon_idx, list); }
    list.push({ id: r.id, normName: normalizeName(r.nama_user) });
  }
  return map;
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
          const candidates = [];
          const nikIndices = [];
          for (const c of rows) {
            const nik = normalizeNik(c?.nik);
            if (!nik || !c?.name) continue;
            const nIdx = nikIndex(nik);
            const rawPhone = c.phone_e164 ?? c.phone;
            const localPhone = rawPhone ? toLocalMobile(rawPhone) : null;
            const phoneBlindIdx = localPhone ? blindIndex(localPhone, PURPOSE.CUSTOMER_PHONE) : null;
            nikIndices.push(nIdx);
            candidates.push({ c, nik, nIdx, normName: normalizeName(c.name), phoneBlindIdx });
          }
          if (!candidates.length) return;

          const existingRows = await all(
            'SELECT nik_idx, transaction_user_id FROM moncs_customers WHERE nik_idx = ANY(?::text[])',
            [Array.from(new Set(nikIndices))],
          );
          const existingMap = new Map(existingRows.map((r) => [r.nik_idx, r.transaction_user_id ?? null]));

          const missingMatchIndexes = candidates
            .filter((item) => !existingMap.get(item.nIdx) && item.phoneBlindIdx)
            .map((item) => item.phoneBlindIdx);
          const txUsersByPhone = await batchMatchTransactionUsers(missingMatchIndexes);

          const batch = [];
          for (const { c, nik, nIdx, normName, phoneBlindIdx } of candidates) {
            const verified = c.identity?.verified === true ? 1 : 0;
            const phoneE164 = normalizePhoneE164(c.phone_e164 ?? c.phone);
            const existed = existingMap.has(nIdx);
            let txUserId = existed ? existingMap.get(nIdx) : null;
            if (!txUserId && phoneBlindIdx) {
              const hit = txUsersByPhone.get(phoneBlindIdx)?.find((m) => m.normName === normName);
              if (hit) {
                txUserId = hit.id;
                matchedIonbit++;
              }
            }
            existingMap.set(nIdx, txUserId);
            if (existed) updated++;
            else inserted++;

            batch.push({
              nik_idx: nIdx,
              nik_enc: encIdentity(nik),
              nik_mask: maskNik(nik),
              id_type: c.id_type ? String(c.id_type) : null,
              id_number_enc: encIdentity(c.id_number),
              nationality: c.nationality ? String(c.nationality) : null,
              name: normName,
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
              synced_at: now,
            });
          }

          for (const wave of splitConflictWaves(batch, (r) => r.nik_idx)) {
            await bulkInsert('moncs_customers', CUSTOMER_TYPES, wave, CUSTOMER_UPSERT_SUFFIX);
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
          const batch = [];
          for (const r of rows) {
            const nik = normalizeNik(r?.nik);
            if (!nik || !r?.name) continue;
            const nIdx = nikIndex(nik);
            const phoneE164 = normalizePhoneE164(r.phone_e164 ?? r.phone);
            const reviewed = r.google_reviewed === true ? 1 : 0;
            batch.push({
              nik_idx: nIdx,
              nik_mask: maskNik(nik),
              id_type: r.id_type ? String(r.id_type) : null,
              name: normalizeName(r.name),
              phone_mask: maskPhone(phoneE164 ?? r.phone),
              phone_e164_idx: phoneE164Index(phoneE164),
              ionbit_customer_id: Number.isSafeInteger(r.ionbit_customer_id) ? r.ionbit_customer_id : null,
              google_reviewed: reviewed,
              status: r.status ? String(r.status) : (reviewed ? 'sudah' : 'belum'),
              status_label: r.status_label ? String(r.status_label) : null,
              known_from: r.known_from ? String(r.known_from) : null,
              reviewed_at: r.reviewed_at ?? null,
              reviewed_visit_json: jsonOrNull(r.reviewed_visit),
              proof_url: r.proof_url ? String(r.proof_url) : null,
              last_requested_at: r.last_requested_at ?? null,
              visit_count: Number.isSafeInteger(r.visit_count) ? r.visit_count : 0,
              last_visit_at: r.last_visit_at ?? null,
              last_branch_json: jsonOrNull(r.last_branch),
              moncs_updated_at: r.updated_at ?? null,
              synced_at: now,
            });
          }
          if (!batch.length) return;

          const existingRows = await all(
            'SELECT nik_idx FROM moncs_google_reviews WHERE nik_idx = ANY(?::text[])',
            [Array.from(new Set(batch.map((r) => r.nik_idx)))],
          );
          const existingSet = new Set(existingRows.map((r) => r.nik_idx));
          for (const item of batch) {
            if (existingSet.has(item.nik_idx)) updated++;
            else { existingSet.add(item.nik_idx); inserted++; }
          }
          for (const wave of splitConflictWaves(batch, (r) => r.nik_idx)) {
            await bulkInsert('moncs_google_reviews', REVIEW_TYPES, wave, REVIEW_UPSERT_SUFFIX);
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
          const batch = [];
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

            batch.push({
              id,
              number: v.number ?? null,
              customer_nik_idx: nIdx,
              customer_nik_mask: nMask,
              customer_name: custName,
              customer_snapshot_enc: snapEnc,
              branch_id: branchId,
              crm_outlet_id: crmOutletId,
              branch_json: jsonOrNull(v.branch),
              counter_json: jsonOrNull(v.counter),
              staff_json: jsonOrNull(v.staff),
              crm_cs_id: crmCsId,
              transaction_type: v.transaction_type ?? null,
              transaction_type_label: v.transaction_type_label ?? null,
              status: v.status ?? null,
              status_label: v.status_label ?? null,
              step: v.step ?? null,
              step_label: v.step_label ?? null,
              outcome: v.outcome ?? null,
              deal,
              cancel_reason: v.cancel_reason ?? null,
              invalidation_json: jsonOrNull(v.invalidation),
              cancellation_json: jsonOrNull(v.cancellation),
              is_demo: v.is_demo === true ? 1 : 0,
              gold_price_per_gram: Number.isSafeInteger(v.gold_price_per_gram) ? v.gold_price_per_gram : null,
              price_list_json: jsonOrNull(v.price_list),
              survey_json: jsonOrNull(v.survey),
              identity_check_json: jsonOrNull(v.identity_check),
              ownership_json: jsonOrNull(v.ownership),
              documents_json: jsonOrNull(v.documents),
              items_json: jsonOrNull(v.items),
              totals_json: jsonOrNull(v.totals),
              nota_total: notaTotal,
              payout_json: jsonOrNull(v.payout),
              payment_json: jsonOrNull(v.payment),
              purchased_bars_json: jsonOrNull(v.purchased_bars),
              rating,
              rating_comment: v.rating_comment ?? null,
              google_review_json: jsonOrNull(v.google_review),
              nota_url: v.nota_url ?? null,
              check_result_url: v.check_result_url ?? null,
              moncs_created_at: v.created_at ?? null,
              approved_at: v.approved_at ?? null,
              signed_at: v.signed_at ?? null,
              paid_at: v.paid_at ?? null,
              received_at: v.received_at ?? null,
              completed_at: v.completed_at ?? null,
              cancelled_at: v.cancelled_at ?? null,
              whatsapp_sent_at: v.whatsapp_sent_at ?? null,
              moncs_updated_at: v.updated_at ?? null,
              synced_at: now,
            });
          }
          if (!batch.length) return;

          const existingRows = await all(
            'SELECT id FROM moncs_visits WHERE id = ANY(?::text[])',
            [Array.from(new Set(batch.map((r) => r.id)))],
          );
          const existingSet = new Set(existingRows.map((r) => r.id));
          for (const item of batch) {
            if (existingSet.has(item.id)) updated++;
            else { existingSet.add(item.id); inserted++; }
          }
          for (const wave of splitConflictWaves(batch, (r) => r.id)) {
            await bulkInsert('moncs_visits', VISIT_TYPES, wave, VISIT_UPSERT_SUFFIX);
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
          const batch = [];
          for (const q of rows) {
            if (!q?.id) continue;
            const id = String(q.id);
            const branchId = q.branch?.id ? String(q.branch.id) : null;
            const crmOutletId = q.branch?.crm_outlet_id !== null && q.branch?.crm_outlet_id !== undefined ? String(q.branch.crm_outlet_id) : null;
            const crmCsId = q.staff?.crm_cs_id !== null && q.staff?.crm_cs_id !== undefined ? String(q.staff.crm_cs_id) : null;
            const visitId = q.visit?.id ? String(q.visit.id) : null;
            const nik = normalizeNik(q.visit?.customer?.nik);
            const nIdx = nik ? nikIndex(nik) : null;

            batch.push({
              id,
              ticket: q.ticket ?? null,
              service: q.service ?? null,
              service_type: q.service_type ?? null,
              service_type_label: q.service_type_label ?? null,
              source: q.source ?? null,
              status: q.status ?? null,
              status_label: q.status_label ?? null,
              recalls: Number.isSafeInteger(q.recalls) ? q.recalls : 0,
              called_at: q.called_at ?? null,
              started_at: q.started_at ?? null,
              expires_at: q.expires_at ?? null,
              served_at: q.served_at ?? null,
              call_to_service_seconds: Number.isSafeInteger(q.call_to_service_seconds) ? q.call_to_service_seconds : null,
              branch_id: branchId,
              crm_outlet_id: crmOutletId,
              branch_json: jsonOrNull(q.branch),
              counter_json: jsonOrNull(q.counter),
              staff_json: jsonOrNull(q.staff),
              crm_cs_id: crmCsId,
              visit_id: visitId,
              visit_json: jsonOrNull(q.visit),
              customer_nik_idx: nIdx,
              moncs_updated_at: q.updated_at ?? null,
              synced_at: now,
            });
          }
          if (!batch.length) return;

          const existingRows = await all(
            'SELECT id FROM moncs_queue_calls WHERE id = ANY(?::text[])',
            [Array.from(new Set(batch.map((r) => r.id)))],
          );
          const existingSet = new Set(existingRows.map((r) => r.id));
          for (const item of batch) {
            if (existingSet.has(item.id)) updated++;
            else { existingSet.add(item.id); inserted++; }
          }
          for (const wave of splitConflictWaves(batch, (r) => r.id)) {
            await bulkInsert('moncs_queue_calls', QUEUE_CALL_TYPES, wave, QUEUE_CALL_UPSERT_SUFFIX);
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
          const batch = [];
          for (const v of rows) {
            if (!v?.id) continue;
            const id = String(v.id);
            const rawPhone = v.customer?.phone ?? v.customer?.phone_e164 ?? null;
            const phoneE164 = normalizePhoneE164(v.customer?.phone_e164 ?? rawPhone);
            const nik = normalizeNik(v.customer?.nik);
            const ionbitCustId = Number.isSafeInteger(v.customer?.ionbit_customer_id) ? v.customer.ionbit_customer_id : null;
            const ionbitOutletId = Number.isSafeInteger(v.outlet?.ionbit_outlet_id) ? v.outlet.ionbit_outlet_id : null;
            const branchId = v.branch?.id ? String(v.branch.id) : null;
            const crmOutletId = v.branch?.crm_outlet_id !== null && v.branch?.crm_outlet_id !== undefined
              ? String(v.branch.crm_outlet_id)
              : (ionbitOutletId !== null ? String(ionbitOutletId) : null);

            batch.push({
              id,
              visit_date: v.date ?? null,
              date_suspect: v.date_suspect ? 1 : 0,
              recorded_at: v.recorded_at ?? null,
              ionbit_customer_id: ionbitCustId,
              customer_name: v.customer?.name ?? null,
              customer_phone_enc: encPhone(rawPhone),
              customer_phone_e164_enc: encPhone(phoneE164),
              customer_phone_e164_idx: phoneE164 ? phoneE164Index(phoneE164) : null,
              customer_phone_mask: maskPhone(rawPhone),
              customer_nik_idx: nik ? nikIndex(nik) : null,
              customer_nik_mask: nik ? maskNik(nik) : null,
              ionbit_outlet_id: ionbitOutletId,
              outlet_name: v.outlet?.name ?? null,
              branch_id: branchId,
              crm_outlet_id: crmOutletId,
              branch_json: jsonOrNull(v.branch),
              staff_json: jsonOrNull(v.staff),
              transaction_count: Number.isSafeInteger(v.transaction_count) ? v.transaction_count : (Array.isArray(v.transactions) ? v.transactions.length : 0),
              total: Number.isSafeInteger(v.total) ? v.total : 0,
              grand_total: Number.isSafeInteger(v.grand_total) ? v.grand_total : 0,
              transactions_json: jsonOrNull(v.transactions),
              deleted: v.deleted ? 1 : 0,
              moncs_updated_at: v.updated_at ?? null,
              synced_at: now,
            });
          }
          if (!batch.length) return;

          const existingRows = await all(
            'SELECT id FROM moncs_ionbit_visits WHERE id = ANY(?::text[])',
            [Array.from(new Set(batch.map((r) => r.id)))],
          );
          const existingSet = new Set(existingRows.map((r) => r.id));
          for (const item of batch) {
            if (existingSet.has(item.id)) updated++;
            else { existingSet.add(item.id); inserted++; }
          }
          for (const wave of splitConflictWaves(batch, (r) => r.id)) {
            await bulkInsert('moncs_ionbit_visits', IONBIT_VISIT_TYPES, wave, IONBIT_VISIT_UPSERT_SUFFIX);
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
