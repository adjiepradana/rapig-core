// Read-only API over Monitoring CS synced tables (Fase 2: customers & google-reviews).
// PII (nik, id_number, birth_date, address, phone) is always masked unless role === 'admin' asks for ?include_sensitive=1.
import { all, get } from '../dbManager.js';
import { HttpError, pagination, notFound, forbidden } from './common.js';
import { nikIndex, phoneE164Index, decIdentity, decPhone } from '../sync/moncsPii.js';
import { decryptJson, PURPOSE } from '../cryptoVault.js';

function wantsReveal(query, actor) {
  if (query.get('include_sensitive') !== '1') return false;
  if (actor.role !== 'admin') throw forbidden('only admin may read sensitive Monitoring CS identity data');
  return true;
}

function presentCustomer(row, reveal) {
  if (!row) return row;
  const out = {
    nik_idx: row.nik_idx,
    nik: row.nik_mask,
    id_type: row.id_type ?? null,
    nationality: row.nationality ?? null,
    name: row.name,
    phone: row.phone_mask ?? null,
    identity_verified: Boolean(row.identity_verified),
    identity: row.identity_json ?? null,
    first_visit_at: row.first_visit_at ?? null,
    last_visit_at: row.last_visit_at ?? null,
    first_branch: row.first_branch_json ?? null,
    last_branch: row.last_branch_json ?? null,
    branches_visited: row.branches_visited_json ?? [],
    last_staff: row.last_staff_json ?? null,
    acquisition_source: row.acquisition_source ?? null,
    last_cancellation: row.last_cancellation_json ?? null,
    stats: row.stats_json ?? null,
    review: row.review_json ?? null,
    transaction_user_id: row.transaction_user_id ?? null,
    created_at: row.moncs_created_at ?? null,
    updated_at: row.moncs_updated_at ?? null,
    synced_at: row.synced_at,
  };
  if (reveal) {
    try { out.nik = decIdentity(row.nik_enc); } catch { out.nik_error = 'decryption failed'; }
    try { out.id_number = decIdentity(row.id_number_enc); } catch { out.id_number_error = 'decryption failed'; }
    try { out.birth_date = decIdentity(row.birth_date_enc); } catch { out.birth_date_error = 'decryption failed'; }
    try { out.address = decIdentity(row.address_enc); } catch { out.address_error = 'decryption failed'; }
    try { out.phone = decPhone(row.phone_enc) ?? decPhone(row.phone_e164_enc); } catch { out.phone_error = 'decryption failed'; }
    try { out.phone_e164 = decPhone(row.phone_e164_enc); } catch { out.phone_e164_error = 'decryption failed'; }
  }
  return out;
}

function presentReview(row) {
  if (!row) return row;
  return {
    nik_idx: row.nik_idx,
    nik: row.nik_mask,
    id_type: row.id_type ?? null,
    name: row.name,
    phone: row.phone_mask ?? null,
    ionbit_customer_id: row.ionbit_customer_id ?? null,
    google_reviewed: Boolean(row.google_reviewed),
    status: row.status,
    status_label: row.status_label ?? null,
    known_from: row.known_from ?? null,
    reviewed_at: row.reviewed_at ?? null,
    reviewed_visit: row.reviewed_visit_json ?? null,
    proof_url: row.proof_url ?? null,
    last_requested_at: row.last_requested_at ?? null,
    visit_count: row.visit_count ?? 0,
    last_visit_at: row.last_visit_at ?? null,
    last_branch: row.last_branch_json ?? null,
    updated_at: row.moncs_updated_at ?? null,
    synced_at: row.synced_at,
  };
}

function branchScopeClause(actor, col, params) {
  if (!actor.cabang) return null;
  params.actor_cabang = actor.cabang;
  return `lower(${col}->>'name') = lower(:actor_cabang)`;
}

