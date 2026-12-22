// Bulk import. Preview and commit run the exact same code inside one SQL transaction;
// preview simply rolls everything back, so its numbers are what a commit would do.
//
// Rows are handled in chunks: look up everything the chunk refers to, decide row by row in memory, then
// write the chunk with a few bulk statements. One round trip per row would take hours for large files.
import { all, get, run, transaction } from '../dbManager.js';
import { blindIndex, PURPOSE } from '../cryptoVault.js';
import { HttpError, nowIso } from '../handlers/common.js';
import * as karyawan from '../handlers/karyawanRepo.js';
import * as transactions from '../handlers/transactionRepo.js';
import * as outlets from '../handlers/outletsRepo.js';
import * as customerServices from '../handlers/customerServicesRepo.js';
import * as products from '../handlers/productsRepo.js';
import { parseUpload } from './parsers.js';
import { classify, fieldForColumn, extraColumnName, key, typeKey } from './classify.js';

const CHUNK = 1000;
const ROLLBACK = Symbol('preview');
const CATEGORIES = {
  karyawan: ['divisi', 'jabatan', 'cabang_toko', 'provinsi'],
  transactions: ['jenis_aktivitas', 'provinsi'],
  outlets: ['province'],
  customer_services: ['outlet_name'],
  products: ['category_name'],
};
const MAX_ERRORS = 100;
const TYPE_COLUMNS = ['divisi', 'jabatan'];

/** typeKey -> stored spelling of every divisi and jabatan already in the data. */
async function knownTypes() {
  const out = {};
  for (const column of TYPE_COLUMNS) {
    const types = out[column] = new Map();
    for (const { v } of await all(`SELECT ${column} AS v, COUNT(*) AS n FROM karyawan WHERE ${column} IS NOT NULL GROUP BY 1 ORDER BY n DESC, v`)) {
      if (!types.has(typeKey(v))) types.set(typeKey(v), v); // most used spelling wins
    }
  }
  return out;
}

const phoneIndex = (body) => blindIndex(transactions.normalizePhone(body.no_telepon), PURPOSE.CUSTOMER_PHONE);
const ledgerKey = (userId, r) => [userId, r.jenis_aktivitas, r.gramasi, r.nominal, r.waktu_transaksi].join('|');

/** What the database holds for the rows of one chunk, plus what the chunk is going to add to it. */
class Chunk {
  employees = new Map(); // nip -> already there?
  customers = new Map(); // phone index -> row (stored or about to be), null = unknown
  ledger = new Set();    // entries that were there before this import
  newEmployees = [];
  changedEmployees = new Map();
  newCustomers = new Set();
  changedCustomers = new Set();
  newRecords = [];
  outletsByExt = new Map();
  outletsByName = new Map();
  newOutlets = [];
  changedOutlets = new Map();
  csByExt = new Map();
  csByEmail = new Map();
  newCs = [];
  changedCs = new Map();
  prodByExt = new Map();
  prodBySku = new Map();
  newProds = [];
  changedProds = new Map();
  withoutGram = 0;       // new trades of unknown weight
  audit = [];            // { action, entity, row, payload() }: ids are only known once the rows are written

  constructor(ctx) { this.ctx = ctx; }

