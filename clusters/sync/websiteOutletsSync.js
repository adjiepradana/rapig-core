// Lightweight HTML crawler for https://rajaemasindonesia.co.id/#lokasi (143 official store locations).
// Pure Node.js fetch() + parser (no headless browser / extra dependencies).
// Stores into dedicated table `website_outlets` with optional best-effort link to `outlets.id`.
import { all, get, run, bulkInsert, transaction } from '../dbManager.js';
import { nowIso } from '../handlers/common.js';

const DEFAULT_URL = 'https://rajaemasindonesia.co.id/';
const SOURCE = 'website';
const RESOURCE = 'outlets';
const MIN_SAFE_COUNT = 100; // refuse to delete stale rows if WordPress layout breaks
const DEFAULT_TIMEOUT_MS = 30_000;

const UPSERT_TYPES = {
  nomor: 'int',
  nama_outlet: 'text',
  alamat: 'text',
  hp_whatsapp: 'text',
  wa_url: 'text',
  jam_operasional: 'text',
  catatan: 'text',
  maps_url: 'text',
  outlet_id: 'bigint',
  source_url: 'text',
  synced_at: 'text',
};

const UPSERT_SUFFIX = `ON CONFLICT (nomor) DO UPDATE SET
  nama_outlet = excluded.nama_outlet,
  alamat = excluded.alamat,
  hp_whatsapp = excluded.hp_whatsapp,
  wa_url = excluded.wa_url,
  jam_operasional = excluded.jam_operasional,
  catatan = excluded.catatan,
  maps_url = excluded.maps_url,
  outlet_id = COALESCE(excluded.outlet_id, website_outlets.outlet_id),
  source_url = excluded.source_url,
  synced_at = excluded.synced_at`;

let syncing = false;

export function getWebsiteOutletsConfig() {
  const url = String(process.env.WEBSITE_OUTLETS_URL || DEFAULT_URL).trim();
  const allowLocal = process.env.WEBSITE_OUTLETS_ALLOW_LOCAL === '1';
  return { url, allowLocal };
}

function assertSafeUrl(raw, allowLocal) {
  let u;
  try { u = new URL(raw); } catch { throw Object.assign(new Error('WEBSITE_OUTLETS_URL tidak valid'), { status: 400 }); }
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(allowLocal && isLocal && u.protocol === 'http:')) {
    throw Object.assign(new Error('WEBSITE_OUTLETS_URL wajib memakai https://'), { status: 400 });
  }
  return u.toString();
}

const decodeEntities = (s) => String(s)
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#0*39;|&apos;/gi, "'")
  .replace(/&nbsp;/gi, ' ')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

const stripHtml = (s) => decodeEntities(
  String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ''),
)
  .replace(/[ \t\r]+/g, ' ')
  .replace(/ *\n */g, '\n')
  .replace(/\n+/g, '\n')
  .trim();

const normalizeNameKey = (s) => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

function phoneDigits(raw) {
  if (!raw) return '';
  let d = String(raw).replace(/\D+/g, '');
  if (d.startsWith('62')) d = '0' + d.slice(2);
  return d.length >= 9 ? d : '';
}

function formatWaPhone(waUrl) {
  if (!waUrl) return null;
  const digits = phoneDigits(waUrl.split('/').pop());
  return digits || null;
}