async function listCustomers(query, actor) {
  const reveal = wantsReveal(query, actor);
  const clauses = [];
  const params = {};
  const bClause = branchScopeClause(actor, 'last_branch_json', params);
  if (bClause) clauses.push(bClause);

  const q = (query.get('q') ?? '').trim();
  if (q) {
    clauses.push("name ILIKE :q ESCAPE '\\'");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const phone = (query.get('phone') ?? '').trim();
  if (phone) {
    const idx = phoneE164Index(phone);
    if (!idx) throw new HttpError(400, 'INVALID_VALUE', 'invalid phone filter');
    clauses.push('phone_e164_idx = :phone_idx');
    params.phone_idx = idx;
  }
  const nik = (query.get('nik') ?? '').trim();
  if (nik) {
    clauses.push('nik_idx = :nik_idx');
    params.nik_idx = /^[0-9a-f]{64}$/i.test(nik) ? nik.toLowerCase() : nikIndex(nik);
  }
  const verified = query.get('verified');
  if (verified === 'true' || verified === '1') clauses.push('identity_verified = 1');
  else if (verified === 'false' || verified === '0') clauses.push('identity_verified = 0');

  const gRev = query.get('google_reviewed');
  if (gRev === 'true' || gRev === '1') clauses.push("COALESCE((review_json->>'google_reviewed')::boolean, false) = true");
  else if (gRev === 'false' || gRev === '0') clauses.push("COALESCE((review_json->>'google_reviewed')::boolean, false) = false");

  const branch = (query.get('branch') ?? '').trim();
  if (branch) {
    clauses.push("(lower(last_branch_json->>'code') = lower(:branch) OR last_branch_json->>'id' = :branch OR last_branch_json->>'crm_outlet_id' = :branch)");
    params.branch = branch;
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM moncs_customers ${where}`, params);
  const rows = await all(
    `SELECT * FROM moncs_customers ${where} ORDER BY moncs_updated_at DESC NULLS LAST, nik_idx LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => presentCustomer(r, reveal)), total, limit, offset };
}

async function getCustomer(key, query, actor) {
  const reveal = wantsReveal(query, actor);
  const idx = /^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : nikIndex(key);
  const row = await get('SELECT * FROM moncs_customers WHERE nik_idx = ?', [idx]);
  if (!row) throw notFound('customer');
  if (actor.cabang && String(row.last_branch_json?.name ?? '').toLowerCase() !== actor.cabang.toLowerCase()) {
    throw notFound('customer');
  }
  return { data: presentCustomer(row, reveal) };
}