  /** Looks up everything these items refer to that has not been looked up yet. */
  async load(items) {
    const nips = new Set();
    const phones = new Set();
    const extIds = new Set();
    const outletNames = new Set();
    const csExtIds = new Set();
    const csEmails = new Set();
    const prodExtIds = new Set();
    const prodSkus = new Set();
    for (const item of items) {
      if (item.error) continue;
      if (item.cluster === 'products') {
        const ext = item.body.external_id ? String(item.body.external_id).trim() : '';
        const sku = item.body.sku ? String(item.body.sku).trim().toLowerCase() : '';
        if (ext && !this.prodByExt.has(ext)) prodExtIds.add(ext);
        if (sku && !this.prodBySku.has(sku)) prodSkus.add(sku);
      } else if (item.cluster === 'customer_services') {
        const ext = item.body.external_id ? String(item.body.external_id).trim() : '';
        const email = item.body.email ? String(item.body.email).trim().toLowerCase() : '';
        if (ext && !this.csByExt.has(ext)) csExtIds.add(ext);
        if (email && !this.csByEmail.has(email)) csEmails.add(email);
      } else if (item.cluster === 'outlets') {
        const ext = item.body.external_id ? String(item.body.external_id).trim() : '';
        const name = item.body.name ? String(item.body.name).trim().toLowerCase() : '';
        if (ext && !this.outletsByExt.has(ext)) extIds.add(ext);
        if (name && !this.outletsByName.has(name)) outletNames.add(name);
      } else if (item.cluster !== 'transactions') {
        const nip = String(item.body.nip ?? '').trim();
        if (nip && !this.employees.has(nip)) nips.add(nip);
      } else {
        try {
          const idx = phoneIndex(item.body);
          if (!this.customers.has(idx)) phones.add(idx);
        } catch { /* reported when the row is handled */ }
      }
    }
    if (prodExtIds.size || prodSkus.size) {
      const rows = await all(
        `SELECT * FROM products
         WHERE (external_id IS NOT NULL AND external_id = ANY(?))
            OR (sku IS NOT NULL AND lower(sku) = ANY(?))`,
        [[...prodExtIds], [...prodSkus]],
      );
      for (const r of rows) {
        if (r.external_id) this.prodByExt.set(r.external_id, r);
        if (r.sku) this.prodBySku.set(r.sku.toLowerCase(), r);
      }
    }
    if (csExtIds.size || csEmails.size) {
      const rows = await all(
        `SELECT * FROM customer_services
         WHERE (external_id IS NOT NULL AND external_id = ANY(?))
            OR (email IS NOT NULL AND lower(email) = ANY(?))`,
        [[...csExtIds], [...csEmails]],
      );
      for (const r of rows) {
        if (r.external_id) this.csByExt.set(r.external_id, r);
        if (r.email) this.csByEmail.set(r.email.toLowerCase(), r);
      }
    }
    if (extIds.size || outletNames.size) {
      const extArr = [...extIds];
      const nameArr = [...outletNames];
      const rows = await all(
        `SELECT * FROM outlets WHERE (external_id IS NOT NULL AND external_id = ANY(?)) OR lower(name) = ANY(?)`,
        [extArr, nameArr],
      );
      for (const r of rows) {
        if (r.external_id) this.outletsByExt.set(r.external_id, r);
        this.outletsByName.set(r.name.toLowerCase(), r);
      }
    }
    if (nips.size) {
      for (const nip of nips) this.employees.set(nip, null);
      for (const r of await all('SELECT * FROM karyawan WHERE nip = ANY(?)', [[...nips]])) this.employees.set(r.nip, r);
    }
    if (phones.size) {
      for (const idx of phones) this.customers.set(idx, null);
      const rows = await all(`SELECT id, no_telepon_idx, cabang_toko, status_jual, status_beli, transaksi_lama, data_tambahan_enc
                              FROM transaction_users WHERE no_telepon_idx = ANY(?)`, [[...phones]]);
      for (const r of rows) this.customers.set(r.no_telepon_idx, r);
      for (const r of await all(`SELECT user_id, jenis_aktivitas, gramasi, nominal, waktu_transaksi FROM gold_transactions
                                 WHERE user_id = ANY(?) AND id <= ?`, [rows.map((r) => r.id), this.ctx.ledgerHead])) this.ledger.add(ledgerKey(r.user_id, r));
    }
  }

  /** Returns 'inserted', 'updated' or 'skipped'; throws HttpError for invalid rows, which then leave no trace. */
  add(item) {
    if (item.cluster === 'products') return this.#addProduct(item);
    if (item.cluster === 'customer_services') return this.#addCustomerService(item);
    if (item.cluster === 'outlets') return this.#addOutlet(item);
    return item.cluster === 'transactions' ? this.#addTransaction(item) : this.#addEmployee(item);
  }