/** Parses all outlet cards inside #reiFilterWrapper .. </section> of rajaemasindonesia.co.id. */
export function parseWebsiteOutletsHtml(html) {
  const startIdx = html.indexOf('id="reiFilterWrapper"');
  const start = startIdx >= 0 ? startIdx : html.search(/id=["']lokasi["']/i);
  if (start < 0) throw new Error('bagian #lokasi tidak ditemukan di HTML website');
  const endIdx = html.indexOf('</section>', start);
  const section = endIdx > start ? html.slice(start, endIdx) : html.slice(start);

  const parts = section.split(/<div class="bde-column-[^"]+bde-column"[^>]*>/i).slice(1);
  const byNomor = new Map();

  for (const part of parts) {
    const h1s = [...part.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => stripHtml(m[1]));
    if (!h1s.length) continue;

    let nomor;
    let namaOutlet;
    const mSingle = /^(\d{1,3})\s*\n\s*(.+)$/s.exec(h1s[0]);
    if (mSingle) {
      nomor = Number(mSingle[1]);
      namaOutlet = mSingle[2].replace(/\s+/g, ' ').trim();
    } else if (/^\d{1,3}$/.test(h1s[0]) && h1s[1]) {
      nomor = Number(h1s[0]);
      namaOutlet = h1s[1].replace(/\s+/g, ' ').trim();
    } else {
      continue;
    }
    if (!Number.isSafeInteger(nomor) || nomor < 1 || !namaOutlet) continue;

    const mapSplit = part.indexOf('<div class="bde-google-map');
    const body = mapSplit > 0 ? part.slice(0, mapSplit) : part;
    const lastH1Close = body.lastIndexOf('</h1>');
    const afterH1 = lastH1Close >= 0 ? body.slice(lastH1Close + 5) : body;

    const waHref = (/href=["'](https?:\/\/wa\.me\/\d+[^"']*)["']/i.exec(afterH1) || [])[1] ?? null;
    const mapsUrl = (/href=["'](https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|www\.google\.com\/maps)[^"']+)["']/i.exec(part) || [])[1] ?? null;

    const rawLines = stripHtml(afterH1).split('\n').map((l) => l.trim()).filter(Boolean);
    const hpIdx = rawLines.findIndex((l) => /hp\s*&?\s*whatsapp|whatsapp\s*:|no\.?\s*wa\s*:|telepon\s*:|\b08\d{2}[-\s]?\d{3,4}[-\s]?\d{3,4}\b/i.test(l));
    const jamIdx = rawLines.findIndex((l) => /jam\s*operasional|buka\s*:|\b\d{1,2}[.:]\d{2}\s*[-–]\s*\d{1,2}[.:]\d{2}\s*(?:wib|wita|wit)\b/i.test(l));
    const catIdx = rawLines.findIndex((l) => /^catatan\s*:/i.test(l));

    let hpWhatsapp = null;
    if (hpIdx >= 0) {
      const cleaned = rawLines[hpIdx].replace(/^.*?(?:hp\s*&?\s*whatsapp|whatsapp|no\.?\s*wa|telepon)\s*:\s*/i, '').trim();
      hpWhatsapp = cleaned || formatWaPhone(waHref);
    } else if (waHref) {
      hpWhatsapp = formatWaPhone(waHref);
    }

    let jamOperasional = null;
    if (jamIdx >= 0) {
      jamOperasional = rawLines[jamIdx]
        .replace(/^.*?(?:jam\s*operasional|buka)\s*:\s*(?:pukul\s*)?/i, '')
        .trim() || null;
    }

    let catatan = null;
    if (catIdx >= 0) {
      catatan = rawLines[catIdx].replace(/^catatan\s*:\s*/i, '').trim() || null;
    }

    const alamatParts = [];
    for (let i = 0; i < rawLines.length; i++) {
      if (i === hpIdx || i === jamIdx || i === catIdx) continue;
      let line = rawLines[i];
      if (/^menuju lokasi$/i.test(line)) continue;
      if (!catatan) {
        const inlineNote = /\b(BUKA SETIAP HARI|BUKA SENIN\s*[-–]\s*MINGGU|TUTUP SETIAP [A-Z]+)\b/i.exec(line);
        if (inlineNote) {
          catatan = inlineNote[1].trim().toUpperCase();
          line = line.replace(inlineNote[0], '').replace(/[,\s-]+$/, '').trim();
          if (!line) continue;
        }
      }
      alamatParts.push(line);
    }

    const alamat = alamatParts.join(' ').replace(/\s+/g, ' ').trim() || null;
    if (!byNomor.has(nomor)) {
      byNomor.set(nomor, {
        nomor,
        nama_outlet: namaOutlet,
        alamat,
        hp_whatsapp: hpWhatsapp,
        wa_url: waHref,
        jam_operasional: jamOperasional,
        catatan,
        maps_url: mapsUrl,
      });
    }
  }

  return [...byNomor.values()].sort((a, b) => a.nomor - b.nomor);
}

/** Matches website outlets to existing master `outlets` rows without ever failing on ambiguity. */
async function attachMasterLinks(rows) {
  const master = await all('SELECT id, name, phone FROM outlets');
  const byPhone = new Map();
  const byName = new Map();
  const bySuffix = new Map();
  const addUnique = (map, k, id) => {
    if (!k) return;
    if (!map.has(k)) map.set(k, id);
    else if (map.get(k) !== id) map.set(k, null); // ambiguous -> leave unlinked
  };
  for (const o of master) {
    addUnique(byPhone, phoneDigits(o.phone), o.id);
    const nk = normalizeNameKey(o.name);
    addUnique(byName, nk, o.id);
    const parts = String(o.name ?? '').split(/\s+-\s+/);
    if (parts.length > 1) addUnique(bySuffix, normalizeNameKey(parts.slice(1).join(' - ')), o.id);
  }
  return rows.map((r) => {
    const pKey = phoneDigits(r.hp_whatsapp) || phoneDigits(r.wa_url);
    const nKey = normalizeNameKey(r.nama_outlet);
    const wParts = r.nama_outlet.split(/\s+-\s+/);
    const sKey = wParts.length > 1 ? normalizeNameKey(wParts.slice(1).join(' - ')) : '';
    const match = (pKey && byPhone.get(pKey)) || byName.get(nKey) || (sKey && (byName.get(sKey) || bySuffix.get(sKey))) || null;
    return { ...r, outlet_id: match };
  });
}

async function fetchWebsiteHtml(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': 'rapig-core/1.0', Accept: 'text/html' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`website menjawab HTTP ${res.status}`);
  return res.text();
}

function summarize(rows, sourceUrl) {
  const missingHp = rows.filter((r) => !r.hp_whatsapp).map((r) => r.nomor);
  const missingHours = rows.filter((r) => !r.jam_operasional).map((r) => r.nomor);
  const missingNote = rows.filter((r) => !r.catatan).map((r) => r.nomor);
  const missingMaps = rows.filter((r) => !r.maps_url).map((r) => r.nomor);
  const matched = rows.filter((r) => r.outlet_id !== null && r.outlet_id !== undefined).length;
  return {
    sourceUrl,
    totalParsed: rows.length,
    matchedCount: matched,
    unmatchedCount: rows.length - matched,
    missingFields: {
      hp_whatsapp: missingHp,
      jam_operasional: missingHours,
      catatan: missingNote,
      maps_url: missingMaps,
    },
  };
}

export async function previewWebsiteOutlets(opts = {}) {
  const cfg = getWebsiteOutletsConfig();
  const url = assertSafeUrl(opts.url || cfg.url, cfg.allowLocal);
  const html = opts.html ?? await fetchWebsiteHtml(url, opts.timeoutMs);
  const parsed = parseWebsiteOutletsHtml(html);
  const linked = await attachMasterLinks(parsed);
  return {
    dryRun: true,
    ...summarize(linked, url),
    items: linked,
  };
}

export async function syncWebsiteOutlets(opts = {}) {
  if (syncing) throw Object.assign(new Error('sinkronisasi outlet website sedang berjalan'), { status: 409 });
  syncing = true;
  const startedAt = nowIso();
  try {
    const cfg = getWebsiteOutletsConfig();
    const url = assertSafeUrl(opts.url || cfg.url, cfg.allowLocal);
    const html = opts.html ?? await fetchWebsiteHtml(url, opts.timeoutMs);
    const parsed = parseWebsiteOutletsHtml(html);
    if (!parsed.length) throw new Error('crawler tidak menemukan satu pun outlet di HTML website');
    const linked = await attachMasterLinks(parsed);
    const now = nowIso();
    const minSafe = opts.minSafeCount ?? MIN_SAFE_COUNT;

    await transaction(async () => {
      await bulkInsert(
        'website_outlets',
        UPSERT_TYPES,
        linked.map((r) => ({ ...r, source_url: url, synced_at: now })),
        UPSERT_SUFFIX,
      );
      if (linked.length >= minSafe) {
        const nomors = linked.map((r) => r.nomor);
        await run('DELETE FROM website_outlets WHERE NOT (nomor = ANY(?::int[]))', [nomors]);
      }
      await run(
        `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, last_count, total_synced, updated_at)
         VALUES (?, ?, ?, ?, 'ok', NULL, ?, ?, ?)
         ON CONFLICT (source, resource) DO UPDATE SET
           last_started_at = excluded.last_started_at,
           last_finished_at = excluded.last_finished_at,
           last_status = 'ok',
           last_error = NULL,
           last_count = excluded.last_count,
           total_synced = excluded.total_synced,
           updated_at = excluded.updated_at`,
        [SOURCE, RESOURCE, startedAt, now, linked.length, linked.length, now],
      );
    });

    return {
      dryRun: false,
      syncedAt: now,
      ...summarize(linked, url),
    };
  } catch (err) {
    await run(
      `INSERT INTO sync_state (source, resource, last_started_at, last_finished_at, last_status, last_error, updated_at)
       VALUES (?, ?, ?, ?, 'error', ?, ?)
       ON CONFLICT (source, resource) DO UPDATE SET
         last_finished_at = excluded.last_finished_at,
         last_status = 'error',
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      [SOURCE, RESOURCE, startedAt, nowIso(), String(err?.message ?? err).slice(0, 500), nowIso()],
    ).catch(() => {});
    throw err;
  } finally {
    syncing = false;
  }
}