async function listReviews(query, actor) {
  const clauses = [];
  const params = {};
  const bClause = branchScopeClause(actor, 'last_branch_json', params);
  if (bClause) clauses.push(bClause);

  const q = (query.get('q') ?? '').trim();
  if (q) {
    clauses.push("name ILIKE :q ESCAPE '\\'");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const status = (query.get('status') ?? '').trim().toLowerCase();
  if (status) {
    if (!['sudah', 'diminta', 'belum'].includes(status)) throw new HttpError(400, 'INVALID_VALUE', 'status must be sudah, diminta, or belum');
    clauses.push('status = :status');
    params.status = status;
  }
  const reviewed = query.get('reviewed');
  if (reviewed === 'true' || reviewed === '1') clauses.push('google_reviewed = 1');
  else if (reviewed === 'false' || reviewed === '0') clauses.push('google_reviewed = 0');

  const phone = (query.get('phone') ?? '').trim();
  if (phone) {
    const idx = phoneE164Index(phone);
    if (!idx) throw new HttpError(400, 'INVALID_VALUE', 'invalid phone filter');
    clauses.push('phone_e164_idx = :phone_idx');
    params.phone_idx = idx;
  }
  const nik = (query.get('nik') ?? '').trim();
  if (nik) {
    clauses.push('nik_idx = :nik_idx');
    params.nik_idx = /^[0-9a-f]{64}$/i.test(nik) ? nik.toLowerCase() : nikIndex(nik);
  }
  const branch = (query.get('branch') ?? '').trim();
  if (branch) {
    clauses.push("(lower(last_branch_json->>'code') = lower(:branch) OR lower(reviewed_visit_json->'branch'->>'code') = lower(:branch) OR last_branch_json->>'crm_outlet_id' = :branch)");
    params.branch = branch;
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM moncs_google_reviews ${where}`, params);
  const rows = await all(
    `SELECT * FROM moncs_google_reviews ${where} ORDER BY moncs_updated_at DESC NULLS LAST, nik_idx LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map(presentReview), total, limit, offset };
}

async function reviewStats(actor) {
  const params = {};
  const bClause = branchScopeClause(actor, 'last_branch_json', params);
  const where = bClause ? `WHERE ${bClause}` : '';
  const totals = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'sudah') AS sudah,
            COUNT(*) FILTER (WHERE status = 'diminta') AS diminta,
            COUNT(*) FILTER (WHERE status = 'belum') AS belum,
            COUNT(*) FILTER (WHERE proof_url IS NOT NULL) AS with_proof
     FROM moncs_google_reviews ${where}`,
    params,
  );
  const byBranch = await all(
    `SELECT COALESCE(last_branch_json->>'name', 'Tidak diketahui') AS key,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'sudah') AS sudah,
            COUNT(*) FILTER (WHERE status = 'diminta') AS diminta,
            COUNT(*) FILTER (WHERE status = 'belum') AS belum
     FROM moncs_google_reviews ${where}
     GROUP BY 1 ORDER BY total DESC, key LIMIT 50`,
    params,
  );
  return { ...totals, byBranch };
}

function presentVisit(row, reveal, full = false) {
  if (!row) return row;
  const out = {
    id: row.id,
    number: row.number ?? null,
    customer_nik_idx: row.customer_nik_idx ?? null,
    customer_nik: row.customer_nik_mask ?? null,
    customer_name: row.customer_name ?? null,
    branch: row.branch_json ?? null,
    crm_outlet_id: row.crm_outlet_id ?? null,
    counter: row.counter_json ?? null,
    staff: row.staff_json ?? null,
    crm_cs_id: row.crm_cs_id ?? null,
    transaction_type: row.transaction_type ?? null,
    transaction_type_label: row.transaction_type_label ?? null,
    status: row.status ?? null,
    status_label: row.status_label ?? null,
    step: row.step ?? null,
    step_label: row.step_label ?? null,
    outcome: row.outcome ?? null,
    deal: row.deal ?? null,
    cancel_reason: row.cancel_reason ?? null,
    invalidation: row.invalidation_json ?? null,
    cancellation: row.cancellation_json ?? null,
    is_demo: Boolean(row.is_demo),
    gold_price_per_gram: row.gold_price_per_gram ?? null,
    totals: row.totals_json ?? null,
    nota_total: row.nota_total ?? null,
    payout: row.payout_json ?? null,
    payment: row.payment_json ?? null,
    rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
    rating_comment: row.rating_comment ?? null,
    google_review: row.google_review_json ?? null,
    nota_url: row.nota_url ?? null,
    check_result_url: row.check_result_url ?? null,
    created_at: row.moncs_created_at ?? null,
    completed_at: row.completed_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    updated_at: row.moncs_updated_at ?? null,
    synced_at: row.synced_at,
  };
  if (full) {
    out.price_list = row.price_list_json ?? null;
    out.survey = row.survey_json ?? null;
    out.identity_check = row.identity_check_json ?? null;
    out.ownership = row.ownership_json ?? null;
    out.documents = row.documents_json ?? [];
    out.items = row.items_json ?? [];
    out.purchased_bars = row.purchased_bars_json ?? [];
    out.approved_at = row.approved_at ?? null;
    out.signed_at = row.signed_at ?? null;
    out.paid_at = row.paid_at ?? null;
    out.received_at = row.received_at ?? null;
    out.whatsapp_sent_at = row.whatsapp_sent_at ?? null;
  }
  if (reveal && row.customer_snapshot_enc) {
    try { out.customer_snapshot = decryptJson(row.customer_snapshot_enc, PURPOSE.MONCS_CUSTOMER_IDENTITY); }
    catch { out.customer_snapshot_error = 'decryption failed'; }
  }
  return out;
}

function presentQueueCall(row) {
  if (!row) return row;
  return {
    id: row.id,
    ticket: row.ticket ?? null,
    service: row.service ?? null,
    service_type: row.service_type ?? null,
    service_type_label: row.service_type_label ?? null,
    source: row.source ?? null,
    status: row.status ?? null,
    status_label: row.status_label ?? null,
    recalls: row.recalls ?? 0,
    called_at: row.called_at ?? null,
    started_at: row.started_at ?? null,
    expires_at: row.expires_at ?? null,
    served_at: row.served_at ?? null,
    call_to_service_seconds: row.call_to_service_seconds ?? null,
    branch: row.branch_json ?? null,
    crm_outlet_id: row.crm_outlet_id ?? null,
    counter: row.counter_json ?? null,
    staff: row.staff_json ?? null,
    crm_cs_id: row.crm_cs_id ?? null,
    visit_id: row.visit_id ?? null,
    visit: row.visit_json ?? null,
    customer_nik_idx: row.customer_nik_idx ?? null,
    updated_at: row.moncs_updated_at ?? null,
    synced_at: row.synced_at,
  };
}

async function listVisits(query, actor) {
  const reveal = wantsReveal(query, actor);
  const clauses = [];
  const params = {};
  const bClause = branchScopeClause(actor, 'branch_json', params);
  if (bClause) clauses.push(bClause);

  const q = (query.get('q') ?? '').trim();
  if (q) {
    clauses.push("(number ILIKE :q ESCAPE '\\' OR customer_name ILIKE :q ESCAPE '\\')");
    params.q = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  }
  const branch = (query.get('branch') ?? '').trim();
  if (branch) {
    clauses.push("(lower(branch_json->>'code') = lower(:branch) OR branch_id = :branch OR crm_outlet_id = :branch)");
    params.branch = branch;
  }
  const type = (query.get('type') ?? '').trim().toLowerCase();
  if (type) {
    clauses.push('lower(transaction_type) = :type');
    params.type = type;
  }
  const status = (query.get('status') ?? '').trim();
  if (status) {
    const list = status.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length) { clauses.push('lower(status) = ANY(:statuses)'); params.statuses = list; }
  }
  const outcome = (query.get('outcome') ?? '').trim();
  if (outcome) {
    const list = outcome.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length) { clauses.push('lower(outcome) = ANY(:outcomes)'); params.outcomes = list; }
  }
  const reasonCode = (query.get('reason_code') ?? '').trim();
  if (reasonCode) {
    clauses.push("cancellation_json->>'reason_code' = :reason_code");
    params.reason_code = reasonCode;
  }
  const nik = (query.get('customer_nik') ?? '').trim();
  if (nik) {
    clauses.push('customer_nik_idx = :nik_idx');
    params.nik_idx = /^[0-9a-f]{64}$/i.test(nik) ? nik.toLowerCase() : nikIndex(nik);
  }
  const from = (query.get('from') ?? '').trim();
  if (from) { clauses.push('moncs_created_at >= :from'); params.from = from; }
  const to = (query.get('to') ?? '').trim();
  if (to) { clauses.push('moncs_created_at < :to'); params.to = to; }
  if (query.get('exclude_invalidated') === '1' || query.get('exclude_invalidated') === 'true') {
    clauses.push('invalidation_json IS NULL');
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM moncs_visits ${where}`, params);
  const rows = await all(
    `SELECT * FROM moncs_visits ${where} ORDER BY moncs_created_at DESC NULLS LAST, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => presentVisit(r, reveal, false)), total, limit, offset };
}

async function getVisit(idOrNumber, query, actor) {
  const reveal = wantsReveal(query, actor);
  const altNumber = idOrNumber.startsWith('RE-') ? idOrNumber.replaceAll('-', '/') : idOrNumber;
  const row = await get('SELECT * FROM moncs_visits WHERE id = ? OR number = ?', [idOrNumber, altNumber]);
  if (!row) throw notFound('visit');
  if (actor.cabang && String(row.branch_json?.name ?? '').toLowerCase() !== actor.cabang.toLowerCase()) {
    throw notFound('visit');
  }
  return { data: presentVisit(row, reveal, true) };
}

async function visitStats(actor) {
  const params = {};
  const bClause = branchScopeClause(actor, 'branch_json', params);
  const where = bClause ? `WHERE ${bClause}` : '';
  const summary = await get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE invalidation_json IS NOT NULL) AS invalidated,
            COUNT(*) FILTER (WHERE outcome = 'sold' AND invalidation_json IS NULL) AS sold_count,
            COUNT(*) FILTER (WHERE outcome = 'checked') AS checked_count,
            COUNT(*) FILTER (WHERE outcome IN ('cancelled_by_customer', 'cancelled')) AS cancelled_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'lunas' AND invalidation_json IS NULL) AS lunas_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'dicek' AND invalidation_json IS NULL) AS dicek_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'batal' AND invalidation_json IS NULL) AS batal_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'menunggu_pembayaran' AND invalidation_json IS NULL) AS menunggu_pembayaran_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'dibayar' AND invalidation_json IS NULL) AS dibayar_count,
            COUNT(*) FILTER (WHERE lower(COALESCE(status, '')) = 'aktif' AND invalidation_json IS NULL) AS aktif_count,
            COUNT(*) FILTER (WHERE transaction_type IN ('jual', 'tukar') AND outcome = 'sold' AND invalidation_json IS NULL) AS jual_count,
            COALESCE(SUM(nota_total) FILTER (WHERE transaction_type IN ('jual', 'tukar') AND outcome = 'sold' AND invalidation_json IS NULL), 0) AS jual_total_nominal,
            COUNT(*) FILTER (WHERE transaction_type = 'beli' AND outcome = 'sold' AND invalidation_json IS NULL) AS beli_count,
            COALESCE(SUM(nota_total) FILTER (WHERE transaction_type = 'beli' AND outcome = 'sold' AND invalidation_json IS NULL), 0) AS beli_total_nominal
     FROM moncs_visits ${where}`,
    params,
  );
  const statusWhere = `${where ? where + ' AND ' : 'WHERE '} invalidation_json IS NULL`;
  const byStatus = await all(
    `SELECT COALESCE(lower(NULLIF(trim(status), '')), 'tidak_diketahui') AS status,
            COUNT(*) AS count
     FROM moncs_visits ${statusWhere}
     GROUP BY 1 ORDER BY count DESC, 1`,
    params,
  );
  // Exclude salah_input from cancellation reason analysis per section 7.2a.
  const cancelWhere = `${where ? where + ' AND ' : 'WHERE '} outcome IN ('cancelled_by_customer', 'cancelled') AND COALESCE(cancellation_json->>'reason_code', '') <> 'salah_input'`;
  const topReasons = await all(
    `SELECT COALESCE(cancellation_json->>'reason_code', 'tidak_diketahui') AS reason_code,
            COALESCE(cancellation_json->>'reason', cancel_reason, 'Tidak diketahui') AS reason,
            COUNT(*) AS count
     FROM moncs_visits ${cancelWhere}
     GROUP BY 1, 2 ORDER BY count DESC, 1 LIMIT 15`,
    params,
  );
  return { ...summary, byStatus, topCancellationReasons: topReasons };
}