  #addProduct({ body }) {
    const row = products.buildProduct(body);
    const skuKey = row.sku ? row.sku.toLowerCase() : '';
    const existing = (row.external_id && this.prodByExt.get(row.external_id)) || (skuKey && this.prodBySku.get(skuKey));
    if (!existing) {
      this.newProds.push(row);
      if (row.external_id) this.prodByExt.set(row.external_id, row);
      if (skuKey) this.prodBySku.set(skuKey, row);
      return 'inserted';
    }
    if (!existing.id) {
      if (!products.productChanged(existing, row)) return 'skipped';
      Object.assign(existing, {
        ...row,
        external_id: row.external_id ?? existing.external_id,
        crm_created_at: row.crm_created_at ?? existing.crm_created_at,
      });
      return 'updated';
    }
    if (!products.productChanged(existing, row)) return 'skipped';
    const merged = {
      ...existing,
      ...row,
      id: existing.id,
      external_id: row.external_id ?? existing.external_id,
      sku: row.sku ?? existing.sku,
      referral_rate: row.referral_rate ?? existing.referral_rate,
      points_rate: row.points_rate ?? existing.points_rate,
      category_id: row.category_id ?? existing.category_id,
      category_name: row.category_name ?? existing.category_name,
      outlet_external_id: row.outlet_external_id ?? existing.outlet_external_id,
      outlet_name: row.outlet_name ?? existing.outlet_name,
      description: row.description ?? existing.description,
      crm_created_at: row.crm_created_at ?? existing.crm_created_at,
    };
    this.changedProds.set(existing.id, merged);
    if (merged.external_id) this.prodByExt.set(merged.external_id, merged);
    if (merged.sku) this.prodBySku.set(merged.sku.toLowerCase(), merged);
    return 'updated';
  }

  #addCustomerService({ body }) {
    const row = customerServices.buildCustomerService(body);
    const emailKey = row.email ? row.email.toLowerCase() : '';
    const existing = (row.external_id && this.csByExt.get(row.external_id)) || (emailKey && this.csByEmail.get(emailKey));
    if (!existing) {
      this.newCs.push(row);
      if (row.external_id) this.csByExt.set(row.external_id, row);
      if (emailKey) this.csByEmail.set(emailKey, row);
      return 'inserted';
    }
    if (!existing.id) {
      if (!customerServices.customerServiceChanged(existing, row)) return 'skipped';
      Object.assign(existing, {
        ...row,
        external_id: row.external_id ?? existing.external_id,
        moncs_staff_id: row.moncs_staff_id ?? existing.moncs_staff_id,
        crm_created_at: row.crm_created_at ?? existing.crm_created_at,
      });
      return 'updated';
    }
    if (!customerServices.customerServiceChanged(existing, row)) return 'skipped';
    const merged = {
      ...existing,
      ...row,
      id: existing.id,
      external_id: row.external_id ?? existing.external_id,
      moncs_staff_id: row.moncs_staff_id ?? existing.moncs_staff_id,
      nip: row.nip ?? existing.nip,
      email: row.email ?? existing.email,
      outlet_external_id: row.outlet_external_id ?? existing.outlet_external_id,
      outlet_name: row.outlet_name ?? existing.outlet_name,
      karyawan_id: row.karyawan_id ?? existing.karyawan_id,
      crm_created_at: row.crm_created_at ?? existing.crm_created_at,
    };
    this.changedCs.set(existing.id, merged);
    if (merged.external_id) this.csByExt.set(merged.external_id, merged);
    if (merged.email) this.csByEmail.set(merged.email.toLowerCase(), merged);
    return 'updated';
  }

  #addOutlet({ body }) {
    const row = outlets.buildOutlet(body);
    const nameKey = row.name.toLowerCase();
    const existing = (row.external_id && this.outletsByExt.get(row.external_id)) || this.outletsByName.get(nameKey);
    if (!existing) {
      this.newOutlets.push(row);
      if (row.external_id) this.outletsByExt.set(row.external_id, row);
      this.outletsByName.set(nameKey, row);
      return 'inserted';
    }
    if (!existing.id) {
      // Duplicate inside the same chunk: keep the latest values before insert.
      if (!outlets.outletChanged(existing, row)) return 'skipped';
      Object.assign(existing, {
        ...row,
        external_id: row.external_id ?? existing.external_id,
        crm_created_at: row.crm_created_at ?? existing.crm_created_at,
      });
      return 'updated';
    }
    if (!outlets.outletChanged(existing, row)) return 'skipped';
    const merged = {
      ...existing,
      ...row,
      id: existing.id,
      external_id: row.external_id ?? existing.external_id,
      crm_created_at: row.crm_created_at ?? existing.crm_created_at,
    };
    this.changedOutlets.set(existing.id, merged);
    if (merged.external_id) this.outletsByExt.set(merged.external_id, merged);
    this.outletsByName.set(nameKey, merged);
    return 'updated';
  }

  #addEmployee({ body }) {
    const existing = this.employees.get(String(body.nip ?? '').trim());
    if (!existing) {
      const row = karyawan.buildEmployee(body, this.ctx.actor);
      this.employees.set(row.nip, row);
      this.newEmployees.push(row);
      return 'inserted';
    }
    if (!existing.id) {
      // Duplicate inside the same chunk before insert: merge into pending row.
      const merged = karyawan.mergeEmployee(existing, body, this.ctx.actor);
      if (!merged) return 'skipped';
      Object.assign(existing, merged);
      return 'updated';
    }
    const merged = karyawan.mergeEmployee(existing, body, this.ctx.actor);
    if (!merged) return 'skipped';
    this.changedEmployees.set(existing.id, merged);
    this.employees.set(existing.nip, merged);
    return 'updated';
  }

  #addTransaction({ body, waktu, flags }) {
    const { actor, requestId } = this.ctx;
    const { jenis_aktivitas, gramasi, nominal, ...profile } = body;
    const idx = phoneIndex(profile);
    let row = this.customers.get(idx);
    if (row && actor.cabang && row.cabang_toko !== actor.cabang) {
      throw new HttpError(403, 'FORBIDDEN', 'nomor telepon sudah terdaftar di luar cabang ini');
    }
    // 1. everything that can fail
    const isNew = !row;
    const user = isNew ? transactions.buildUser(profile, actor, waktu) : null;
    const extra = isNew ? null : transactions.addMissingColumns(row, profile.data_tambahan);
    const record = jenis_aktivitas === 'HANYA_DAFTAR' ? null : transactions.buildRecord({ user_id: 1, jenis_aktivitas, gramasi, nominal }, { allowUnknownGram: true });
    // 2. apply
    if (isNew) {
      row = user.row;
      this.customers.set(idx, row);
      this.newCustomers.add(row);
      this.#log('USER_REGISTER', 'transaction_users', row, () => user.payload);
      const entry = { user: row, jenis_aktivitas: 'HANYA_DAFTAR', gramasi: 0, nominal: 0, waktu_transaksi: waktu ?? nowIso(), request_id: requestId };
      this.newRecords.push(entry);
      this.#log('HANYA_DAFTAR', 'gold_transactions', entry, () => ({ userId: row.id }));
    }
    // Migration: raises "has transacted" flags, never lowers them.
    const raised = ['status_jual', 'status_beli', 'transaksi_lama'].filter((k) => flags[k] === 1 && row[k] === 0);
    if (raised.length) {
      for (const k of raised) row[k] = 1;
      this.#log('USER_MIGRATE_FLAGS', 'transaction_users', row, () => raised);
    }
    if (extra) {
      row.data_tambahan_enc = extra.sealed;
      this.#log('USER_ADD_COLUMNS', 'transaction_users', row, () => extra.added);
    }
    const changed = raised.length > 0 || extra !== null;
    if (changed) this.#touch(row);
    if (!record) return isNew ? 'inserted' : (changed ? 'updated' : 'skipped');
    // The ledger is append-only: skip entries that were already there before this import.
    const entry = { user: row, ...record, waktu_transaksi: waktu ?? nowIso(), request_id: requestId };
    if (row.id && this.ledger.has(ledgerKey(row.id, entry))) return extra ? 'updated' : 'skipped';
    this.newRecords.push(entry);
    if (!record.gramasi) this.withoutGram++;
    row[transactions.FLAG_OF[jenis_aktivitas]] = 1;
    this.#touch(row);
    this.#log(jenis_aktivitas, 'gold_transactions', entry, () => ({ ...record, user_id: row.id }));
    return 'inserted';
  }

  /** Stored customers need an UPDATE; new ones are inserted in their final state. */
  #touch(row) { if (!this.newCustomers.has(row)) this.changedCustomers.add(row); }
  #log(action, entity, row, payload) { this.audit.push({ action, entity, row, payload }); }

  async write() {
    // An API call may have added the same NIP since load().
    await karyawan.insertEmployees(this.newEmployees, 'ON CONFLICT (nip) DO NOTHING');
    if (this.changedEmployees.size) await karyawan.updateEmployeeRows([...this.changedEmployees.values()]);
    await outlets.insertOutlets(this.newOutlets, 'ON CONFLICT (external_id) DO NOTHING');
    if (this.changedOutlets.size) await outlets.updateOutletRows([...this.changedOutlets.values()]);
    await customerServices.insertCustomerServices(this.newCs, 'ON CONFLICT (external_id) DO NOTHING');
    if (this.changedCs.size) await customerServices.updateCustomerServiceRows([...this.changedCs.values()]);
    await products.insertProducts(this.newProds, 'ON CONFLICT (external_id) DO NOTHING');
    if (this.changedProds.size) await products.updateProductRows([...this.changedProds.values()]);
    if (this.newCustomers.size) await transactions.insertUsers([...this.newCustomers]);
    if (this.changedCustomers.size) {
      const rows = [...this.changedCustomers];
      await run(`UPDATE transaction_users u SET status_jual = d.jual, status_beli = d.beli, transaksi_lama = d.lama,
                        data_tambahan_enc = d.extra, updated_at = ?
                 FROM unnest(?::bigint[], ?::smallint[], ?::smallint[], ?::smallint[], ?::text[]) AS d (id, jual, beli, lama, extra)
                 WHERE u.id = d.id`,
      [nowIso(), ...['id', 'status_jual', 'status_beli', 'transaksi_lama', 'data_tambahan_enc'].map((k) => rows.map((r) => r[k]))]);
    }
    if (this.newRecords.length) {
      for (const r of this.newRecords) r.user_id = r.user.id;
      await transactions.insertRecords(this.newRecords);
    }
    await transactions.appendAudit(
      this.audit.map(({ action, entity, row, payload }) => ({ action, entity, entityId: row.id, payload: payload() })), this.ctx);
  }
}