async function listQueueCalls(query, actor) {
  const clauses = [];
  const params = {};
  const bClause = branchScopeClause(actor, 'branch_json', params);
  if (bClause) clauses.push(bClause);

  const branch = (query.get('branch') ?? '').trim();
  if (branch) {
    clauses.push("(lower(branch_json->>'code') = lower(:branch) OR branch_id = :branch OR crm_outlet_id = :branch)");
    params.branch = branch;
  }
  const status = (query.get('status') ?? '').trim();
  if (status) {
    const list = status.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length) { clauses.push('lower(status) = ANY(:statuses)'); params.statuses = list; }
  }
  const ticket = (query.get('ticket') ?? '').trim();
  if (ticket) { clauses.push('lower(ticket) = lower(:ticket)'); params.ticket = ticket; }
  const nik = (query.get('customer_nik') ?? '').trim();
  if (nik) {
    clauses.push('customer_nik_idx = :nik_idx');
    params.nik_idx = /^[0-9a-f]{64}$/i.test(nik) ? nik.toLowerCase() : nikIndex(nik);
  }
  const from = (query.get('from') ?? '').trim();
  if (from) { clauses.push('called_at >= :from'); params.from = from; }
  const to = (query.get('to') ?? '').trim();
  if (to) { clauses.push('called_at < :to'); params.to = to; }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM moncs_queue_calls ${where}`, params);
  const rows = await all(
    `SELECT * FROM moncs_queue_calls ${where} ORDER BY called_at DESC NULLS LAST, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map(presentQueueCall), total, limit, offset };
}

async function queueCallStats(actor) {
  const params = {};
  const bClause = branchScopeClause(actor, 'branch_json', params);
  const where = bClause ? `WHERE ${bClause}` : '';
  return get(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'served') AS served,
            COUNT(*) FILTER (WHERE status = 'called') AS called,
            COUNT(*) FILTER (WHERE status = 'superseded') AS superseded,
            COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled,
            COALESCE(SUM(recalls), 0) AS total_recalls,
            ROUND(AVG(call_to_service_seconds) FILTER (WHERE call_to_service_seconds IS NOT NULL), 1) AS avg_wait_seconds
     FROM moncs_queue_calls ${where}`,
    params,
  );
}

const COMBINED_CACHE_TTL_MS = Math.max(Number(process.env.MONCS_COMBINED_CACHE_TTL_MS ?? 300_000) || 0, 0);
const combinedCache = new Map(); // scopeKey -> { expiresAt, value, pending }

/** Clears cached combinedAnalytics results (call after MonCS sync, cutoff edits, imports, or clears). */
export function invalidateCombinedAnalyticsCache() {
  combinedCache.clear();
}

async function computeCombinedAnalytics(scopeFilter) {
  const [cutoffs, ionbitRows, moncsRows] = await Promise.all([
    all('SELECT crm_outlet_id, moncs_started_at FROM branch_cutoffs ORDER BY crm_outlet_id ASC'),
    all(
      `SELECT o.external_id AS crm_outlet_id,
              COALESCE(MIN(o.name), MIN(u.cabang_toko), '(tanpa cabang)') AS name,
              lower(COALESCE(u.cabang_toko, '')) AS cabang_key,
              bc.moncs_started_at AS cutoff_at,
              COUNT(*) FILTER (WHERE t.jenis_aktivitas = 'JUAL_EMAS') AS jual_count,
              COALESCE(SUM(t.nominal) FILTER (WHERE t.jenis_aktivitas = 'JUAL_EMAS'), 0) AS jual_nominal,
              COUNT(*) FILTER (WHERE t.jenis_aktivitas = 'BELI_EMAS') AS beli_count,
              COALESCE(SUM(t.nominal) FILTER (WHERE t.jenis_aktivitas = 'BELI_EMAS'), 0) AS beli_nominal
       FROM gold_transactions t
       JOIN transaction_users u ON u.id = t.user_id
       LEFT JOIN outlets o ON lower(o.name) = lower(u.cabang_toko)
       LEFT JOIN branch_cutoffs bc ON bc.crm_outlet_id = o.external_id
       WHERE t.jenis_aktivitas IN ('JUAL_EMAS', 'BELI_EMAS')
         AND (bc.moncs_started_at IS NULL OR t.waktu_transaksi < bc.moncs_started_at)
         ${scopeFilter ? 'AND lower(u.cabang_toko) = :scope' : ''}
       GROUP BY o.external_id, lower(COALESCE(u.cabang_toko, '')), bc.moncs_started_at`,
      scopeFilter ? { scope: scopeFilter } : {},
    ),
    all(
      `SELECT mv.crm_outlet_id,
              COALESCE(MIN(mv.branch_json->>'name'), '(tanpa cabang)') AS name,
              lower(COALESCE(mv.branch_json->>'name', '')) AS cabang_key,
              bc.moncs_started_at AS cutoff_at,
              COUNT(*) FILTER (WHERE mv.transaction_type IN ('jual', 'tukar')) AS jual_count,
              COALESCE(SUM(mv.nota_total) FILTER (WHERE mv.transaction_type IN ('jual', 'tukar')), 0) AS jual_nominal,
              COUNT(*) FILTER (WHERE mv.transaction_type = 'beli') AS beli_count,
              COALESCE(SUM(mv.nota_total) FILTER (WHERE mv.transaction_type = 'beli'), 0) AS beli_nominal
       FROM moncs_visits mv
       LEFT JOIN branch_cutoffs bc ON bc.crm_outlet_id = mv.crm_outlet_id
       WHERE mv.outcome = 'sold' AND mv.invalidation_json IS NULL
         AND (bc.moncs_started_at IS NULL OR mv.moncs_created_at >= bc.moncs_started_at)
         ${scopeFilter ? "AND lower(COALESCE(mv.branch_json->>'name', '')) = :scope" : ''}
       GROUP BY mv.crm_outlet_id, lower(COALESCE(mv.branch_json->>'name', '')), bc.moncs_started_at`,
      scopeFilter ? { scope: scopeFilter } : {},
    ),
  ]);

  const buckets = new Map();
  const slot = (key, name, crmOutletId = null, cutoff = null) => {
    let b = buckets.get(key);
    if (!b) {
      b = {
        crm_outlet_id: crmOutletId,
        name: name || '(tanpa cabang)',
        cutoff_at: cutoff,
        ionbit_jual_count: 0,
        ionbit_jual_nominal: 0,
        ionbit_beli_count: 0,
        ionbit_beli_nominal: 0,
        moncs_jual_count: 0,
        moncs_jual_nominal: 0,
        moncs_beli_count: 0,
        moncs_beli_nominal: 0,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const r of ionbitRows) {
    const b = slot(r.crm_outlet_id ? `ext:${r.crm_outlet_id}` : `name:${r.cabang_key}`, r.name, r.crm_outlet_id, r.cutoff_at);
    b.ionbit_jual_count += Number(r.jual_count || 0);
    b.ionbit_jual_nominal += Number(r.jual_nominal || 0);
    b.ionbit_beli_count += Number(r.beli_count || 0);
    b.ionbit_beli_nominal += Number(r.beli_nominal || 0);
  }
  for (const r of moncsRows) {
    const b = slot(r.crm_outlet_id ? `ext:${r.crm_outlet_id}` : `name:${r.cabang_key}`, r.name, r.crm_outlet_id, r.cutoff_at);
    b.moncs_jual_count += Number(r.jual_count || 0);
    b.moncs_jual_nominal += Number(r.jual_nominal || 0);
    b.moncs_beli_count += Number(r.beli_count || 0);
    b.moncs_beli_nominal += Number(r.beli_nominal || 0);
  }

  const branches = [...buckets.values()].map((b) => ({
    ...b,
    total_jual_count: b.ionbit_jual_count + b.moncs_jual_count,
    total_jual_nominal: b.ionbit_jual_nominal + b.moncs_jual_nominal,
    total_beli_count: b.ionbit_beli_count + b.moncs_beli_count,
    total_beli_nominal: b.ionbit_beli_nominal + b.moncs_beli_nominal,
  })).sort((a, b) => (b.total_jual_nominal + b.total_beli_nominal) - (a.total_jual_nominal + a.total_beli_nominal));

  const totals = branches.reduce((acc, b) => {
    acc.ionbit_jual_nominal += b.ionbit_jual_nominal;
    acc.ionbit_beli_nominal += b.ionbit_beli_nominal;
    acc.moncs_jual_nominal += b.moncs_jual_nominal;
    acc.moncs_beli_nominal += b.moncs_beli_nominal;
    acc.total_jual_count += b.total_jual_count;
    acc.total_jual_nominal += b.total_jual_nominal;
    acc.total_beli_count += b.total_beli_count;
    acc.total_beli_nominal += b.total_beli_nominal;
    return acc;
  }, {
    ionbit_jual_nominal: 0, ionbit_beli_nominal: 0,
    moncs_jual_nominal: 0, moncs_beli_nominal: 0,
    total_jual_count: 0, total_jual_nominal: 0,
    total_beli_count: 0, total_beli_nominal: 0,
  });

  return { totals, cutoffsConfigured: cutoffs.length, branches };
}

async function combinedAnalytics(actor) {
  const scopeFilter = actor.cabang ? actor.cabang.toLowerCase() : null;
  if (COMBINED_CACHE_TTL_MS <= 0) return computeCombinedAnalytics(scopeFilter);
  const key = scopeFilter ?? '__all__';
  const now = Date.now();
  const hit = combinedCache.get(key);
  if (hit && hit.value && now < hit.expiresAt) return hit.value;
  if (hit && hit.pending) return hit.pending;
  const pending = computeCombinedAnalytics(scopeFilter).then((value) => {
    combinedCache.set(key, { value, expiresAt: Date.now() + COMBINED_CACHE_TTL_MS, pending: null });
    return value;
  }).catch((err) => {
    if (combinedCache.get(key)?.pending === pending) combinedCache.delete(key);
    throw err;
  });
  combinedCache.set(key, { value: hit?.value ?? null, expiresAt: hit?.expiresAt ?? 0, pending });
  return pending;
}

function presentIonbitVisit(row, reveal) {
  if (!row) return row;
  const out = {
    id: row.id,
    source: 'ionbit',
    date: row.visit_date ?? null,
    date_suspect: Boolean(row.date_suspect),
    recorded_at: row.recorded_at ?? null,
    customer: row.ionbit_customer_id !== null || row.customer_name || row.customer_phone_mask || row.customer_nik_idx
      ? {
          ionbit_customer_id: row.ionbit_customer_id ?? null,
          name: row.customer_name ?? null,
          phone: row.customer_phone_mask ?? null,
          nik_idx: row.customer_nik_idx ?? null,
          nik: row.customer_nik_mask ?? null,
        }
      : null,
    outlet: row.ionbit_outlet_id !== null || row.outlet_name
      ? { ionbit_outlet_id: row.ionbit_outlet_id ?? null, name: row.outlet_name ?? null }
      : null,
    branch: row.branch_json ?? null,
    crm_outlet_id: row.crm_outlet_id ?? null,
    staff: row.staff_json ?? [],
    transaction_count: row.transaction_count ?? 0,
    total: row.total ?? 0,
    grand_total: row.grand_total ?? 0,
    transactions: row.transactions_json ?? [],
    deleted: Boolean(row.deleted),
    updated_at: row.moncs_updated_at ?? null,
    synced_at: row.synced_at,
  };
  if (reveal && out.customer) {
    try { out.customer.phone = decPhone(row.customer_phone_enc) ?? decPhone(row.customer_phone_e164_enc); }
    catch { out.customer.phone_error = 'decryption failed'; }
    try { out.customer.phone_e164 = decPhone(row.customer_phone_e164_enc); }
    catch { out.customer.phone_e164_error = 'decryption failed'; }
  }
  return out;
}

async function listIonbitVisits(query, actor) {
  const reveal = wantsReveal(query, actor);
  const clauses = [];
  const params = {};
  if (actor.cabang) {
    clauses.push("(lower(outlet_name) = lower(:actor_cabang) OR lower(branch_json->>'name') = lower(:actor_cabang))");
    params.actor_cabang = actor.cabang;
  }
  const branch = (query.get('branch') ?? '').trim();
  if (branch) {
    clauses.push("(lower(branch_json->>'code') = lower(:branch) OR branch_id = :branch OR crm_outlet_id = :branch)");
    params.branch = branch;
  }
  const outletId = (query.get('ionbit_outlet_id') ?? '').trim();
  if (outletId) {
    if (!/^\d{1,15}$/.test(outletId)) throw new HttpError(400, 'INVALID_VALUE', 'ionbit_outlet_id must be an integer');
    clauses.push('ionbit_outlet_id = :outlet_id');
    params.outlet_id = Number(outletId);
  }
  const custId = (query.get('ionbit_customer_id') ?? '').trim();
  if (custId) {
    if (!/^\d{1,15}$/.test(custId)) throw new HttpError(400, 'INVALID_VALUE', 'ionbit_customer_id must be an integer');
    clauses.push('ionbit_customer_id = :cust_id');
    params.cust_id = Number(custId);
  }
  const phone = (query.get('phone') ?? '').trim();
  if (phone) {
    const idx = phoneE164Index(phone);
    if (!idx) throw new HttpError(400, 'INVALID_VALUE', 'invalid phone filter');
    clauses.push('customer_phone_e164_idx = :phone_idx');
    params.phone_idx = idx;
  }
  const nik = (query.get('nik') ?? '').trim();
  if (nik) {
    clauses.push('customer_nik_idx = :nik_idx');
    params.nik_idx = /^[0-9a-f]{64}$/i.test(nik) ? nik.toLowerCase() : nikIndex(nik);
  }
  const dateFrom = (query.get('date_from') ?? '').trim();
  if (dateFrom) { clauses.push('visit_date >= :date_from'); params.date_from = dateFrom; }
  const dateTo = (query.get('date_to') ?? '').trim();
  if (dateTo) { clauses.push('visit_date <= :date_to'); params.date_to = dateTo; }
  if (query.get('include_deleted') !== '1' && query.get('include_deleted') !== 'true') {
    clauses.push('deleted = 0');
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { limit, offset } = pagination(query);
  const { n: total } = await get(`SELECT COUNT(*) AS n FROM moncs_ionbit_visits ${where}`, params);
  const rows = await all(
    `SELECT * FROM moncs_ionbit_visits ${where} ORDER BY visit_date DESC NULLS LAST, moncs_updated_at DESC NULLS LAST, id LIMIT :limit OFFSET :offset`,
    { ...params, limit, offset },
  );
  return { data: rows.map((r) => presentIonbitVisit(r, reveal)), total, limit, offset };
}

async function ionbitVisitStats(actor) {
  const params = actor.cabang ? { actor_cabang: actor.cabang } : {};
  const where = actor.cabang ? "WHERE (lower(outlet_name) = lower(:actor_cabang) OR lower(branch_json->>'name') = lower(:actor_cabang))" : '';
  return get(
    `SELECT COUNT(*) FILTER (WHERE deleted = 0) AS total,
            COUNT(*) FILTER (WHERE deleted = 1) AS deleted_count,
            COUNT(*) FILTER (WHERE deleted = 0 AND date_suspect = 1) AS date_suspect_count,
            COUNT(*) FILTER (WHERE deleted = 0 AND customer_nik_idx IS NOT NULL) AS linked_nik_count,
            COALESCE(SUM(transaction_count) FILTER (WHERE deleted = 0), 0) AS total_transactions,
            COALESCE(SUM(total) FILTER (WHERE deleted = 0), 0) AS total_nominal,
            COALESCE(SUM(grand_total) FILTER (WHERE deleted = 0), 0) AS grand_total_nominal
     FROM moncs_ionbit_visits ${where}`,
    params,
  );
}

export async function handle({ method, segments, query, actor }) {
  if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'monitoring_cs API is read-only');
  const [resource, sub, extra] = segments;
  if (extra !== undefined) throw notFound('route');

  if (resource === 'customers') {
    if (!sub) return listCustomers(query, actor);
    return getCustomer(sub, query, actor);
  }
  if (resource === 'google-reviews' || resource === 'google_reviews') {
    if (sub === 'stats') return reviewStats(actor);
    if (!sub) return listReviews(query, actor);
    throw notFound('route');
  }
  if (resource === 'visits') {
    if (sub === 'stats') return visitStats(actor);
    if (!sub) return listVisits(query, actor);
    return getVisit(sub, query, actor);
  }
  if (resource === 'queue-calls' || resource === 'queue_calls') {
    if (sub === 'stats') return queueCallStats(actor);
    if (!sub) return listQueueCalls(query, actor);
    throw notFound('route');
  }
  if (resource === 'ionbit-visits' || resource === 'ionbit_visits') {
    if (sub === 'stats') return ionbitVisitStats(actor);
    if (!sub) return listIonbitVisits(query, actor);
    throw notFound('route');
  }
  if (resource === 'cutoffs' && !sub) {
    return { data: await all('SELECT * FROM branch_cutoffs ORDER BY crm_outlet_id ASC') };
  }
  if (resource === 'analytics' && sub === 'combined') {
    return combinedAnalytics(actor);
  }
  throw notFound('route');
}