/** { "source column": "target column" } — an empty target drops the column. Mapped columns win over others. */
function applyMapping(rows, mapping) {
  const targets = new Map(Object.entries(mapping ?? {}).map(([from, to]) => [key(from), String(to).trim()]));
  if (!targets.size) return;
  for (const row of rows) {
    const mapped = [];
    const rest = [];
    for (const [column, value] of Object.entries(row.record)) {
      const to = targets.get(key(column));
      if (to === undefined) rest.push([column, value]);
      else if (to && to !== '-') mapped.push([to, value]);
    }
    row.record = Object.fromEntries([...mapped, ...rest.filter(([c]) => !mapped.some(([m]) => key(m) === key(c)))]);
  }
}

export async function runImport(buffer, { commit = false, actor, requestId = null, mapping = null, target = null }) {
  const { format, rows } = parseUpload(buffer);
  const sourceColumns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) sourceColumns.add(c);
  applyMapping(rows, mapping);
  const columns = new Set();
  for (const { record } of rows) for (const c of Object.keys(record)) columns.add(c);

  const kept = new Set(); // unknown columns that were stored as customer data_tambahan
  const result = {
    committed: commit, format, totalRows: rows.length, sourceColumns: [...sourceColumns].slice(0, 200),
    ignoredColumns: [], extraColumns: [],
    clusters: Object.fromEntries(Object.keys(CATEGORIES).map((c) => [c, { inserted: 0, updated: 0, skipped: 0, failed: 0, categories: {} }])),
    newTypes: { divisi: [], jabatan: [] }, // values not in the data before, added by this import
    withoutGram: 0, // new trades stored without a weight: many of them may mean a misnamed column
    unclassified: 0, errors: [],
  };
  const report = (row, cluster, reason) => {
    if (result.errors.length < MAX_ERRORS) result.errors.push({ source: row.source, line: row.line, cluster, reason });
  };

  const importAll = async () => {
    const ctx = { actor, requestId, ledgerHead: (await get('SELECT COALESCE(MAX(id), 0) AS id FROM gold_transactions')).id };
    const known = await knownTypes();
    for (let start = 0; start < rows.length; start += CHUNK) {
      const part = rows.slice(start, start + CHUNK);
      const items = part.map((row) => classify(row.record, target));
      const chunk = new Chunk(ctx);
      await chunk.load(items);
      for (const [i, row] of part.entries()) {
        const item = items[i];
        if (item.error) { result.unclassified++; report(row, null, item.error); continue; }
        const tally = result.clusters[item.cluster];
        const types = item.cluster === 'karyawan' ? TYPE_COLUMNS.filter((c) => item.body[c]) : [];
        // "KASIR" joins the existing "Kasir" instead of becoming a second jabatan.
        for (const c of types) item.body[c] = known[c].get(typeKey(item.body[c])) ?? item.body[c].replace(/\s+/g, ' ');
        try {
          const outcome = chunk.add(item);
          tally[outcome]++;
          if (item.cluster === 'transactions') for (const name of Object.keys(item.body.data_tambahan)) kept.add(name);
          if (outcome !== 'inserted') continue;
          for (const c of types) {
            if (known[c].has(typeKey(item.body[c]))) continue;
            known[c].set(typeKey(item.body[c]), item.body[c]); // later rows of this import join it
            result.newTypes[c].push(item.body[c]);
          }
          for (const name of CATEGORIES[item.cluster]) {
            const value = String(item.body[name] ?? '').trim().replace(/\s+/g, ' ');
            if (!value) continue;
            const bucket = (tally.categories[name] ??= new Map());
            bucket.set(value, (bucket.get(value) ?? 0) + 1);
          }
        } catch (err) {
          if (!(err instanceof HttpError)) throw err; // unexpected: abort the whole import
          tally.failed++;
          report(row, item.cluster, Array.isArray(err.details) ? err.details.join('; ') : err.message);
        }
      }
      result.withoutGram += chunk.withoutGram;
      await chunk.write();
    }
    if (!commit) throw ROLLBACK;
  };
  try { await transaction(importAll, { ledger: true }); }
  catch (err) { if (err !== ROLLBACK) throw err; }

  result.extraColumns = [...kept];
  result.ignoredColumns = [...columns].filter((c) => !fieldForColumn(c) && !kept.has(extraColumnName(c)));
  for (const tally of Object.values(result.clusters)) {
    for (const [name, bucket] of Object.entries(tally.categories)) {
      tally.categories[name] = [...bucket].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, total]) => ({ key: k, total }));
    }
  }
  return result;
}
