// rapig-core Control Plane — vanilla ES modules, fetch API + EventSource. No framework.
// All untrusted data is inserted with textContent (never innerHTML).

const CLUSTERS = ['karyawan', 'transactions', 'outlets', 'customer_services', 'monitoring_cs', 'products', 'lms'];
const CLUSTER_LABEL = { karyawan: 'Karyawan', transactions: 'Transaksi', outlets: 'Outlet', customer_services: 'Customer Service', monitoring_cs: 'Monitoring CS', products: 'Produk', lms: 'LMS' };
const SERIES_VAR = { karyawan: '--series-1', transactions: '--series-3', outlets: '--series-2', customer_services: '--series-4', monitoring_cs: '--series-5', products: '--series-6', lms: '--series-7' };
const SWATCH = { karyawan: 's1', transactions: 's3', outlets: 's2', customer_services: 's4', monitoring_cs: 's5', products: 's6', lms: 's7' };
const AKTIVITAS_LABEL = { JUAL_EMAS: 'Jual emas', BELI_EMAS: 'Beli emas', HANYA_DAFTAR: 'Hanya daftar' };

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ------------------------------------------------------------------ DOM + formatting helpers */

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const nf = new Intl.NumberFormat('id-ID');
const fmtNum = (n) => (n === null || n === undefined ? '–' : nf.format(n));
const fmtRp = (n) => (n === null || n === undefined ? '–' : 'Rp ' + nf.format(Math.round(n)));
const fmtRpShort = (n) => {
  if (!n) return 'Rp 0';
  if (n >= 1e12) return `Rp ${(n / 1e12).toLocaleString('id-ID', { maximumFractionDigits: 2 })} T`;
  if (n >= 1e9) return `Rp ${(n / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
  if (n >= 1e6) return `Rp ${(n / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  return fmtRp(n);
};
const fmtGram = (g) => `${(g ?? 0).toLocaleString('id-ID', { maximumFractionDigits: 3 })} g`;
// Ionbit does not send a weight for some trades; older exports filled in 0.001 g. Both mean: weight unknown.
const hasGram = (r) => Boolean(r.gramasi) && r.gramasi !== 0.001;
/** Without a weight there is no price per gram; the nominal is shown instead. */
const fmtHargaGram = (r) => {
  const harga = hasGram(r) ? r.harga_per_gram : r.nominal;
  return harga ? fmtRp(harga) : '–';
};
function fmtBytes(b, perSec = false) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = b ?? 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString('id-ID', { maximumFractionDigits: v < 10 && i ? 1 : 0 })} ${u[i]}${perSec ? '/s' : ''}`;
}
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'medium' }) : '–');
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isError ? ' err' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 3000);
}

/* ------------------------------------------------------------------ API */

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'x-requested-with': 'rapig-core-dashboard', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('sesi berakhir, silakan masuk lagi'); }
  if (!res.ok) {
    const details = Array.isArray(json.details) ? `: ${json.details.join('; ')}` : '';
    throw new Error((json.error ?? `HTTP ${res.status}`) + details);
  }
  return json;
}

const formObj = (form) => {
  const out = {};
  for (const [k, v] of new FormData(form)) if (v !== '') out[k] = v;
  return out;
};
const qs = (obj) => new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== '' && v !== undefined && v !== null)).toString();

/* ------------------------------------------------------------------ generic table / pager / bars */

function renderTable(table, columns, rows, emptyText = 'Tidak ada data') {
  table.replaceChildren(
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.num ? 'num' : '' }, c.label)))),
    h('tbody', {}, rows.length
      ? rows.map((r) => h('tr', {}, columns.map((c) => {
        const v = c.fmt ? c.fmt(r) : r[c.key];
        return h('td', { class: [c.num ? 'num' : '', c.wrap ? 'wrap' : ''].join(' ').trim() || null }, v ?? '–');
      })))
      : h('tr', {}, h('td', { colspan: columns.length, class: 'empty' }, emptyText))),
  );
}

function renderPager(el, { total, limit, offset }, onPage) {
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  el.replaceChildren(
    `${fmtNum(total)} baris · halaman ${page}/${pages}`,
    h('button', { class: 'btn small', disabled: page <= 1, onclick: () => onPage(offset - limit) }, '‹ Sebelumnya'),
    h('button', { class: 'btn small', disabled: page >= pages, onclick: () => onPage(offset + limit) }, 'Berikutnya ›'),
  );
}

/** Horizontal bar list: one series => one hue; value labels in text ink; hover/focus shows tooltip. */
function renderBars(el, rows, fmt = fmtNum, labelFn = (r) => r.label) {
  const max = Math.max(1, ...rows.map((r) => r.value ?? 0));
  el.replaceChildren(...(rows.length ? rows.map((r) => {
    const fill = h('div', { class: 'bar-fill' });
    fill.style.width = `${((r.value ?? 0) / max) * 100}%`;
    const row = h('div', { class: 'bar-row', tabindex: '0' },
      h('span', { class: 'label', title: labelFn(r) }, labelFn(r)),
      h('div', { class: 'bar-track' }, fill),
      h('span', { class: 'val' }, fmt(r.value)));
    const show = (e) => showTooltip(e, labelFn(r), [{ label: 'Nilai', value: fmt(r.value) }, ...(r.extra ?? [])]);
    row.addEventListener('pointermove', show);
    row.addEventListener('focus', show);
    row.addEventListener('pointerleave', hideTooltip);
    row.addEventListener('blur', hideTooltip);
    return row;
  }) : [h('div', { class: 'empty' }, 'Tidak ada data')]));
}

/* ------------------------------------------------------------------ tooltip */

function showTooltip(e, head, rows) {
  const t = $('#tooltip');
  t.replaceChildren(h('div', { class: 't-head' }, head), ...rows.map((r) => {
    const key = h('i');
    if (r.color) key.style.background = r.color; else key.style.display = 'none';
    return h('div', { class: 't-row' }, key, h('span', {}, r.label), h('strong', {}, r.value));
  }));
  t.hidden = false;
  let x, y;
  if (e.clientX !== undefined && e.type !== 'focus') { x = e.clientX; y = e.clientY; }
  else { const b = e.target.getBoundingClientRect(); x = b.right; y = b.top; }
  const w = t.offsetWidth, ht = t.offsetHeight;
  t.style.left = `${Math.min(window.innerWidth - w - 8, x + 14)}px`;
  t.style.top = `${Math.max(8, Math.min(window.innerHeight - ht - 8, y - ht / 2))}px`;
}
const hideTooltip = () => { $('#tooltip').hidden = true; };

/* ------------------------------------------------------------------ live line chart (canvas) */

class LiveChart {
  constructor(figure, { title, subtitle, valueOf, fmt }) {
    this.valueOf = valueOf;
    this.fmt = fmt;
    this.points = []; // { ts, values: {cluster: number} }
    this.hoverIdx = null;
    this.canvas = h('canvas', { role: 'img', 'aria-label': title });
    figure.replaceChildren(
      h('figcaption', {}, title), h('div', { class: 'sub' }, subtitle), this.canvas,
      h('div', { class: 'legend' }, CLUSTERS.map((c) => {
        const i = h('i');
        i.style.background = cssVar(SERIES_VAR[c]);
        return h('span', {}, i, CLUSTER_LABEL[c]);
      })),
    );
    this.canvas.addEventListener('pointermove', (e) => this.#hover(e));
    this.canvas.addEventListener('pointerleave', () => { this.hoverIdx = null; hideTooltip(); this.draw(); });
    new ResizeObserver(() => this.draw()).observe(this.canvas);
  }

  push(snapshot) {
    this.points.push({ ts: snapshot.ts, values: Object.fromEntries(CLUSTERS.map((c) => [c, this.valueOf(snapshot.clusters[c] ?? {})])) });
    if (this.points.length > 180) this.points.shift();
  }

  #geom() {
    const w = this.canvas.clientWidth, hgt = this.canvas.clientHeight;
    return { w, h: hgt, left: 52, right: 10, top: 8, bottom: 22 };
  }

  #niceMax(v) {
    if (v <= 0) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  draw() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const g = this.#geom();
    if (!g.w) return;
    c.width = g.w * dpr; c.height = g.h * dpr;
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.w, g.h);
    const pts = this.points;
    const max = this.#niceMax(Math.max(0, ...pts.flatMap((p) => CLUSTERS.map((k) => p.values[k]))));
    this.max = max;
    const pw = g.w - g.left - g.right, ph = g.h - g.top - g.bottom;
    const x = (i) => g.left + (pts.length <= 1 ? pw : (i / (pts.length - 1)) * pw);
    const y = (v) => g.top + ph - (v / max) * ph;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = cssVar('--ink-2');
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const v = (max / 4) * i;
      ctx.strokeStyle = i === 0 ? cssVar('--axis') : cssVar('--grid');
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(g.left, Math.round(y(v)) + 0.5); ctx.lineTo(g.w - g.right, Math.round(y(v)) + 0.5); ctx.stroke();
      ctx.fillText(this.fmt(v), g.left - 6, y(v));
    }
    if (pts.length) {
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(new Date(pts[0].ts).toLocaleTimeString('id-ID'), g.left, g.h - 16);
      ctx.textAlign = 'right';
      ctx.fillText(new Date(pts.at(-1).ts).toLocaleTimeString('id-ID'), g.w - g.right, g.h - 16);
    }
    ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const k of CLUSTERS) {
      ctx.strokeStyle = cssVar(SERIES_VAR[k]);
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.values[k])) : ctx.moveTo(x(i), y(p.values[k]))));
      ctx.stroke();
    }
    if (this.hoverIdx !== null && pts[this.hoverIdx]) {
      const hx = Math.round(x(this.hoverIdx)) + 0.5;
      ctx.strokeStyle = cssVar('--axis'); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hx, g.top); ctx.lineTo(hx, g.top + ph); ctx.stroke();
      for (const k of CLUSTERS) {
        ctx.fillStyle = cssVar(SERIES_VAR[k]);
        ctx.strokeStyle = cssVar('--surface'); ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(hx, y(pts[this.hoverIdx].values[k]), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }
  }

  #hover(e) {
    const pts = this.points;
    if (!pts.length) return;
    const g = this.#geom();
    const rect = this.canvas.getBoundingClientRect();
    const rel = (e.clientX - rect.left - g.left) / (g.w - g.left - g.right);
    this.hoverIdx = Math.max(0, Math.min(pts.length - 1, Math.round(rel * (pts.length - 1))));
    const p = pts[this.hoverIdx];
    showTooltip(e, new Date(p.ts).toLocaleTimeString('id-ID'),
      CLUSTERS.map((k) => ({ label: CLUSTER_LABEL[k], value: this.fmt(p.values[k]), color: cssVar(SERIES_VAR[k]) })));
    this.draw();
  }
}

let charts;
function initCharts() {
  charts = [
    new LiveChart($('#chart-rps'), { title: 'Request per detik', subtitle: 'per kelompok data, 3 menit terakhir', valueOf: (s) => s.rps ?? 0, fmt: (v) => fmtNum(Math.round(v * 10) / 10) }),
    new LiveChart($('#chart-latency'), { title: 'Latensi p95 (ms)', subtitle: 'end-to-end di gateway, per detik', valueOf: (s) => s.latencyP95Ms ?? 0, fmt: (v) => `${fmtNum(Math.round(v))}` }),
    new LiveChart($('#chart-bandwidth'), { title: 'Bandwidth keluar (egress)', subtitle: 'setelah token bucket, per detik', valueOf: (s) => s.bytesOutPerSec ?? 0, fmt: (v) => fmtBytes(v, true) }),
  ];
}

/* ------------------------------------------------------------------ overview */

let latestTelemetry = null;
let currentPolicies = null;

function renderClusterKpis(t) {
  const wrap = $('#kpi-clusters');
  wrap.replaceChildren(...CLUSTERS.map((c) => {
    const s = t?.clusters?.[c] ?? {};
    const p = currentPolicies?.clusters?.[c];
    return h('div', { class: 'card kpi' },
      h('div', { class: 'kpi-head' }, h('span', { class: `swatch ${SWATCH[c]}` }), `${CLUSTER_LABEL[c]}`,
        p && !p.enabled ? h('span', { class: 'pill status-down' }, 'nonaktif') : null),
      h('div', { class: 'kpi-values' },
        h('div', {}, h('strong', {}, fmtNum(s.rps ?? 0)), h('span', {}, 'req/s')),
        h('div', {}, h('strong', {}, `${fmtNum(Math.round(s.latencyP95Ms ?? 0))} ms`), h('span', {}, 'latensi p95')),
        h('div', {}, h('strong', {}, fmtBytes(s.bytesOutPerSec ?? 0, true)), h('span', {}, 'egress'))),
      h('div', { class: 'kpi-foot' },
        h('span', {}, `total ${fmtNum(s.totals?.requests ?? 0)} req`),
        h('span', {}, `error ${fmtNum(s.totals?.errors ?? 0)}`),
        p ? h('span', {}, `timeout ${fmtNum(p.timeoutMs)} ms`) : null,
        p ? h('span', {}, `limit ${p.bandwidthBytesPerSec ? fmtBytes(p.bandwidthBytesPerSec, true) : '∞'}`) : null));
  }));
}

function renderTxKpis(a) {
  const tx = a?.clusters?.transactions;
  if (!tx) return;
  const by = Object.fromEntries(tx.byAktivitas.map((r) => [r.key, r]));
  const stat = (label, value, sub) => h('div', { class: 'card stat' }, h('span', {}, label), h('strong', {}, value), h('span', {}, sub));
  $('#kpi-tx').replaceChildren(
    stat('Nasabah terdaftar', fmtNum(tx.totalUsers), `${fmtNum(tx.usersByStatus?.hanya_daftar ?? 0)} hanya daftar`),
    stat('Beli emas', fmtRpShort(by.BELI_EMAS?.nominal ?? 0), `${fmtNum(by.BELI_EMAS?.count ?? 0)} transaksi · ${fmtGram(by.BELI_EMAS?.gramasi)}`),
    stat('Jual emas', fmtRpShort(by.JUAL_EMAS?.nominal ?? 0), `${fmtNum(by.JUAL_EMAS?.count ?? 0)} transaksi · ${fmtGram(by.JUAL_EMAS?.gramasi)}`),
    stat('24 jam terakhir', fmtNum(tx.last24h.reduce((s, r) => s + r.count, 0)) + ' aktivitas',
      fmtRpShort(tx.last24h.reduce((s, r) => s + (r.nominal ?? 0), 0))),
  );
  renderTable($('#recent-tx'), [
    { label: 'Waktu', fmt: (r) => fmtTime(r.waktu_transaksi) },
    { label: 'Nasabah', key: 'nama_user' },
    { label: 'Kota/Kab.', key: 'kota_kabupaten' },
    { label: 'Aktivitas', fmt: (r) => AKTIVITAS_LABEL[r.jenis_aktivitas] },
    { label: 'Gramasi', num: true, fmt: (r) => (hasGram(r) ? fmtGram(r.gramasi) : '–') },
    { label: 'Nominal', num: true, fmt: (r) => fmtRp(r.nominal) },
  ], tx.recent);
}

/* ------------------------------------------------------------------ analytics (wilayah) */

let latestAnalytics = null;
function renderAnalytics(a) {
  latestAnalytics = a;
  renderTxKpis(a);
  // datalists for filters
  $('#dl-cabang').replaceChildren(...a.clusters.karyawan.byCabang.map((r) => h('option', { value: r.key })));
  $('#dl-provinsi').replaceChildren(...a.wilayah.map((r) => h('option', { value: r.provinsi })));
  $('#dl-jabatan').replaceChildren(...a.clusters.karyawan.byJabatan.map((r) => h('option', { value: r.key })));
  $('#dl-divisi').replaceChildren(...a.clusters.karyawan.byDivisi.map((r) => h('option', { value: r.key })));
  if ($('[data-panel="wilayah"]').hidden) return;
  renderTable($('#wilayah-table'), [
    { label: 'Provinsi', key: 'provinsi' },
    { label: 'Karyawan', num: true, fmt: (r) => fmtNum(r.karyawan) },
    { label: 'Nasabah', num: true, fmt: (r) => fmtNum(r.nasabah) },
    { label: 'Beli', num: true, fmt: (r) => fmtNum(r.beli) },
    { label: 'Jual', num: true, fmt: (r) => fmtNum(r.jual) },
    { label: 'Hanya daftar', num: true, fmt: (r) => fmtNum(r.daftar) },
    { label: 'Nominal', num: true, fmt: (r) => fmtRp(r.nominal) },
  ], a.wilayah);
  const { karyawan: kr, transactions: tx } = a.clusters;
  const employeeBars = (rows) => rows.map((r) => ({ label: r.key, value: r.total, extra: [{ label: 'Aktif', value: fmtNum(r.aktif) }] }));
  renderBars($('#bar-nominal'), a.wilayah.map((r) => ({ label: r.provinsi, value: r.nominal, extra: [{ label: 'Nasabah', value: fmtNum(r.nasabah) }] })), fmtRpShort);
  renderBars($('#bar-jabatan'), employeeBars(kr.byJabatan));
  renderBars($('#bar-divisi'), employeeBars(kr.byDivisi));
  renderBars($('#bar-cabang'), employeeBars(kr.byCabang));
  renderBars($('#bar-kota'), employeeBars(kr.byKota));
  renderBars($('#bar-aktivitas'), tx.byAktivitas.map((r) => ({
    label: AKTIVITAS_LABEL[r.key], value: r.count, extra: [{ label: 'Nominal', value: fmtRp(r.nominal) }, { label: 'Gramasi', value: fmtGram(r.gramasi) }],
  })));
}

/* ------------------------------------------------------------------ SSE */

let es;
const liveRows = [];
function connectEvents() {
  es?.close();
  es = new EventSource('/api/events');
  const state = $('#sse-state');
  es.onopen = () => { state.textContent = 'terhubung'; state.className = 'pill status-up'; };
  es.onerror = () => { state.textContent = 'terputus — mencoba lagi'; state.className = 'pill status-down'; };
  es.addEventListener('bootstrap', (e) => {
    const d = JSON.parse(e.data);
    charts.forEach((c) => { c.points = []; d.telemetry.forEach((t) => c.push(t)); c.draw(); });
    latestTelemetry = d.telemetry.at(-1) ?? null;
    renderClusterKpis(latestTelemetry);
    liveRows.length = 0;
    pushLive(d.requests);
    renderServices(d.services);
  });
  es.addEventListener('telemetry', (e) => {
    const t = JSON.parse(e.data);
    latestTelemetry = t;
    charts.forEach((c) => { c.push(t); c.draw(); });
    renderClusterKpis(t);
  });
  es.addEventListener('requests', (e) => pushLive(JSON.parse(e.data)));
  es.addEventListener('analytics', (e) => renderAnalytics(JSON.parse(e.data)));
  es.addEventListener('services', (e) => renderServices(JSON.parse(e.data)));
  es.addEventListener('policy', (e) => {
    const d = JSON.parse(e.data);
    $('#policy-version').textContent = `v${d.version}`;
    if (d.source !== 'dashboard') toast(`Kebijakan v${d.version} aktif di gateway (${d.source})`);
    loadPolicies(false);
  });
}

function renderServices(s) {
  const names = { clusters: 'Data engine :9001', gateway: 'Gateway :8080', dashboard: 'Dashboard :3000' };
  $('#services').replaceChildren(...Object.keys(names).map((k) => h('div', {},
    h('span', {}, names[k]),
    h('span', { class: `pill ${s?.[k]?.status === 'down' ? 'status-down' : 'status-up'}` }, s?.[k]?.status === 'down' ? 'down' : 'up'))));
}

function pushLive(rows) {
  liveRows.push(...rows);
  if (liveRows.length > 300) liveRows.splice(0, liveRows.length - 300);
  if (!$('[data-panel="logs"]').hidden) renderLive();
}

function renderLive() {
  const errorsOnly = $('#live-errors-only').checked;
  const rows = liveRows.filter((r) => !errorsOnly || r.status >= 400).slice(-150).reverse();
  renderTable($('#live-log'), [
    { label: 'Waktu', fmt: (r) => new Date(r.ts).toLocaleTimeString('id-ID') },
    { label: 'Status', fmt: (r) => h('span', { class: r.status >= 400 ? 'code-err' : 'code-ok' }, r.status) },
    { label: 'Metode', key: 'method' },
    { label: 'Path', key: 'path' },
    { label: 'Data', key: 'cluster' },
    { label: 'Aktor', key: 'actor' },
    { label: 'IP', key: 'ip' },
    { label: 'Latensi', num: true, fmt: (r) => `${r.latencyMs} ms` },
    { label: 'In', num: true, fmt: (r) => fmtBytes(r.bytesIn) },
    { label: 'Out', num: true, fmt: (r) => fmtBytes(r.bytesOut) },
    { label: 'Ditolak oleh', key: 'rejectedBy' },
  ], rows, 'Belum ada request');
}

/* ------------------------------------------------------------------ policies */

function policyField(cluster, label, path, type = 'number', extra = {}) {
  return h('label', { class: extra.full ? 'full' : null }, label, h('input', { name: `clusters.${cluster}.${path}`, type, ...extra.attrs }));
}

function buildPolicyCards() {
  $('#policy-clusters').replaceChildren(...CLUSTERS.map((c) => h('div', { class: 'card policy-card' },
    h('h3', {}, h('span', { class: `swatch ${SWATCH[c]}` }), CLUSTER_LABEL[c]),
    h('div', { class: 'form-grid' },
      h('label', { class: 'check full' }, h('input', { type: 'checkbox', name: `clusters.${c}.enabled` }), 'Akses API aktif'),
      policyField(c, 'Timeout upstream (ms)', 'timeoutMs', 'number', { attrs: { min: 100, max: 120000 } }),
      policyField(c, 'Maks. unggah (bytes)', 'maxUploadBytes', 'number', { attrs: { min: 0 } }),
      policyField(c, 'Egress (bytes/s, 0 = ∞)', 'bandwidthBytesPerSec', 'number', { attrs: { min: 0 } }),
      policyField(c, 'Ingress (bytes/s, 0 = ∞)', 'ingressBytesPerSec', 'number', { attrs: { min: 0 } }),
      h('label', { class: 'check full' }, h('input', { type: 'checkbox', name: `clusters.${c}.operatingHours.enabled` }), 'Batasi jam operasional'),
      policyField(c, 'Jam buka (HH:MM)', 'operatingHours.start', 'text', { attrs: { pattern: '([01]\\d|2[0-4]):[0-5]\\d', placeholder: '08:00' } }),
      policyField(c, 'Jam tutup (HH:MM)', 'operatingHours.end', 'text', { attrs: { pattern: '([01]\\d|2[0-4]):[0-5]\\d', placeholder: '21:00' } }),
      policyField(c, 'Rate limit — jendela (ms)', 'rateLimit.windowMs', 'number', { attrs: { min: 1000 } }),
      policyField(c, 'Rate limit — maks. request', 'rateLimit.max', 'number', { attrs: { min: 1 } }),
      h('label', { class: 'full' }, 'IP whitelist (satu per baris, CIDR; kosong = semua)', h('textarea', { name: `clusters.${c}.ipWhitelist` })),
      h('label', { class: 'full' }, 'IP whitelist khusus pengguna JWT (API key tidak terpengaruh; kosong = semua)', h('textarea', { name: `clusters.${c}.ipWhitelistJwt` })),
      h('fieldset', { class: 'check-group full' }, h('legend', {}, 'Metode autentikasi'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', name: `clusters.${c}.auth`, value: 'apikey' }), 'API key + HMAC'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', name: `clusters.${c}.auth`, value: 'jwt' }), 'JWT')),
      h('label', { class: 'check full' }, h('input', { type: 'checkbox', name: `clusters.${c}.requireNonce` }), 'Wajib nonce anti-replay (juga untuk JWT)'),
    ))));
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
function setPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => (o[k] ??= {}), obj)[last] = value;
}

function fillPolicyForm(p) {
  const form = $('#policy-form');
  for (const el of form.elements) {
    if (!el.name) continue;
    const v = getPath(p, el.name);
    if (el.type === 'checkbox' && el.value !== 'on') el.checked = Array.isArray(v) && v.includes(el.value);
    else if (el.type === 'checkbox') el.checked = Boolean(v);
    else if (el.tagName === 'TEXTAREA') el.value = (v ?? []).join('\n');
    else el.value = v ?? '';
  }
  $('#policy-version').textContent = `v${p.version}`;
  $('#policy-status').textContent = `Versi aktif v${p.version}${p.updatedAt ? ' · diperbarui ' + fmtTime(p.updatedAt) : ''}`;
}

function readPolicyForm() {
  const p = structuredClone(currentPolicies);
  const form = $('#policy-form');
  const authSeen = new Set();
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox' && el.value !== 'on') {
      if (!authSeen.has(el.name)) { setPath(p, el.name, []); authSeen.add(el.name); }
      if (el.checked) getPath(p, el.name).push(el.value);
    } else if (el.type === 'checkbox') setPath(p, el.name, el.checked);
    else if (el.tagName === 'TEXTAREA') setPath(p, el.name, el.value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean));
    else if (el.type === 'number') setPath(p, el.name, Number(el.value));
    else setPath(p, el.name, el.value);
  }
  return p;
}

async function loadPolicies(fill = true) {
  currentPolicies = await api('GET', '/api/policies');
  if (fill || $('[data-panel="policies"]').hidden) fillPolicyForm(currentPolicies);
  renderClusterKpis(latestTelemetry);
}

/* ------------------------------------------------------------------ karyawan */

const krState = { mode: 'employees', filters: { status_aktif: '1' }, offset: 0, limit: 25 };
const krrState = { filters: {}, offset: 0, limit: 25 };
async function loadKaryawanResign() {
  const filters = krrState.filters;
  const [list, stats] = await Promise.all([
    api('GET', `/api/data/karyawan/resign?${qs({ ...filters, limit: krrState.limit, offset: krrState.offset })}`),
    api('GET', `/api/data/karyawan/resign/stats?${qs({ ...filters, group_by: $('#krr-group').value })}`),
  ]);
  $('#krr-total-badge').textContent = `${fmtNum(list.total)} baris`;
  const linkBadge = (r) => {
    if (r.karyawan_status_aktif === 1) return h('span', { class: 'pill status-down' }, 'Masih aktif di Staff');
    if (r.karyawan_status_aktif === 0) return h('span', { class: 'pill status-warn' }, 'Nonaktif');
    return h('span', { class: 'pill' }, 'Arsip lama');
  };
  renderTable($('#krr-table'), [
    { label: 'NIP', key: 'nip' },
    { label: 'Nama', key: 'nama_lengkap' },
    { label: 'Tgl Resign', key: 'tanggal_resign' },
    { label: 'Jabatan', key: 'jabatan' },
    { label: 'Tgl Masuk', key: 'tanggal_masuk' },
    { label: 'Masa Kerja', key: 'masa_kerja' },
    { label: 'Cabang', key: 'cabang_toko' },
    { label: 'Provinsi', key: 'provinsi' },
    { label: 'Status Link', fmt: linkBadge },
  ], list.data);
  renderPager($('#krr-pager'), list, (o) => { krrState.offset = o; loadKaryawanResign().catch(fail); });
  renderBars($('#krr-stats'), stats.data.map((r) => ({ label: r.key, value: r.total })));
}
async function loadKaryawan() {
  const { include_sensitive, ...filters } = krState.filters;
  const syncSt = await api('GET', '/api/staff-cs/status');
  const pill = $('#kr-sync-pill');
  const statusEl = $('#kr-sync-status');
  const alertEl = $('#kr-sync-alert');
  if (!syncSt.configured) {
    pill.className = 'pill status-warn';
    pill.textContent = 'Belum diset';
    statusEl.textContent = `STAFF_API_KEY belum diisi di .env server (${syncSt.baseUrl})`;
  } else if (syncSt.running || syncSt.runningResign) {
    pill.className = 'pill status-warn';
    pill.textContent = 'Menyinkronkan…';
    statusEl.textContent = `Mengambil data terbaru dari ${syncSt.baseUrl}`;
  } else if (syncSt.lastStatus === 'error') {
    pill.className = 'pill status-down';
    pill.textContent = 'Perlu dicek';
    statusEl.textContent = `Terakhir sync: ${fmtTime(syncSt.lastFinishedAt)} · Sumber: ${syncSt.baseUrl}`;
  } else if (syncSt.lastStatus === 'ok') {
    pill.className = 'pill status-up';
    pill.textContent = 'Normal';
    statusEl.textContent = `Terakhir sync: ${fmtTime(syncSt.lastFinishedAt)} · Sumber: ${syncSt.baseUrl}`;
  } else {
    pill.className = 'pill';
    pill.textContent = 'Belum pernah sync';
    statusEl.textContent = `Sumber: ${syncSt.baseUrl}`;
  }
  const activeErr = syncSt.lastError || syncSt.resign?.lastError;
  if (activeErr) {
    const isShifted = /kolom bergeser/i.test(activeErr);
    $('#kr-sync-alert-title').textContent = isShifted
      ? 'Sinkronisasi ditahan otomatis — data sumber bergeser kolom'
      : 'Sinkronisasi terakhir gagal';
    $('#kr-sync-alert-body').textContent = isShifted
      ? `${activeErr} Data karyawan & CS lokal tetap aman tidak ditimpa.`
      : activeErr;
    alertEl.hidden = false;
  } else {
    alertEl.hidden = true;
  }
  const rInfo = syncSt.resign ?? { total: 0, linkedAktif: 0, linkedNonaktif: 0 };
  const resignNote = $('#kr-resign-note');
  if (resignNote) {
    if (rInfo.linkedAktif > 0) {
      resignNote.hidden = false;
      resignNote.textContent = `Catatan HR: ${fmtNum(rInfo.linkedAktif)} NIP di data resign masih tercatat aktif di tabel karyawan lokal (bisa dilihat di kartu Resign dengan label "Masih aktif di Staff").`;
    } else if (rInfo.lastFinishedAt) {
      resignNote.hidden = false;
      resignNote.textContent = `Data resign terakhir disinkronkan: ${fmtTime(rInfo.lastFinishedAt)} (${fmtNum(rInfo.total)} arsip, ${fmtNum(rInfo.linkedNonaktif)} cocok dengan karyawan nonaktif).`;
    } else {
      resignNote.hidden = true;
    }
  }
  const krCnt = syncSt.karyawan ?? { aktif: 0, nonaktif: 0, total: 0 };
  const activeFilter = krState.filters.status_aktif ?? '';
  const pickKrStatus = (val) => () => {
    krState.mode = 'employees';
    const form = $('#kr-filters');
    form.elements.status_aktif.value = val;
    krState.filters = formObj(form);
    krState.offset = 0;
    loadKaryawan().catch(fail);
  };
  const pickResignView = () => {
    krState.mode = 'resign';
    krrState.offset = 0;
    loadKaryawan().catch(fail);
  };
  const krCard = (isActive, num, label, onclick) => h('button', {
    type: 'button',
    class: `card stat stat-btn${isActive ? ' active' : ''}`,
    onclick,
  }, h('strong', {}, fmtNum(num)), h('span', {}, label));
  $('#kr-kpis').replaceChildren(
    krCard(krState.mode === 'employees' && activeFilter === '1', krCnt.aktif, 'Karyawan aktif (API Staff)', pickKrStatus('1')),
    krCard(krState.mode === 'resign', rInfo.total, 'Karyawan resign (API Staff)', pickResignView),
    krCard(false, krCnt.aktif + rInfo.total, krCnt.nonaktif > 0 ? `Total (+${fmtNum(krCnt.nonaktif)} nonaktif)` : 'Total (Aktif + Resign)', pickKrStatus('')),
  );
  $('#kr-sync-api').disabled = !syncSt.configured || syncSt.running;
  $('#kr-sync-resign').disabled = !syncSt.configured || syncSt.runningResign;
  const isResign = krState.mode === 'resign';
  $('#kr-view-employees').hidden = isResign;
  $('#kr-view-resign').hidden = !isResign;
  if (isResign) {
    await loadKaryawanResign();
    return;
  }
  const [list, stats] = await Promise.all([
    api('GET', `/api/data/karyawan/employees?${qs({ ...filters, include_sensitive, limit: krState.limit, offset: krState.offset })}`),
    api('GET', `/api/data/karyawan/stats?${qs({ ...filters, group_by: $('#kr-group').value })}`),
  ]);
  const showLegacy = include_sensitive === '1';
  renderTable($('#kr-table'), [
    { label: 'NIP', key: 'nip' },
    { label: 'Nama', key: 'nama_lengkap' },
    { label: 'Divisi', key: 'divisi' },
    { label: 'Jabatan', key: 'jabatan' },
    { label: 'Grade', fmt: (r) => r.grade ?? r.kategori_jabatan ?? '–' },
    { label: 'Cabang', key: 'cabang_toko' },
    { label: 'Perusahaan', key: 'perusahaan' },
    { label: 'Provinsi', key: 'provinsi' },
    { label: 'Status Kerja', fmt: (r) => r.profil_json?.status_kerja ?? '–' },
    { label: 'Tgl Masuk', fmt: (r) => r.profil_json?.tanggal_masuk ?? '–' },
    { label: 'Masa Kerja', fmt: (r) => r.profil_json?.masa_kerja ?? '–' },
    { label: 'Akhir Probation', fmt: (r) => r.profil_json?.tanggal_berakhir_probation || '–' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status_aktif ? 'status-up' : 'status-warn'}` }, r.status_aktif ? 'aktif' : 'nonaktif') },
    ...(showLegacy ? [
      { label: 'Kota', key: 'kota' },
      { label: 'Kecamatan', key: 'kecamatan' },
      { label: 'Data sensitif (didekripsi)', wrap: true, fmt: (r) => (r.data_sensitif ? Object.entries(r.data_sensitif).map(([k, v]) => `${k}: ${v}`).join(' · ') : r.data_sensitif_error ?? '–') },
    ] : []),
    { label: '', fmt: (r) => (r.status_aktif ? h('button', { class: 'btn small danger', onclick: () => deactivateKaryawan(r) }, 'Nonaktifkan') : '') },
  ], list.data);
  renderPager($('#kr-pager'), list, (o) => { krState.offset = o; loadKaryawan().catch(fail); });
  renderBars($('#kr-stats'), stats.data.map((r) => ({
    label: r.key, value: r.total, extra: [{ label: 'Aktif', value: fmtNum(r.aktif) }],
  })));
}
async function deactivateKaryawan(r) {
  if (!confirm(`Nonaktifkan ${r.nama_lengkap} (${r.nip})?`)) return;
  try { await api('DELETE', `/api/data/karyawan/employees/${r.id}`); toast('Karyawan dinonaktifkan'); await loadKaryawan(); }
  catch (err) { fail(err); }
}

/* ------------------------------------------------------------------ transactions */

const txState = { filters: {}, offset: 0, limit: 25 };
const tuState = { filters: {}, offset: 0, limit: 15 };
const itxState = { filters: {}, offset: 0, limit: 25, pollTimer: null };
const ITX_CHANNEL_LABEL = {
  online: 'Online (App + Marketplace)',
  marketplace: 'Marketplace (TikTok + Shopee)',
  app: 'App REI',
  tiktok_shop: 'TikTok Shop',
  shopee: 'Shopee',
  event: 'Event',
  admin_sistem: 'Admin Sistem',
  offline: 'Toko fisik',
};

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '–';
  if (ms < 1000) return '< 1 dtk';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} dtk`;
  const jam = Math.floor(totalSec / 3600);
  const mnt = Math.floor((totalSec % 3600) / 60);
  const dtk = totalSec % 60;
  if (jam > 0) return `${jam} jam ${mnt} mnt`;
  return dtk > 0 ? `${mnt} mnt ${dtk} dtk` : `${mnt} mnt`;
}

function stopItxPolling() {
  if (itxState.pollTimer) {
    clearInterval(itxState.pollTimer);
    itxState.pollTimer = null;
  }
}

const MONTH_SHORT_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTH_LONG_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function fmtMonthLabel(ym, long = false) {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym ?? '';
  const [y, m] = ym.split('-').map(Number);
  const name = (long ? MONTH_LONG_ID : MONTH_SHORT_ID)[m - 1] ?? ym;
  return long ? `${name} ${y}` : name;
}

function rangeToYm(rangeKey) {
  if (!rangeKey) return null;
  const m = /^(\d{4}-\d{2})-01\.\.\1-\d{2}$/.exec(String(rangeKey));
  return m ? m[1] : null;
}

function renderItxProgress(prog, isRunning, ab = null) {
  const wrap = $('#itx-progress-wrap');
  const bar = $('#itx-progress-bar');
  const label = $('#itx-progress-label');
  const eta = $('#itx-progress-eta');
  const meta = $('#itx-progress-meta');
  if (!wrap || !bar) return;

  if (!prog && !isRunning) {
    wrap.hidden = true;
    wrap.classList.remove('is-done', 'is-error');
    return;
  }
  wrap.hidden = false;
  wrap.classList.remove('is-done', 'is-error');
  const activeYm = ab?.currentYm || rangeToYm(prog?.rangeKey);
  const monthPrefix = activeYm ? `${fmtMonthLabel(activeYm, true)}` : (prog?.rangeKey && prog.rangeKey !== 'all_time' ? prog.rangeKey : 'Semua waktu');

  if (isRunning || prog?.state === 'running') {
    const done = prog?.pagesDone ?? 0;
    const target = prog?.pagesTarget ?? 0;
    if (done > 0 && target > 0) {
      const monthPct = prog.lastPage ? Math.min(100, Math.round((prog.currentPage / prog.lastPage) * 100)) : (prog.percent ?? 0);
      bar.value = activeYm && prog.lastPage ? monthPct : (prog.percent ?? Math.min(100, Math.round((done / target) * 100)));
      const hasBreakdown = typeof prog.rowsNew === 'number' && typeof prog.rowsExisting === 'number';
      const rowTxt = hasBreakdown
        ? `+${fmtNum(prog.rowsNew)} data baru${prog.rowsExisting > 0 ? ` (${fmtNum(prog.rowsExisting)} sudah ada)` : ''}`
        : `${fmtNum(prog.rowsFetched ?? 0)} baris`;
      const totalInfo = prog.remoteTotal ? ` · ${fmtNum(Math.min((prog.currentPage ?? 0) * 100, prog.remoteTotal))} / ${fmtNum(prog.remoteTotal)} (${bar.value}%)` : ` · ${bar.value}%`;
      label.textContent = `Sedang mengisi ${monthPrefix}${totalInfo}`;
      const etaTxt = prog.totalEtaMs && activeYm ? `Sisa bulan ini ~${fmtDuration(prog.totalEtaMs)}` : (prog.etaMs !== null ? `Sisa batch ~${fmtDuration(prog.etaMs)}` : 'menghitung…');
      eta.textContent = `${etaTxt}`;
      const autoNote = ab?.active && ab.mode === 'smart' ? ' · Bulan yang sudah penuh otomatis dilewati' : '';
      const overlapNote = hasBreakdown && prog.rowsNew === 0 && prog.rowsExisting > 0
        ? ' · Melewati data yang sudah tersimpan (aman, tidak duplikat)'
        : '';
      meta.textContent = `${rowTxt} · Berjalan ${fmtDuration(prog.elapsedMs)}${autoNote}${overlapNote}`;
    } else {
      bar.removeAttribute('value'); // indeterminate until page 1 finishes
      label.textContent = `Menghubungi Ionbit untuk ${monthPrefix}…`;
      eta.textContent = `Berjalan ${fmtDuration(prog?.elapsedMs ?? 0)}`;
      meta.textContent = 'Mengambil halaman pertama, estimasi waktu muncul sebentar lagi.';
    }
    return;
  }

  if (prog?.state === 'done') {
    wrap.classList.add('is-done');
    bar.value = 100;
    const rowSummary = typeof prog.rowsNew === 'number'
      ? `+${fmtNum(prog.rowsNew)} data baru${prog.rowsExisting ? ` (${fmtNum(prog.rowsExisting)} sudah ada)` : ''}`
      : `${fmtNum(prog.rowsFetched)} baris`;
    label.textContent = prog.hasMore
      ? `${monthPrefix} sebagian selesai · ${rowSummary}`
      : `${monthPrefix} selesai ditarik · ${rowSummary}`;
    eta.textContent = `Durasi: ${fmtDuration(prog.elapsedMs)}`;
    meta.textContent = prog.hasMore
      ? 'Klik "Lanjutkan otomatis" untuk melanjutkan sampai tuntas.'
      : 'Semua data pada bulan/rentang tersebut sudah tersimpan di DB.';
    return;
  }

  if (prog?.state === 'stopped') {
    wrap.classList.add('is-done');
    bar.value = prog.percent ?? 0;
    label.textContent = `Dihentikan aman · ${monthPrefix} (${fmtNum(prog.rowsNew ?? prog.rowsFetched ?? 0)} data baru)`;
    eta.textContent = `Durasi: ${fmtDuration(prog.elapsedMs)}`;
    meta.textContent = 'Progres tersimpan. Klik "Lanjutkan otomatis" atau klik bulan mana saja untuk melanjutkan.';
    return;
  }

  if (prog?.state === 'error') {
    wrap.classList.add('is-error');
    bar.value = prog.percent ?? 0;
    label.textContent = `Gagal menarik ${monthPrefix}`;
    eta.textContent = `Berhenti setelah ${fmtDuration(prog.elapsedMs)}`;
    meta.textContent = prog.error ?? 'Terjadi kesalahan saat menarik data dari Ionbit.';
  }
}

function syncAutoBackfillBtn(ab, configured, isStopping = false) {
  const autoBtn = $('#itx-auto-btn');
  if (!autoBtn) return;
  if (ab?.active) {
    autoBtn.className = 'btn danger';
    autoBtn.textContent = isStopping ? 'Menghentikan…' : 'Hentikan';
    autoBtn.disabled = Boolean(isStopping);
  } else {
    autoBtn.className = 'btn primary';
    autoBtn.textContent = 'Lanjutkan otomatis';
    autoBtn.disabled = configured === false || Boolean(isStopping);
  }
}

let itxWasRunning = false;
let itxLastRefreshPage = 0;
let itxCurrentRunning = false;
let itxActiveYm = null;
function startItxPolling() {
  if (itxState.pollTimer) return;
  itxState.pollTimer = setInterval(async () => {
    const panel = document.querySelector('[data-panel="transactions"]');
    if (!panel || panel.hidden || document.hidden) {
      if (!panel || panel.hidden) stopItxPolling();
      return;
    }
    try {
      const st = await api('GET', '/api/ionbit-tx/progress');
      const ab = st.autoBackfill;
      itxCurrentRunning = Boolean(st.running || ab?.active);
      itxActiveYm = ab?.active ? ab.currentYm : (st.running ? rangeToYm(st.progress?.rangeKey) : null);
      syncAutoBackfillBtn(ab, true, st.running && st.cancelRequested);
      if (ab?.active && !st.running && ab.restingMs > 0) {
        const wrap = $('#itx-progress-wrap');
        const bar = $('#itx-progress-bar');
        wrap.hidden = false;
        wrap.classList.remove('is-done', 'is-error');
        bar.value = 100;
        const targetLabel = ab.currentYm ? fmtMonthLabel(ab.currentYm, true) : (ab.rangeKey ?? 'berikutnya');
        $('#itx-progress-label').textContent = `Istirahat sebentar sebelum lanjut ke ${targetLabel}`;
        $('#itx-progress-eta').textContent = `${fmtDuration(ab.restingMs)} lagi`;
        const newTxt = `+${fmtNum(ab.totalNewSession ?? ab.totalRowsSession ?? 0)} data baru`;
        $('#itx-progress-meta').textContent = `Sesi ini: ${newTxt} · ${fmtNum(ab.monthsDone ?? 0)} bulan selesai${ab.lastError ? ` · Gangguan terakhir: ${ab.lastError}` : ''}`;
      } else {
        renderItxProgress(st.progress, st.running, ab);
      }
      const stopBtn = $('#itx-stop-btn');
      if (stopBtn) {
        stopBtn.hidden = !st.running || Boolean(ab?.active);
        stopBtn.disabled = Boolean(st.cancelRequested);
        stopBtn.textContent = st.cancelRequested ? 'Menghentikan…' : 'Hentikan batch';
      }
      const syncBtn = $('#itx-sync-btn');
      if (syncBtn) syncBtn.disabled = st.running || Boolean(ab?.active);
      // Refresh KPIs & month grid every 10 pages mid-batch and once when a batch finishes.
      const done = st.progress?.pagesDone ?? 0;
      if (st.running && done >= itxLastRefreshPage + 10) {
        itxLastRefreshPage = done;
        loadIonbitTx().catch(fail);
      }
      if (itxWasRunning && !st.running) {
        itxLastRefreshPage = 0;
        loadIonbitTx().catch(fail);
      }
      itxWasRunning = Boolean(st.running);
      if (!st.running && !ab?.active) {
        stopItxPolling();
        loadIonbitTx().catch(fail);
      }
    } catch { /* keep polling quietly during transient hiccup */ }
  }, 2000);
}

async function loadIonbitTx() {
  const [st, list, fStats] = await Promise.all([
    api('GET', '/api/ionbit-tx/status'),
    api('GET', `/api/data/transactions/ionbit?${qs({ ...itxState.filters, limit: itxState.limit, offset: itxState.offset })}`),
    api('GET', `/api/data/transactions/ionbit/stats?${qs(itxState.filters)}`),
  ]);
  const cov = st.coverage;
  const remoteTotal = cov?.remoteTotal ?? null;
  const hasTargets = typeof remoteTotal === 'number' && remoteTotal > 0;
  const overallPct = hasTargets ? Math.min(100, Math.round((st.totalSynced / remoteTotal) * 100)) : null;

  const summaryTxt = hasTargets
    ? `Terhubung · ${fmtNum(st.totalSynced)} dari ${fmtNum(remoteTotal)} transaksi tersimpan (${overallPct}%)`
    : `Terhubung · ${fmtNum(st.totalSynced)} transaksi tersimpan`;
  const autoTxt = st.syncEnabled
    ? ` · Auto-sync harian aktif (${st.syncRange ?? 'today'})`
    : '';
  const errTxt = st.lastError && !st.running ? ` · Error terakhir: ${st.lastError}` : '';
  $('#itx-config-info').textContent = st.configured
    ? `${summaryTxt}${autoTxt}${errTxt}`
    : `IONBIT_API_KEY belum diisi di .env server (${st.baseUrl})`;

  const overallWrap = $('#itx-overall-wrap');
  if (overallWrap && hasTargets) {
    overallWrap.hidden = false;
    $('#itx-overall-label').textContent = `${fmtNum(st.totalSynced)} / ${fmtNum(remoteTotal)} transaksi tersimpan`;
    $('#itx-overall-pct').textContent = `${overallPct}% selesai`;
    $('#itx-overall-bar').value = overallPct;
  } else if (overallWrap) {
    overallWrap.hidden = true;
  }

  const checkBtn = $('#itx-check-targets-btn');
  if (checkBtn) checkBtn.disabled = !st.configured;
  const syncBtn = $('#itx-sync-btn');
  if (syncBtn) syncBtn.disabled = !st.configured || st.running || Boolean(st.autoBackfill?.active);
  const resetBtn = $('#itx-reset-cursor');
  if (resetBtn) resetBtn.disabled = !st.cursor || st.running || Boolean(st.autoBackfill?.active);
  syncAutoBackfillBtn(st.autoBackfill, st.configured, st.running && st.cancelRequested);
  itxWasRunning = Boolean(st.running);
  itxCurrentRunning = Boolean(st.running || st.autoBackfill?.active);
  itxActiveYm = st.autoBackfill?.active ? st.autoBackfill.currentYm : (st.running ? rangeToYm(st.progress?.rangeKey) : null);

  const stopBtn = $('#itx-stop-btn');
  if (stopBtn) {
    stopBtn.hidden = !st.running || Boolean(st.autoBackfill?.active);
    stopBtn.disabled = Boolean(st.cancelRequested);
    stopBtn.textContent = st.cancelRequested ? 'Menghentikan…' : 'Hentikan batch';
  }
  if (st.running || st.autoBackfill?.active) {
    if (st.running) renderItxProgress(st.progress, true, st.autoBackfill);
    startItxPolling();
  } else if (st.progress?.state === 'done' || st.progress?.state === 'stopped' || st.progress?.state === 'error') {
    renderItxProgress(st.progress, false, st.autoBackfill);
  }
  const activeChannel = itxState.filters.channel ?? '';
  const pickChannel = (channel) => () => {
    const form = $('#itx-filters');
    form.elements.channel.value = channel && activeChannel === channel ? '' : channel;
    itxState.filters = formObj(form);
    itxState.offset = 0;
    loadIonbitTx().catch(fail);
  };
  const cnt = st.countByChannel ?? {};
  const nom = st.nominalByChannel ?? {};
  const kpiBtn = (channel, value, nominal, label) => h('button', {
    type: 'button',
    class: `card stat stat-btn${activeChannel === channel ? ' active' : ''}`,
    onclick: pickChannel(channel),
  },
    h('strong', {}, fmtNum(value)),
    h('span', { class: 'stat-nominal' }, fmtRp(Number(nominal ?? 0))),
    h('span', {}, label),
  );
  $('#itx-kpis').replaceChildren(
    kpiBtn('', st.totalSynced, st.totalNominal ?? nom.total ?? 0, 'Total arsip Ionbit'),
    kpiBtn('offline', cnt.offline ?? 0, nom.offline ?? 0, 'Toko fisik (offline)'),
    kpiBtn('online', cnt.online ?? 0, nom.online ?? 0, 'Online (App + Marketplace)'),
    kpiBtn('app', cnt.app_rei ?? st.byChannel?.app_rei ?? 0, nom.app_rei ?? 0, 'App REI (42)'),
    kpiBtn('tiktok_shop', cnt.tiktok_shop ?? st.byChannel?.tiktok_shop ?? 0, nom.tiktok_shop ?? 0, 'TikTok Shop (45)'),
    kpiBtn('shopee', cnt.shopee ?? st.byChannel?.shopee ?? 0, nom.shopee ?? 0, 'Shopee (44/69)'),
  );
  const filterNote = activeChannel ? ` · Platform: ${ITX_CHANNEL_LABEL[activeChannel] ?? activeChannel}` : '';
  const nominalNote = fStats?.total_nominal !== undefined ? ` · Nominal: ${fmtRp(Number(fStats.total_nominal))}` : '';
  $('#itx-total-badge').textContent = `Total: ${fmtNum(list.total)} baris${nominalNote}${filterNote}`;

  const covWrap = $('#itx-coverage');
  const monthList = cov?.months?.length ? cov.months : (cov?.byMonth ?? []).map((m) => ({
    ...m, target: null, percent: m.count >= 25000 ? 100 : null, status: m.count >= 25000 ? 'full' : 'partial',
  }));
  if (covWrap && monthList.length) {
    covWrap.hidden = false;
    const fetchedTxt = cov?.targetsFetchedAt ? ` · Cek Ionbit: ${fmtTime(cov.targetsFetchedAt)}` : ' · Klik "Cek jumlah Ionbit" untuk angka target pasti';
    $('#itx-coverage-range').textContent = `Tersimpan: ${cov?.minDate ?? '–'} s.d. ${cov?.maxDate ?? '–'}${fetchedTxt}`;

    const byYear = new Map();
    for (const m of monthList) {
      const yr = m.ym.slice(0, 4);
      if (!byYear.has(yr)) byYear.set(yr, []);
      byYear.get(yr).push(m);
    }
    const pullMonth = (m) => async () => {
      if (!st.configured) return toast('IONBIT_API_KEY belum diisi di .env server.');
      if (itxCurrentRunning) {
        return toast(itxActiveYm === m.ym ? `${fmtMonthLabel(m.ym, true)} sedang ditarik…` : 'Hentikan proses yang berjalan dulu sebelum pindah bulan.');
      }
      const isFull = m.status === 'full';
      if (isFull && !confirm(`${fmtMonthLabel(m.ym, true)} sudah penuh (${fmtNum(m.count)}${m.target ? ` / ${fmtNum(m.target)}` : ''}). Tetap cek ulang dari halaman 1?`)) return;
      try {
        await api('POST', '/api/ionbit-tx/auto-backfill/start', {
          ym: m.ym,
          restart: isFull,
          maxPages: 50,
          delayMs: 250,
          restMs: 10000,
        });
        itxLastRefreshPage = 0;
        itxCurrentRunning = true;
        itxActiveYm = m.ym;
        toast(`Mulai menarik ${fmtMonthLabel(m.ym, true)}…`);
        startItxPolling();
        await loadIonbitTx();
      } catch (err) { fail(err); }
    };

    const STATUS_LABEL = { full: 'Penuh', partial: 'Sebagian', empty: 'Kosong' };
    $('#itx-coverage-months').replaceChildren(
      ...[...byYear.entries()].map(([yr, items]) => {
        const yrCount = items.reduce((s, x) => s + x.count, 0);
        const yrHasTarget = items.every((x) => typeof x.target === 'number');
        const yrTarget = yrHasTarget ? items.reduce((s, x) => s + x.target, 0) : null;
        const yrSummary = yrTarget !== null
          ? `${fmtNum(yrCount)} / ${fmtNum(yrTarget)} (${yrTarget ? Math.min(100, Math.round((yrCount / yrTarget) * 100)) : 100}%)`
          : `${fmtNum(yrCount)} tersimpan`;
        return h('div', { class: 'itx-year-block' },
          h('div', { class: 'itx-year-head' },
            h('strong', {}, `Tahun ${yr}`),
            h('span', { class: 'muted' }, yrSummary),
          ),
          h('div', { class: 'month-grid' },
            ...items.map((m) => {
              const isAct = itxActiveYm === m.ym && itxCurrentRunning;
              const cls = `month-card is-${m.status}${isAct ? ' is-active' : ''}`;
              const badgeTxt = isAct ? 'Aktif' : (STATUS_LABEL[m.status] ?? 'Cek');
              const countTxt = typeof m.target === 'number'
                ? `${fmtNum(m.count)} / ${fmtNum(m.target)}`
                : (m.count > 0 ? fmtNum(m.count) : '0');
              const pctVal = typeof m.percent === 'number' ? m.percent : (m.status === 'full' ? 100 : (m.count > 0 ? 40 : 0));
              return h('button', {
                type: 'button',
                class: cls,
                title: `${fmtMonthLabel(m.ym, true)}: ${countTxt}${m.minDate ? ` (${m.minDate} s.d. ${m.maxDate})` : ''} — klik untuk langsung tarik`,
                onclick: pullMonth(m),
              },
                h('div', { class: 'month-card-top' },
                  h('span', { class: 'month-card-name' }, fmtMonthLabel(m.ym, false)),
                  h('span', { class: 'month-card-badge' }, badgeTxt),
                ),
                h('span', { class: 'month-card-count' }, countTxt),
                h('progress', { class: 'month-bar', max: '100', value: String(pctVal), 'aria-label': `Progres ${fmtMonthLabel(m.ym, true)}` }),
              );
            }),
          ),
        );
      }),
    );
  } else if (covWrap) {
    covWrap.hidden = true;
  }
  renderTable($('#itx-table'), [
    { label: 'Kode', fmt: (r) => h('button', { class: 'link', onclick: () => openIonbitTxDetail(r.id) }, r.transaction_code ?? `#${r.id}`) },
    { label: 'Tanggal', key: 'date' },
    { label: 'Channel', fmt: (r) => h('span', { class: `pill ${r.channel === 'offline' ? 'status-warn' : 'status-up'}` }, ITX_CHANNEL_LABEL[r.channel] ?? r.channel) },
    { label: 'Tipe', fmt: (r) => r.transaction_type?.name ?? '–' },
    { label: 'Nasabah', fmt: (r) => (r.customer ? `${r.customer.name ?? '–'} (${r.customer.phone ?? '–'})` : '–') },
    { label: 'Produk', fmt: (r) => r.product?.name ?? '–' },
    { label: 'Qty', num: true, fmt: (r) => (r.qty ?? '–') },
    { label: 'Nominal', num: true, fmt: (r) => (r.total_transaction !== null ? fmtRp(r.total_transaction) : '–') },
    { label: 'Bonus', num: true, fmt: (r) => (r.bonus ? fmtRp(r.bonus) : '–') },
    { label: 'Reference', fmt: (r) => r.reference?.name ?? '–' },
    { label: 'CS', fmt: (r) => r.customer_service?.name ?? '–' },
    { label: 'Rating', num: true, fmt: (r) => (r.cs_rating !== null ? `${r.cs_rating}` : '–') },
  ], list.data);
  renderPager($('#itx-pager'), list, (o) => { itxState.offset = o; loadIonbitTx().catch(fail); });
}

async function openIonbitTxDetail(id) {
  try {
    const sens = itxState.filters.include_sensitive === '1' ? '?include_sensitive=1' : '';
    const { data: r } = await api('GET', `/api/data/transactions/ionbit/${id}${sens}`);
    $('#itx-detail-title').textContent = `Transaksi Ionbit ${r.transaction_code ?? `#${r.id}`}`;
    $('#itx-detail-body').replaceChildren(
      h('p', { class: 'muted' }, `ID: ${r.id} · Channel: ${ITX_CHANNEL_LABEL[r.channel] ?? r.channel} · Outlet: ${r.outlet?.name ?? '–'} (${r.outlet?.id ?? '–'}) · Tipe: ${r.transaction_type?.name ?? '–'}`),
      h('p', { class: 'muted' }, `Tanggal: ${r.date ?? '–'} · Dibuat: ${fmtTime(r.created_at)} · Nominal: ${r.total_transaction !== null ? fmtRp(r.total_transaction) : '–'} · Grand Total: ${r.grand_total_transaction !== null ? fmtRp(r.grand_total_transaction) : '–'} · Bonus: ${r.bonus ? fmtRp(r.bonus) : '–'}`),
      h('p', { class: 'muted' }, `Nasabah: ${r.customer?.name ?? '–'} · HP: ${r.customer?.phone ?? '–'} · Referral: ${r.referral_code ?? '–'} · Reference: ${r.reference?.name ?? '–'}`),
      h('p', { class: 'muted' }, `Download App: ${r.customer_download_app === null ? '–' : (r.customer_download_app ? 'Ya' : 'Tidak')} · Alasan tidak download: ${r.reason_customer_not_download_app ?? '–'}`),
      h('p', { class: 'muted' }, `CS: ${r.customer_service?.name ?? '–'} · Rating: ${r.cs_rating ?? '–'} · Komentar: ${r.cs_comment ?? '–'}`),
      h('p', {}, r.description ?? 'Tidak ada deskripsi'),
    );
    $('#itx-detail').hidden = false;
  } catch (err) { fail(err); }
}
async function loadTransactions() {
  const f = { ...txState.filters };
  if (f.to) f.to = new Date(new Date(f.to).getTime() + 86400000).toISOString().slice(0, 10); // inclusive end date
  const tuf = { ...tuState.filters };
  if (tuf.status === 'jual') tuf.status_jual = 1;
  if (tuf.status === 'beli') tuf.status_beli = 1;
  delete tuf.status;
  const [records, users] = await Promise.all([
    api('GET', `/api/data/transactions/records?${qs({ ...f, limit: txState.limit, offset: txState.offset })}`),
    api('GET', `/api/data/transactions/users?${qs({ ...tuf, limit: tuState.limit, offset: tuState.offset })}`),
  ]);
  renderTable($('#tx-table'), [
    { label: '#', key: 'id', num: true },
    { label: 'Waktu', fmt: (r) => fmtTime(r.waktu_transaksi) },
    { label: 'Nasabah', fmt: (r) => `${r.nama_user} (#${r.user_id})` },
    { label: 'Wilayah', fmt: (r) => `${r.kecamatan}, ${r.kota_kabupaten}, ${r.provinsi}` },
    { label: 'Aktivitas', fmt: (r) => AKTIVITAS_LABEL[r.jenis_aktivitas] },
    { label: 'Gramasi', num: true, fmt: (r) => (hasGram(r) ? fmtGram(r.gramasi) : '–') },
    { label: 'Nominal', num: true, fmt: (r) => (r.nominal ? fmtRp(r.nominal) : '–') },
    { label: 'Harga/gram', num: true, fmt: fmtHargaGram },
  ], records.data);
  renderPager($('#tx-pager'), records, (o) => { txState.offset = o; loadTransactions().catch(fail); });
  renderTable($('#tu-table'), [
    { label: 'ID', key: 'id', num: true },
    { label: 'Nama', key: 'nama_user' },
    { label: 'No. telepon', key: 'no_telepon' },
    { label: 'Pernah jual', fmt: (r) => (r.status_jual ? 'ya' : 'tidak') },
    { label: 'Pernah beli', fmt: (r) => (r.status_beli ? 'ya' : 'tidak') },
    { label: 'Provinsi', key: 'provinsi' },
    { label: 'Kota/Kab.', key: 'kota_kabupaten' },
    { label: 'Kecamatan', key: 'kecamatan' },
    { label: 'Terdaftar', fmt: (r) => fmtTime(r.created_at) },
  ], users.data);
  renderPager($('#tu-pager'), users, (o) => { tuState.offset = o; loadTransactions().catch(fail); });
  loadIonbitTx().catch(fail);
}

/* ------------------------------------------------------------------ bulk import */

let importFile = null; // the file that was previewed; commit sends exactly this one

let apiPreview = null; // { previewId } of the last API pull; null while a file is the source

function readMapping() {
  const entries = $('#import-map').value.split('\n').map((line) => line.split('=')).filter((p) => p.length === 2 && p[0].trim() && p[1].trim());
  return entries.length ? Object.fromEntries(entries.map(([from, to]) => [from.trim(), to.trim()])) : null;
}

async function sendImport(commit) {
  const map = readMapping();
  const target = $('#import-form').elements.target.value;
  const res = await fetch(`/api/import?${qs({ commit: commit ? 1 : 0, name: importFile.name, target, map: map && JSON.stringify(map) })}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-requested-with': 'rapig-core-dashboard', 'content-type': 'application/octet-stream' },
    body: importFile,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error('sesi berakhir, silakan masuk lagi'); }
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const CATEGORY_LABEL = {
  divisi: 'Divisi', jabatan: 'Jabatan', cabang_toko: 'Cabang', provinsi: 'Provinsi', province: 'Provinsi', outlet_name: 'Outlet', category_name: 'Kategori', jenis_aktivitas: 'Aktivitas',
};

function renderImport(r) {
  $('#import-result').hidden = false;
  $('#import-columns').textContent = `Kolom di sumber: ${r.sourceColumns.join(', ')}`;
  const total = Object.values(r.clusters).reduce((s, c) => s + c.inserted + c.updated, 0);
  $('#import-summary').textContent = `${r.committed ? 'Selesai diimpor' : 'Pratinjau (belum disimpan)'}: ${r.format.toUpperCase()}, ${fmtNum(r.totalRows)} baris, `
    + `${fmtNum(total)} ${r.committed ? 'tersimpan' : 'siap diimpor'}, ${fmtNum(r.unclassified)} tidak terkategori.`
    + (r.withoutGram ? ` ${fmtNum(r.withoutGram)} transaksi tanpa gramasi (dicatat sebagai tidak diketahui; bila seharusnya ada, periksa nama kolomnya).` : '')
    + (r.extraColumns.length ? ` Kolom tambahan nasabah: ${r.extraColumns.join(', ')}.` : '')
    + (r.newTypes.divisi.length ? ` Divisi baru: ${r.newTypes.divisi.join(', ')}.` : '')
    + (r.newTypes.jabatan.length ? ` Jabatan baru: ${r.newTypes.jabatan.join(', ')}.` : '')
    + (r.ignoredColumns.length ? ` Kolom diabaikan: ${r.ignoredColumns.join(', ')}.` : '');
  $('#import-clusters').replaceChildren(...Object.keys(r.clusters).map((c) => {
    const t = r.clusters[c];
    return h('div', { class: 'card' },
      h('h3', {}, h('span', { class: `swatch ${SWATCH[c]}` }), ` ${CLUSTER_LABEL[c]}`),
      h('p', {}, `${fmtNum(t.inserted)} baru · ${fmtNum(t.updated)} diperbarui · ${fmtNum(t.skipped)} sudah ada · ${fmtNum(t.failed)} gagal`),
      Object.entries(t.categories).map(([name, rows]) => {
        const bars = h('div', { class: 'bars' });
        renderBars(bars, rows.map((x) => ({ label: AKTIVITAS_LABEL[x.key] ?? x.key, value: x.total })));
        return [h('p', { class: 'muted' }, CATEGORY_LABEL[name]), bars];
      }).flat());
  }));
  $('#import-errors-card').hidden = !r.errors.length;
  renderTable($('#import-errors'), [
    { label: 'Sumber', key: 'source' },
    { label: 'Baris', key: 'line', num: true },
    { label: 'Data', fmt: (e) => CLUSTER_LABEL[e.cluster] ?? '–' },
    { label: 'Alasan', key: 'reason', wrap: true },
  ], r.errors);
  const button = $('#import-commit');
  button.hidden = r.committed || !total;
  button.textContent = `Impor ${fmtNum(total)} baris sekarang`;
}

function bindExport() {
  const form = $('#export-form');
  const { dataset, format } = form.elements;
  dataset.addEventListener('change', () => {
    if (dataset.value === 'semua') format.value = 'json';
    format.options[0].disabled = dataset.value === 'semua';
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = formObj(form);
    if (f.sensitive && !confirm('Berkas akan berisi nomor telepon dan data pribadi tanpa enkripsi. Lanjutkan?')) return;
    try {
      const res = await fetch(`/api/export?${qs(f)}`, { credentials: 'same-origin' });
      if (res.status === 401) { showLogin(); throw new Error('sesi berakhir, silakan masuk lagi'); }
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      h('a', { href: url, download: /filename="([^"]+)"/.exec(res.headers.get('content-disposition'))?.[1] ?? 'export' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) { fail(err); }
  });
}

let refreshClear = async () => {};
function bindClear() {
  const form = $('#clear-form');
  const info = $('#clear-info');
  const { dataset, confirm: confirmInput } = form.elements;
  const refresh = refreshClear = async () => {
    confirmInput.placeholder = `Ketik: HAPUS ${dataset.value.toUpperCase()}`;
    info.textContent = '';
    try {
      const { deleted } = await api('GET', `/api/data-clear?dataset=${dataset.value}`);
      info.textContent = `Akan dihapus: ${Object.entries(deleted).map(([t, n]) => `${fmtNum(n)} ${t}`).join(', ')}.`;
    } catch { /* the count is only a hint */ }
  };
  dataset.addEventListener('change', refresh);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form.elements;
    if (!window.confirm(`Hapus ${dataset.selectedOptions[0].textContent.toLowerCase()}? ${info.textContent} Tindakan ini tidak bisa dibatalkan.`)) return;
    try {
      const r = await api('POST', '/api/data-clear', { dataset: dataset.value, password: f.password.value, confirm: f.confirm.value, backup: f.backup.checked });
      toast(`Data dihapus${r.backup ? `; cadangan di ${r.backup}` : ''}`);
      form.reset();
      refresh();
    } catch (err) { fail(err); }
    f.password.value = '';
  });
}

function bindImport() {
  const form = $('#import-form');
  const commit = $('#import-commit');
  const apiForm = $('#api-form');
  const busy = (on) => [commit, $('#import-map'), ...form.elements, ...apiForm.elements].forEach((el) => (el.disabled = on));
  const hide = () => { $('#import-result').hidden = true; };
  const pull = async (isCommit) => {
    busy(true);
    try {
      const f = apiForm.elements;
      const body = isCommit ? apiPreview : {
        url: f.url.value.trim(), path: f.path.value, pageParam: f.pageParam.value, target: f.target.value, mapping: readMapping(),
        headers: f.headerName.value.trim() ? { [f.headerName.value.trim()]: f.headerValue.value } : {},
      };
      const r = await api('POST', '/api/import-api', body);
      if (!isCommit) apiPreview = { previewId: r.previewId };
      renderImport(r);
      if (isCommit) toast('Data berhasil diimpor');
    } catch (err) { fail(err); }
    busy(false);
  };
  apiForm.addEventListener('submit', (e) => { e.preventDefault(); hide(); apiPreview = null; pull(false); });
  apiForm.addEventListener('input', hide);
  $('#import-map').addEventListener('input', hide);
  const run = async (isCommit) => {
    busy(true);
    try {
      renderImport(await sendImport(isCommit));
      if (isCommit) toast('Data berhasil diimpor');
    } catch (err) { fail(err); }
    busy(false);
  };
  form.elements.file.addEventListener('change', hide);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    importFile = form.elements.file.files[0];
    if (!importFile) return;
    if (importFile.size > 100 * 1024 * 1024) { toast('Berkas melebihi 100 MB', true); return; }
    hide();
    apiPreview = null;
    run(false);
  });
  commit.addEventListener('click', () => {
    if (confirm('Impor data ini? Transaksi emas bersifat append-only dan tidak bisa dihapus.')) (apiPreview ? pull : run)(true);
  });
}

/* ------------------------------------------------------------------ nasabah */

const nsState = { filters: {}, offset: 0, limit: 25, pollTimer: null };
let icustWasRunning = false;
let icustLastRefreshPage = 0;

function stopIcustPolling() {
  if (nsState.pollTimer) {
    clearInterval(nsState.pollTimer);
    nsState.pollTimer = null;
  }
}

function renderIcustProgress(prog, isRunning, ab = null) {
  const wrap = $('#icust-progress-wrap');
  const bar = $('#icust-progress-bar');
  const label = $('#icust-progress-label');
  const eta = $('#icust-progress-eta');
  const meta = $('#icust-progress-meta');
  if (!wrap || !bar) return;

  if (!prog && !isRunning && !(ab?.active)) {
    wrap.hidden = true;
    wrap.classList.remove('is-done', 'is-error');
    return;
  }
  wrap.hidden = false;
  wrap.classList.remove('is-done', 'is-error');

  if (ab?.active && !isRunning && ab.restingMs > 0) {
    bar.value = 100;
    label.textContent = `Backfill aktif · Batch #${fmtNum(ab.batchesDone)} selesai (+${fmtNum(ab.totalInsertedSession)} baru)`;
    eta.textContent = `Istirahat: ${fmtDuration(ab.restingMs)}`;
    meta.textContent = `Sesi ini: +${fmtNum(ab.totalInsertedSession)} baru · ${fmtNum(ab.totalUpdatedSession)} diperbarui · ${fmtNum(ab.totalExistingSession)} sudah ada · ${fmtNum(ab.totalInvalidSession)} HP dilewati${ab.lastError ? ` · Gangguan terakhir: ${ab.lastError}` : ''}`;
    return;
  }

  if (isRunning || prog?.state === 'running') {
    const done = prog?.pagesDone ?? 0;
    const target = prog?.pagesTarget ?? 0;
    if (done > 0 && target > 0) {
      bar.value = prog.lastPage && prog.mode === 'backfill'
        ? Math.min(100, Math.round((prog.currentPage / prog.lastPage) * 100))
        : (prog.percent ?? 0);
      const pageTxt = prog.lastPage ? `hal. ${fmtNum(prog.currentPage)}/${fmtNum(prog.lastPage)}` : `hal. ${fmtNum(done)}/${fmtNum(target)}`;
      label.textContent = `${prog.mode === 'backfill' ? 'Backfill nasabah' : 'Menarik nasabah baru'} · ${pageTxt} (${bar.value}%)`;
      const etaTxt = prog.mode === 'backfill' && prog.totalEtaMs ? `Sisa ~${fmtDuration(prog.totalEtaMs)}` : (prog.etaMs !== null ? `Sisa batch ~${fmtDuration(prog.etaMs)}` : 'menghitung…');
      eta.textContent = `Berjalan: ${fmtDuration(prog.elapsedMs)} · ${etaTxt}`;
      meta.textContent = `+${fmtNum(prog.rowsNew ?? 0)} baru · ${fmtNum(prog.rowsUpdated ?? 0)} diperbarui · ${fmtNum(prog.rowsExisting ?? 0)} sudah ada${prog.skippedInvalidPhone ? ` · ${fmtNum(prog.skippedInvalidPhone)} HP dilewati` : ''}`;
    } else {
      bar.removeAttribute('value');
      label.textContent = 'Menghubungi Ionbit /customers…';
      eta.textContent = `Berjalan ${fmtDuration(prog?.elapsedMs ?? 0)}`;
      meta.textContent = 'Mengambil halaman pertama, estimasi waktu muncul sebentar lagi.';
    }
    return;
  }

  if (prog?.state === 'done' || prog?.state === 'stopped') {
    wrap.classList.add('is-done');
    bar.value = prog.state === 'done' ? 100 : (prog.percent ?? 0);
    label.textContent = prog.state === 'stopped'
      ? `Dihentikan aman: +${fmtNum(prog.rowsNew ?? 0)} baru (${fmtNum(prog.pagesDone ?? 0)} hal.)`
      : `Sync selesai: +${fmtNum(prog.rowsNew ?? 0)} baru · ${fmtNum(prog.rowsUpdated ?? 0)} diperbarui · ${fmtNum(prog.rowsExisting ?? 0)} sudah ada`;
    eta.textContent = `Durasi: ${fmtDuration(prog.elapsedMs)}`;
    meta.textContent = prog.hasMore && prog.mode === 'backfill'
      ? `Cursor tersimpan di hal. ${fmtNum((prog.currentPage ?? 0) + 1)}/${fmtNum(prog.lastPage ?? '?')}. Klik "Backfill semua" untuk lanjut.`
      : (prog.skippedInvalidPhone ? `${fmtNum(prog.skippedInvalidPhone)} baris dilewati karena nomor HP tidak valid.` : 'Data sudah sinkron.');
    return;
  }

  if (prog?.state === 'error') {
    wrap.classList.add('is-error');
    bar.value = prog.percent ?? 0;
    label.textContent = 'Sinkronisasi nasabah gagal';
    eta.textContent = `Berhenti setelah ${fmtDuration(prog.elapsedMs)}`;
    meta.textContent = prog.error ?? 'Terjadi kesalahan saat menarik data dari Ionbit.';
  }
}

function syncIcustButtons(st, isStopping = false) {
  const newBtn = $('#icust-sync-new');
  const autoBtn = $('#icust-auto-btn');
  const resetBtn = $('#icust-reset-cursor');
  const busy = Boolean(st.running || st.autoBackfill?.active);
  if (newBtn) newBtn.disabled = st.configured === false || busy;
  if (resetBtn) resetBtn.disabled = !st.cursor || busy;
  if (autoBtn) {
    if (st.autoBackfill?.active) {
      autoBtn.className = 'btn danger';
      autoBtn.textContent = isStopping ? 'Menghentikan…' : 'Hentikan';
      autoBtn.disabled = Boolean(isStopping);
    } else {
      autoBtn.className = 'btn primary';
      autoBtn.textContent = st.cursor?.nextPage ? `Lanjut backfill (hal. ${fmtNum(st.cursor.nextPage)})` : 'Backfill semua';
      autoBtn.disabled = st.configured === false || Boolean(st.running);
    }
  }
}

function startIcustPolling() {
  if (nsState.pollTimer) return;
  nsState.pollTimer = setInterval(async () => {
    const panel = document.querySelector('[data-panel="nasabah"]');
    if (!panel || panel.hidden || document.hidden) {
      if (!panel || panel.hidden) stopIcustPolling();
      return;
    }
    try {
      const st = await api('GET', '/api/ionbit-customers/progress');
      syncIcustButtons(st, st.running && st.cancelRequested);
      renderIcustProgress(st.progress, st.running, st.autoBackfill);
      const done = st.progress?.pagesDone ?? 0;
      if (st.running && done >= icustLastRefreshPage + 10) {
        icustLastRefreshPage = done;
        loadNasabah().catch(fail);
      }
      if (icustWasRunning && !st.running) {
        icustLastRefreshPage = 0;
        loadNasabah().catch(fail);
      }
      icustWasRunning = Boolean(st.running);
      if (!st.running && !st.autoBackfill?.active) {
        stopIcustPolling();
        loadNasabah().catch(fail);
      }
    } catch { /* keep polling quietly */ }
  }, 2000);
}

async function loadIonbitCustomersStatus() {
  const st = await api('GET', '/api/ionbit-customers/status');
  const pill = $('#icust-pill');
  const statusEl = $('#icust-status');
  const alertEl = $('#icust-alert');
  if (!st.configured) {
    pill.className = 'pill status-warn';
    pill.textContent = 'Belum diset';
    statusEl.textContent = `IONBIT_API_KEY belum diisi di .env server (${st.baseUrl})`;
  } else if (st.running || st.autoBackfill?.active) {
    pill.className = 'pill status-warn';
    pill.textContent = 'Berjalan…';
    statusEl.textContent = `Menarik data dari ${st.baseUrl}/customers`;
  } else if (st.lastError) {
    pill.className = 'pill status-down';
    pill.textContent = 'Perlu dicek';
    statusEl.textContent = `Terakhir sync: ${fmtTime(st.lastFinishedAt)} · Sumber: ${st.baseUrl}`;
  } else {
    pill.className = st.syncEnabled ? 'pill status-up' : 'pill';
    pill.textContent = st.syncEnabled ? 'Auto-sync aktif' : 'Manual';
    const hrsTxt = st.syncHours ? `, ${st.syncHours} WIB` : ', 24 jam';
    const intTxt = st.syncIntervalMs ? `tiap ${fmtDuration(st.syncIntervalMs)}` : 'tiap 1 mnt';
    statusEl.textContent = `${st.syncEnabled ? `Auto-sync aktif (${intTxt}${hrsTxt})` : 'Auto-sync: manual (IONBIT_CUSTOMERS_SYNC_ENABLED=0)'} · Terakhir sync: ${fmtTime(st.autoSync?.lastFinishedAt ?? st.lastFinishedAt)}`;
  }
  if (st.lastError && !st.running) {
    $('#icust-alert-body').textContent = st.lastError;
    alertEl.hidden = false;
  } else {
    alertEl.hidden = true;
  }
  const gap = st.remoteTotal !== null ? Math.max(0, st.remoteTotal - st.totalInDb) : null;
  $('#icust-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.totalInDb)), h('span', {}, 'Total nasabah DB')),
    h('div', { class: 'card stat' }, h('strong', {}, st.remoteTotal !== null ? fmtNum(st.remoteTotal) : '–'), h('span', {}, 'Total di Ionbit')),
    h('div', { class: 'card stat' }, h('strong', {}, gap !== null ? fmtNum(gap) : fmtNum(st.autoSync?.lastCount ?? 0)), h('span', {}, gap !== null ? 'Estimasi belum masuk' : 'Baru di sync terakhir')),
  );
  syncIcustButtons(st, st.running && st.cancelRequested);
  icustWasRunning = Boolean(st.running);
  if (st.running || st.autoBackfill?.active) {
    renderIcustProgress(st.progress, st.running, st.autoBackfill);
    startIcustPolling();
  } else if (st.progress?.state === 'done' || st.progress?.state === 'stopped' || st.progress?.state === 'error') {
    renderIcustProgress(st.progress, false, st.autoBackfill);
  }
}

async function loadNasabah() {
  const [list, clusters] = await Promise.all([
    api('GET', `/api/data/transactions/nasabah?${qs({ ...nsState.filters, limit: nsState.limit, offset: nsState.offset })}`),
    api('GET', `/api/data/transactions/nasabah/cluster?${qs({ ...nsState.filters, group_by: $('#ns-group').value })}`),
    loadIonbitCustomersStatus().catch(() => {}),
  ]);
  const byStatus = clusters.group_by === 'transaksi';
  const pick = (r) => async () => {
    const form = $('#ns-filters');
    form.elements.kota.value = r.kota_kabupaten;
    form.elements.kecamatan.value = r.kecamatan ?? '';
    nsState.filters = formObj(form);
    nsState.offset = 0;
    await loadNasabah().catch(fail);
  };
  renderTable($('#ns-cluster'), [
    ...(byStatus ? [] : [{ label: 'Kota / kabupaten', fmt: (r) => h('button', { class: 'link', onclick: pick(r) }, r.kota_kabupaten) }]),
    ...(clusters.group_by === 'kecamatan' ? [{ label: 'Kecamatan', key: 'kecamatan' }] : []),
    { label: 'Nasabah', num: true, fmt: (r) => fmtNum(r.total) },
    { label: 'Transaksi', num: true, fmt: (r) => fmtNum(r.transaksi) },
    { label: 'Belum', num: true, fmt: (r) => fmtNum(r.belum_transaksi) },
  ], clusters.data);
  const extraColumns = [...new Set(list.data.flatMap((r) => Object.keys(r.data_tambahan ?? {})))];
  renderTable($('#ns-table'), [
    { label: 'ID', key: 'id', num: true },
    { label: 'Nama', key: 'nama_user' },
    { label: 'No. telepon', key: 'no_telepon' },
    { label: 'Kota / kabupaten', key: 'kota_kabupaten' },
    { label: 'Kecamatan', key: 'kecamatan' },
    { label: 'Cabang', fmt: (r) => r.cabang_toko ?? 'pusat' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.pernah_transaksi ? 'status-up' : 'status-warn'}` }, r.pernah_transaksi ? 'transaksi' : 'belum') },
    ...extraColumns.map((name) => ({ label: name.replaceAll('_', ' '), fmt: (r) => r.data_tambahan?.[name] ?? '–' })),
  ], list.data);
  renderPager($('#ns-pager'), list, (o) => { nsState.offset = o; loadNasabah().catch(fail); });
}

/* ------------------------------------------------------------------ outlets */

const OUTLET_SOURCE_META = {
  linked: { label: 'Ter-link', pill: 'status-up', source: 'Ionbit + Monitoring CS', desc: 'Cabang resmi — ID cocok di kedua sistem' },
  ionbit_only: { label: 'Hanya Ionbit', pill: 'status-warn', source: 'Ionbit saja', desc: 'Outlet toko di Ionbit yang belum tertaut ke Monitoring CS' },
  moncs_only: { label: 'Hanya Monitoring CS', pill: 'status-warn', source: 'Monitoring CS saja', desc: 'Cabang di Monitoring CS tanpa crm_outlet_id Ionbit' },
  non_store: { label: 'Non-toko', pill: 'status-down', source: 'Ionbit saja', desc: 'Kanal online / sistem (Shopee, TikTok, Event, App REI, Admin Sistem)' },
  manual: { label: 'Manual', pill: '', source: 'Dashboard', desc: 'Ditambahkan manual tanpa ID sumber' },
};

const otState = { filters: {}, offset: 0, limit: 25 };
const wotState = { filters: {}, offset: 0, limit: 25 };

const websiteOutletCols = [
  { label: 'No', num: true, fmt: (r) => String(r.nomor).padStart(2, '0') },
  { label: 'Nama outlet', key: 'nama_outlet' },
  { label: 'Alamat', key: 'alamat', wrap: true },
  { label: 'HP & WhatsApp', fmt: (r) => (r.wa_url ? h('a', { href: r.wa_url, target: '_blank', rel: 'noopener noreferrer' }, r.hp_whatsapp ?? r.wa_url) : (r.hp_whatsapp ?? '–')) },
  { label: 'Jam operasional', key: 'jam_operasional' },
  { label: 'Catatan', key: 'catatan', wrap: true },
  { label: 'Maps', fmt: (r) => (r.maps_url ? h('a', { href: r.maps_url, target: '_blank', rel: 'noopener noreferrer' }, 'Buka Maps') : '–') },
  { label: 'Master', fmt: (r) => (r.outlet_id ? h('span', { class: 'pill status-up' }, `#${r.outlet_id}`) : h('span', { class: 'pill status-warn' }, 'belum')) },
];

async function loadWebsiteOutlets() {
  const res = await api('GET', `/api/data/outlets/website?${qs({ ...wotState.filters, limit: wotState.limit, offset: wotState.offset })}`);
  const st = res.stats ?? {};
  const errTxt = st.last_error ? ` · Error: ${st.last_error}` : '';
  $('#wot-status').textContent = `Status: ${st.last_status ?? 'never'} · Terakhir sync: ${fmtTime(st.last_synced_at)}${errTxt}`;
  $('#wot-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total ?? 0)), h('span', {}, 'Outlet website')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.with_hp ?? 0)), h('span', {}, 'Ada HP & WA')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.with_hours ?? 0)), h('span', {}, 'Ada Jam Ops')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.linked_count ?? 0)), h('span', {}, 'Ter-link master')),
  );
  renderTable($('#wot-table'), websiteOutletCols, res.data);
  renderPager($('#wot-pager'), res, (o) => { wotState.offset = o; loadWebsiteOutlets().catch(fail); });
}

async function runWebsiteOutletsPreview() {
  const btn = $('#wot-preview-btn');
  btn.disabled = true;
  try {
    const p = await api('GET', '/api/website-outlets/preview');
    const miss = p.missingFields ?? {};
    const missParts = Object.entries(miss).filter(([, arr]) => arr.length).map(([k, arr]) => `${k}: no. ${arr.join(', ')}`);
    const missTxt = missParts.length ? ` · Belum lengkap → ${missParts.join(' | ')}` : ' · Semua kolom lengkap!';
    $('#wot-preview-summary').textContent = `Preview (${p.sourceUrl}): ${fmtNum(p.totalParsed)} outlet ter-parse · ${fmtNum(p.matchedCount)} cocok master · ${fmtNum(p.unmatchedCount)} belum ter-link${missTxt}`;
    renderTable($('#wot-preview-table'), websiteOutletCols, p.items ?? []);
    $('#wot-preview-box').hidden = false;
    toast(`Preview selesai: ${fmtNum(p.totalParsed)} outlet ditemukan`);
  } catch (err) { fail(err); }
  finally { btn.disabled = false; }
}

async function runWebsiteOutletsSync() {
  const btn = $('#wot-sync-btn');
  const commitBtn = $('#wot-preview-commit');
  btn.disabled = true;
  commitBtn.disabled = true;
  try {
    const out = await api('POST', '/api/website-outlets/sync', {});
    $('#wot-preview-box').hidden = true;
    toast(`Sync selesai: ${fmtNum(out.totalParsed)} outlet disimpan (${fmtNum(out.matchedCount)} ter-link master)`);
    await loadWebsiteOutlets();
  } catch (err) { fail(err); }
  finally { btn.disabled = false; commitBtn.disabled = false; }
}

async function loadOutlets() {
  const [list, st] = await Promise.all([
    api('GET', `/api/data/outlets?${qs({ ...otState.filters, limit: otState.limit, offset: otState.offset })}`),
    api('GET', '/api/data/outlets/stats'),
  ]);
  const bs = st.bySource ?? {};
  $('#ot-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total)), h('span', {}, 'Total baris outlet')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(bs.linked ?? 0)), h('span', {}, 'Ter-link (toko resmi)')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum((bs.ionbit_only ?? 0) + (bs.moncs_only ?? 0))), h('span', {}, 'Perlu ditautkan')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(bs.non_store ?? 0)), h('span', {}, 'Non-toko / online')),
  );
  const pickSource = (sourceType) => () => {
    const form = $('#ot-filters');
    form.elements.source_type.value = sourceType;
    otState.filters = formObj(form);
    otState.offset = 0;
    loadOutlets().catch(fail);
  };
  const classRows = ['linked', 'ionbit_only', 'moncs_only', 'non_store', 'manual']
    .filter((k) => k !== 'manual' || (bs.manual ?? 0) > 0)
    .map((k) => ({ key: k, count: bs[k] ?? 0, ...OUTLET_SOURCE_META[k] }));
  renderTable($('#ot-class-table'), [
    { label: 'Klasifikasi', fmt: (r) => h('span', { class: `pill ${r.pill}` }, r.label) },
    { label: 'Jumlah', num: true, fmt: (r) => fmtNum(r.count) },
    { label: 'Sumber', key: 'source' },
    { label: 'Keterangan', key: 'desc', wrap: true },
    { label: '', fmt: (r) => (r.count ? h('button', { class: 'btn small', type: 'button', onclick: pickSource(r.key) }, otState.filters.source_type === r.key ? 'Aktif' : 'Lihat') : '–') },
  ], classRows);
  renderTable($('#ot-table'), [
    { label: 'Klasifikasi', fmt: (r) => { const m = OUTLET_SOURCE_META[r.source_type] ?? OUTLET_SOURCE_META.manual; return h('span', { class: `pill ${m.pill}` }, m.label); } },
    { label: 'ID CRM', key: 'external_id' },
    { label: 'Kode', key: 'code' },
    { label: 'Nama outlet', fmt: (r) => h('button', { class: 'link', onclick: () => openOutletDetail(r.id) }, r.name) },
    { label: 'Kota', fmt: (r) => r.city?.name ?? '–' },
    { label: 'Provinsi', key: 'province' },
    { label: 'Telepon', key: 'phone' },
    { label: 'Koordinat', fmt: (r) => (r.lat && r.long ? `${r.lat}, ${r.long}` : '–') },
    { label: 'Staf lokal', num: true, fmt: (r) => fmtNum(r.karyawan_count ?? 0) },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status_aktif ? 'status-up' : 'status-down'}` }, r.status_aktif ? 'aktif' : 'nonaktif') },
  ], list.data);
  renderPager($('#ot-pager'), list, (o) => { otState.offset = o; loadOutlets().catch(fail); });
  const unmatched = st.unmatchedCabang ?? [];
  $('#ot-unmatched-card').hidden = !unmatched.length;
  $('#ot-unmatched-summary').textContent = `Cabang karyawan belum ada di master Outlet (${fmtNum(unmatched.length)})`;
  renderTable($('#ot-unmatched-table'), [
    { label: 'Cabang (karyawan)', key: 'cabang' },
    { label: 'Jumlah karyawan', num: true, fmt: (r) => fmtNum(r.karyawan) },
  ], unmatched);
  await loadWebsiteOutlets();
}

async function openOutletDetail(id) {
  try {
    const { data: o } = await api('GET', `/api/data/outlets/${id}`);
    $('#ot-detail-title').textContent = o.name;
    const coord = o.lat && o.long ? `${o.lat}, ${o.long}` : '–';
    const tx = o.transactions_summary ?? { count: 0, total_nominal: 0, customers_count: 0, last_date: null };
    const cs = o.customer_services ?? [];
    const csTable = h('table');
    renderTable(csTable, [
      { label: 'ID', key: 'id', num: true },
      { label: 'Nama', key: 'name' },
      { label: 'Divisi', key: 'divisi' },
      { label: 'Jabatan', key: 'jabatan' },
    ], cs);
    $('#ot-detail-body').replaceChildren(
      h('div', { class: 'grid-3' },
        h('div', { class: 'stat' }, h('strong', {}, fmtNum(tx.count)), h('span', {}, 'Transaksi jual/beli')),
        h('div', { class: 'stat' }, h('strong', {}, fmtRpShort(tx.total_nominal)), h('span', {}, `Nominal (${tx.last_date ?? 'belum ada'})`)),
        h('div', { class: 'stat' }, h('strong', {}, fmtNum(o.karyawan_count ?? 0)), h('span', {}, `Staf aktif · ${fmtNum(tx.customers_count ?? 0)} nasabah`)),
      ),
      h('p', { class: 'muted' }, `ID CRM: ${o.external_id ?? '–'} · Kode: ${o.code ?? '–'} · REI ID: ${o.rei_branch_id ?? '–'} · Counter: ${o.counter_count ?? '–'} · Kota: ${o.city?.name ?? '–'} (${o.city?.id ?? '–'}) · Provinsi: ${o.province ?? '–'} · Telepon: ${o.phone ?? '–'} · Koordinat: ${coord}`),
      o.opening_hours || o.gold_price_per_gram || o.maps_url
        ? h('p', { class: 'muted' },
            `Jam buka: ${o.opening_hours ?? '–'}${o.opening_note ? ' (' + o.opening_note + ')' : ''} · Harga emas/g: ${o.gold_price_per_gram ? fmtRp(o.gold_price_per_gram) : '–'} · Sync Monitoring CS: ${fmtTime(o.moncs_synced_at)} `,
            o.maps_url && /^https:\/\//.test(o.maps_url)
              ? h('a', { href: o.maps_url, target: '_blank', rel: 'noopener noreferrer', class: 'link' }, 'Buka Google Maps')
              : null)
        : null,
      h('p', {}, o.address ?? 'Alamat belum diisi'),
      h('h3', {}, `Customer Services (Frontliner aktif: ${fmtNum(cs.length)})`),
      h('div', { class: 'table-wrap' }, csTable),
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            await api('PATCH', `/api/data/outlets/${o.id}`, { status_aktif: o.status_aktif ? 0 : 1 });
            toast(o.status_aktif ? 'Outlet dinonaktifkan' : 'Outlet diaktifkan');
            openOutletDetail(o.id);
            loadOutlets().catch(fail);
          },
        }, o.status_aktif ? 'Nonaktifkan' : 'Aktifkan'),
      ),
    );
    $('#ot-detail').hidden = false;
  } catch (err) { fail(err); }
}

/* ------------------------------------------------------------------ customer services */

const csState = { filters: { status_aktif: '1' }, offset: 0, limit: 25 };
const CS_ROLE_PILL = {
  cs: 'status-up',
  koordinator: 'status-warn',
  vice_head: 'status-warn',
  headstore: 'status-down',
  finance: 'status-up',
  checker: 'status-warn',
};
async function loadCustomerServices() {
  const [list, st, syncSt] = await Promise.all([
    api('GET', `/api/data/customer_services?${qs({ ...csState.filters, limit: csState.limit, offset: csState.offset })}`),
    api('GET', '/api/data/customer_services/stats'),
    api('GET', '/api/staff-cs/status'),
  ]);
  const errTxt = syncSt.lastError ? ` · Error: ${syncSt.lastError}` : '';
  $('#cs-sync-status').textContent = syncSt.configured
    ? `STAFF_API_KEY aktif (${syncSt.baseUrl}) · Status: ${syncSt.lastStatus} · Terakhir sync: ${fmtTime(syncSt.lastFinishedAt)}${errTxt}`
    : `STAFF_API_KEY belum diisi di .env server (${syncSt.baseUrl}) — gunakan "Sync dari Karyawan lokal" · Status: ${syncSt.lastStatus} · Terakhir sync: ${fmtTime(syncSt.lastFinishedAt)}${errTxt}`;
  $('#cs-sync-api').disabled = !syncSt.configured || syncSt.running;
  $('#cs-sync-local').disabled = syncSt.running;
  const br = st.byRole ?? {};
  const bra = st.byRoleAktif ?? {};
  const pickRole = (role) => () => {
    const form = $('#cs-filters');
    form.elements.role.value = csState.filters.role === role ? '' : role;
    csState.filters = formObj(form);
    csState.offset = 0;
    loadCustomerServices().catch(fail);
  };
  const roleCard = (role, label) => {
    const aktifCnt = bra[role] ?? 0;
    const totalCnt = br[role] ?? 0;
    const inactiveCnt = Math.max(0, totalCnt - aktifCnt);
    const subTxt = inactiveCnt > 0 ? `${label} (aktif · +${fmtNum(inactiveCnt)} nonaktif)` : `${label} (aktif)`;
    return h('button', {
      type: 'button',
      class: `card stat stat-btn${csState.filters.role === role ? ' active' : ''}`,
      onclick: pickRole(role),
    }, h('strong', {}, fmtNum(aktifCnt)), h('span', {}, subTxt));
  };
  $('#cs-kpis').replaceChildren(
    roleCard('cs', 'CS'),
    roleCard('koordinator', 'Koordinator'),
    roleCard('vice_head', 'Vice Head'),
    roleCard('headstore', 'Head Store'),
    roleCard('finance', 'Finance'),
    roleCard('checker', 'Checker'),
  );
  const nonaktifCount = Math.max(0, Number(st.total ?? 0) - Number(st.aktif ?? 0));
  $('#cs-total-badge').textContent = `Aktif: ${fmtNum(st.aktif)} baris${nonaktifCount > 0 ? ` (+${fmtNum(nonaktifCount)} nonaktif)` : ''}`;
  renderTable($('#cs-table'), [
    { label: 'NIP', key: 'nip' },
    { label: 'Nama', fmt: (r) => h('button', { class: 'link', onclick: () => openCustomerServiceDetail(r.id) }, r.name) },
    { label: 'Divisi', fmt: (r) => r.divisi ?? '–' },
    { label: 'Jabatan', fmt: (r) => r.jabatan_karyawan ?? r.jabatan ?? '–' },
    { label: 'Grade', fmt: (r) => r.grade ?? r.kategori_jabatan ?? '–' },
    { label: 'Cluster', fmt: (r) => (r.jabatan ? h('span', { class: `pill ${CS_ROLE_PILL[r.role] ?? ''}` }, r.jabatan) : (r.role ?? '–')) },
    { label: 'Cabang', fmt: (r) => r.cabang_toko ?? r.outlet?.name ?? '–' },
    { label: 'Perusahaan', fmt: (r) => r.perusahaan ?? '–' },
    { label: 'Provinsi', fmt: (r) => r.provinsi ?? '–' },
    { label: 'Status Kerja', fmt: (r) => r.status_kerja ?? '–' },
    { label: 'Tgl Masuk', fmt: (r) => r.tanggal_masuk ?? '–' },
    { label: 'Masa Kerja', fmt: (r) => r.masa_kerja ?? '–' },
    { label: 'Akhir Probation', fmt: (r) => r.tanggal_berakhir_probation || '–' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status_aktif ? 'status-up' : 'status-warn'}` }, r.status_aktif ? 'aktif' : 'nonaktif') },
  ], list.data);
  renderPager($('#cs-pager'), list, (o) => { csState.offset = o; loadCustomerServices().catch(fail); });
}

async function openCustomerServiceDetail(id) {
  try {
    const { data: c } = await api('GET', `/api/data/customer_services/${id}`);
    $('#cs-detail-title').textContent = c.name;
    $('#cs-detail-body').replaceChildren(
      h('p', { class: 'muted' }, `NIP: ${c.nip ?? '–'} · Jabatan: ${c.jabatan ?? '–'} · Role: ${c.role ?? '–'} · Status: ${c.status_aktif ? 'Aktif' : 'Nonaktif'}`),
      h('p', { class: 'muted' }, `Cabang: ${c.outlet?.name ?? '–'} (ID Outlet: ${c.outlet?.id ?? '–'}) · Email: ${c.email ?? '–'}`),
      h('p', { class: 'muted' }, `ID Ionbit: ${c.external_id ?? '–'} · MonCS Staff ID: ${c.moncs_staff_id ?? '–'} · Karyawan ID: ${c.karyawan_id ?? '–'}`),
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            await api('PATCH', `/api/data/customer_services/${c.id}`, { status_aktif: c.status_aktif ? 0 : 1 });
            toast(c.status_aktif ? 'CS dinonaktifkan' : 'CS diaktifkan');
            openCustomerServiceDetail(c.id);
            loadCustomerServices().catch(fail);
          },
        }, c.status_aktif ? 'Nonaktifkan' : 'Aktifkan'),
      ),
    );
    $('#cs-detail').hidden = false;
  } catch (err) { fail(err); }
}

/* ------------------------------------------------------------------ products */

const prState = { filters: {}, offset: 0, limit: 25 };
async function loadProducts() {
  const [list, st] = await Promise.all([
    api('GET', `/api/data/products?${qs({ ...prState.filters, limit: prState.limit, offset: prState.offset })}`),
    api('GET', '/api/data/products/stats'),
  ]);
  $('#pr-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total)), h('span', {}, 'Total produk')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.aktif)), h('span', {}, 'Produk aktif')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.outOfStock)), h('span', {}, 'Stok habis')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.categoryCount)), h('span', {}, 'Kategori')),
  );
  renderTable($('#pr-table'), [
    { label: 'ID Ionbit', key: 'external_id' },
    { label: 'Nama produk', fmt: (r) => h('button', { class: 'link', onclick: () => openProductDetail(r.id) }, r.name) },
    { label: 'SKU', key: 'sku' },
    { label: 'Kategori', fmt: (r) => r.category?.name ?? '–' },
    { label: 'Outlet', fmt: (r) => r.outlet?.name ?? '–' },
    { label: 'Stok', num: true, fmt: (r) => fmtNum(r.stocks) },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status_aktif ? 'status-up' : 'status-down'}` }, r.status_aktif ? 'aktif' : 'nonaktif') },
  ], list.data);
  renderPager($('#pr-pager'), list, (o) => { prState.offset = o; loadProducts().catch(fail); });
}

async function openProductDetail(id) {
  try {
    const { data: p } = await api('GET', `/api/data/products/${id}`);
    $('#pr-detail-title').textContent = p.name;
    $('#pr-detail-body').replaceChildren(
      h('p', { class: 'muted' }, `ID Ionbit: ${p.external_id ?? '–'} · SKU: ${p.sku ?? '–'} · Stok: ${fmtNum(p.stocks)} · Referral: ${p.referral_rate ?? '–'} · Points: ${p.points_rate ?? '–'}`),
      h('p', { class: 'muted' }, `Kategori: ${p.category?.name ?? '–'} (${p.category?.id ?? '–'}) · Outlet: ${p.outlet?.name ?? '–'} (${p.outlet?.id ?? '–'})`),
      h('p', {}, p.description ?? 'Tidak ada deskripsi'),
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            await api('PATCH', `/api/data/products/${p.id}`, { status_aktif: p.status_aktif ? 0 : 1 });
            toast(p.status_aktif ? 'Produk dinonaktifkan' : 'Produk diaktifkan');
            openProductDetail(p.id);
            loadProducts().catch(fail);
          },
        }, p.status_aktif ? 'Nonaktifkan' : 'Aktifkan'),
      ),
    );
    $('#pr-detail').hidden = false;
  } catch (err) { fail(err); }
}

/* ------------------------------------------------------------------ LMS */

const lmsTxState = { filters: {}, offset: 0, limit: 25 };
async function loadLmsTransactions() {
  const res = await api('GET', `/api/data/lms/transactions?${qs({ ...lmsTxState.filters, limit: lmsTxState.limit, offset: lmsTxState.offset })}`);
  renderTable($('#lms-tx-table'), [
    { label: 'Nota', key: 'transaction_code' },
    { label: 'Tanggal', key: 'date' },
    { label: 'CS', fmt: (r) => r.customer_service?.name ?? '–' },
    { label: 'Outlet', fmt: (r) => r.outlet?.name ?? '–' },
    { label: 'Customer', fmt: (r) => r.customer?.name ?? '–' },
    { label: 'HP', fmt: (r) => r.customer?.phone ?? '–' },
    { label: 'Nominal', num: true, fmt: (r) => (r.total_transaction ? fmtRp(r.total_transaction) : '–') },
    { label: 'App', fmt: (r) => (r.customer_download_app ? h('span', { class: 'pill status-up' }, 'ya') : h('span', { class: 'pill status-warn' }, 'tidak')) },
    { label: 'Review', fmt: (r) => (r.customer_review_google_maps ? h('span', { class: 'pill status-up' }, 'ya') : h('span', { class: 'pill status-warn' }, 'tidak')) },
    { label: 'Rating', num: true, fmt: (r) => r.cs_rating ?? '–' },
  ], res.data);
  renderPager($('#lms-tx-pager'), res, (o) => { lmsTxState.offset = o; loadLmsTransactions().catch(fail); });
}

async function loadLms() {
  const [st, dash, lb] = await Promise.all([
    api('GET', '/api/lms/status'),
    api('GET', '/api/data/lms/dashboard/statistics'),
    api('GET', '/api/data/lms/leaderboard'),
  ]);
  $('#lms-config-info').textContent = st.configured
    ? `Terkonfigurasi · ${st.baseUrl} · Transaksi LMS tersimpan: ${fmtNum(st.transactionsCount)}`
    : `IONBIT_API_KEY belum diisi di .env server (${st.baseUrl})`;
  $('#lms-sync-btn').disabled = !st.configured;

  const grid = dash?.data?.grid ?? {};
  $('#lms-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, grid.total_transaksi?.formatted_value ?? fmtNum(st.transactionsCount)), h('span', {}, grid.total_transaksi?.formatted_nominal ?? 'Total transaksi LMS')),
    h('div', { class: 'card stat' }, h('strong', {}, grid.rating?.formatted_value ?? '–'), h('span', {}, `Kepuasan ${grid.rating?.satisfaction_rate_pct ?? '–'}%`)),
    h('div', { class: 'card stat' }, h('strong', {}, grid.total_app_download?.formatted_value ?? '–'), h('span', {}, `Konversi ${grid.total_app_download?.conversion_rate_pct ?? '–'}%`)),
    h('div', { class: 'card stat' }, h('strong', {}, grid.google_review?.formatted_value ?? '–'), h('span', {}, `Konversi ${grid.google_review?.conversion_rate_pct ?? '–'}%`)),
  );
  renderTable($('#lms-leaderboard-table'), [
    { label: 'Rank', key: 'rank', num: true },
    { label: 'CS', key: 'cs_name' },
    { label: 'Outlet', fmt: (r) => r.outlet?.name ?? '–' },
    { label: 'Skor', fmt: (r) => h('span', { class: `pill ${r.score_badge === 'success' ? 'status-up' : r.score_badge === 'danger' ? 'status-down' : 'status-warn'}` }, r.final_score_formatted ?? r.final_score) },
    { label: 'Total tx', num: true, fmt: (r) => fmtNum(r.metrics?.total_tx) },
    { label: 'Download %', num: true, fmt: (r) => (r.metrics?.download_rate_pct !== undefined ? `${r.metrics.download_rate_pct}%` : '–') },
    { label: 'Review %', num: true, fmt: (r) => (r.metrics?.review_map_rate_pct !== undefined ? `${r.metrics.review_map_rate_pct}%` : '–') },
  ], Array.isArray(lb?.data) ? lb.data : []);
  renderTable($('#lms-snapshots-table'), [
    { label: 'Jenis snapshot', key: 'kind' },
    { label: 'Periode', key: 'range_key' },
    { label: 'Model', fmt: (r) => r.model_type || '–' },
    { label: 'Jumlah baris', num: true, fmt: (r) => fmtNum(r.row_count) },
    { label: 'Disinkronkan', fmt: (r) => fmtTime(r.synced_at) },
  ], st.snapshots ?? []);
  await loadLmsTransactions();
}

/* ------------------------------------------------------------------ monitoring CS */

const mcState = { filters: {}, offset: 0, limit: 25 };
const mgrState = { filters: {}, offset: 0, limit: 25 };
const mvState = { filters: {}, offset: 0, limit: 25 };
const mqcState = { filters: {}, offset: 0, limit: 25 };

async function runMoncsResourceSync(resource, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api('POST', '/api/moncs/sync', { resource });
    if (resource === 'branches') {
      toast(`Branches selesai: ${fmtNum(r.totalFetched)} ditarik (${fmtNum(r.inserted)} baru, ${fmtNum(r.updated)} diperbarui, ${fmtNum(r.linked)} ter-link)`);
    } else if (resource === 'customers') {
      toast(`Customers selesai: ${fmtNum(r.totalFetched)} ditarik (${fmtNum(r.inserted)} baru, ${fmtNum(r.updated)} diperbarui, ${fmtNum(r.matchedIonbit)} ter-link Ionbit)`);
    } else {
      toast(`${resource} selesai: ${fmtNum(r.totalFetched)} ditarik (${fmtNum(r.inserted)} baru, ${fmtNum(r.updated)} diperbarui)`);
    }
    await loadMoncs();
  } catch (err) {
    fail(err);
    await loadMoncs().catch(() => {});
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadMoncsCustomers() {
  const res = await api('GET', `/api/data/monitoring_cs/customers?${qs({ ...mcState.filters, limit: mcState.limit, offset: mcState.offset })}`);
  renderTable($('#mc-table'), [
    { label: 'NIK', key: 'nik' },
    { label: 'Nama', fmt: (r) => h('button', { class: 'link', onclick: () => openMoncsCustomerDetail(r.nik_idx) }, r.name) },
    { label: 'No. HP', key: 'phone' },
    { label: 'Verifikasi', fmt: (r) => h('span', { class: `pill ${r.identity_verified ? 'status-up' : 'status-warn'}` }, r.identity_verified ? 'verified' : 'belum') },
    { label: 'Kunjungan', num: true, fmt: (r) => fmtNum(r.stats?.visit_count ?? 0) },
    { label: 'Nilai jual', num: true, fmt: (r) => fmtRpShort(r.stats?.sold_value ?? 0) },
    { label: 'Nilai beli', num: true, fmt: (r) => fmtRpShort(r.stats?.bought_value ?? 0) },
    { label: 'Ulasan', fmt: (r) => h('span', { class: `pill ${r.review?.google_reviewed ? 'status-up' : 'status-warn'}` }, r.review?.google_reviewed ? 'sudah' : 'belum') },
    { label: 'Ionbit ID', fmt: (r) => (r.transaction_user_id ? `#${r.transaction_user_id}` : '–') },
    { label: 'Terakhir', fmt: (r) => fmtTime(r.last_visit_at) },
  ], res.data);
  renderPager($('#mc-pager'), res, (o) => { mcState.offset = o; loadMoncsCustomers().catch(fail); });
}

async function openMoncsCustomerDetail(nikIdx) {
  try {
    const reveal = mcState.filters.include_sensitive === '1' ? '?include_sensitive=1' : '';
    const { data: c } = await api('GET', `/api/data/monitoring_cs/customers/${nikIdx}${reveal}`);
    $('#mc-detail-title').textContent = c.name;
    const st = c.stats ?? {};
    const cancel = c.last_cancellation && c.last_cancellation.reason_code !== 'salah_input' ? c.last_cancellation : null;
    const branches = (c.branches_visited ?? []).map((b) => b.name || b.code).filter(Boolean).join(', ') || '–';
    $('#mc-detail-body').replaceChildren(
      h('div', { class: 'grid-4' },
        h('div', { class: 'stat' }, h('strong', {}, fmtNum(st.visit_count ?? 0)), h('span', {}, 'Total kunjungan')),
        h('div', { class: 'stat' }, h('strong', {}, fmtRpShort(st.sold_value ?? 0)), h('span', {}, `Jual ke toko (${fmtNum(st.sold_count ?? 0)}x)`)),
        h('div', { class: 'stat' }, h('strong', {}, fmtRpShort(st.bought_value ?? 0)), h('span', {}, `Beli dari toko (${fmtNum(st.bought_count ?? 0)}x)`)),
        h('div', { class: 'stat' }, h('strong', {}, st.average_rating ?? '–'), h('span', {}, `Rating (${fmtNum(st.rating_count ?? 0)} ulasan)`)),
      ),
      h('p', { class: 'muted' }, `NIK: ${c.nik ?? '–'} (${c.id_type ?? '–'}) · HP: ${c.phone ?? '–'} · Tgl lahir: ${c.birth_date ?? 'tersimpan terenkripsi'} · Sumber akuisisi: ${c.acquisition_source ?? '–'} · Ionbit ID: ${c.transaction_user_id ? '#' + c.transaction_user_id : 'belum tertaut'}`),
      h('p', { class: 'muted' }, `Alamat: ${c.address ?? 'tersimpan terenkripsi / kosong'}`),
      h('p', { class: 'muted' }, `Cabang pernah dikunjungi: ${branches}`),
      cancel ? h('p', {}, `Pembatalan terakhir: ${cancel.reason ?? cancel.cancel_reason ?? cancel.reason_code ?? '–'} (${fmtTime(cancel.at)})`) : null,
    );
    $('#mc-detail').hidden = false;
  } catch (err) { fail(err); }
}

async function loadMoncsReviews() {
  const [res, st] = await Promise.all([
    api('GET', `/api/data/monitoring_cs/google-reviews?${qs({ ...mgrState.filters, limit: mgrState.limit, offset: mgrState.offset })}`),
    api('GET', '/api/data/monitoring_cs/google-reviews/stats'),
  ]);
  $('#mgr-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total)), h('span', {}, 'Total data ulasan')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.sudah)), h('span', {}, 'Sudah mengulas')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.diminta)), h('span', {}, 'Diminta')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.belum)), h('span', {}, 'Belum mengulas')),
  );
  renderTable($('#mgr-table'), [
    { label: 'NIK', key: 'nik' },
    { label: 'Nama', key: 'name' },
    { label: 'No. HP', key: 'phone' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status === 'sudah' ? 'status-up' : r.status === 'diminta' ? 'status-warn' : 'status-down'}` }, r.status) },
    { label: 'Sumber', fmt: (r) => r.known_from ?? '–' },
    { label: 'Cabang', fmt: (r) => r.reviewed_visit?.branch?.name ?? r.last_branch?.name ?? '–' },
    { label: 'Ionbit ID', fmt: (r) => (r.ionbit_customer_id ? `#${r.ionbit_customer_id}` : '–') },
    { label: 'Bukti', fmt: (r) => (r.proof_url && /^https:\/\//.test(r.proof_url) ? h('a', { href: r.proof_url, target: '_blank', rel: 'noopener noreferrer', class: 'link' }, 'Lihat bukti') : '–') },
    { label: 'Terakhir', fmt: (r) => fmtTime(r.reviewed_at ?? r.last_visit_at) },
  ], res.data);
  renderPager($('#mgr-pager'), res, (o) => { mgrState.offset = o; loadMoncsReviews().catch(fail); });
}

const MV_STATUS_LABEL = {
  lunas: 'Lunas',
  dicek: 'Dicek',
  batal: 'Batal',
  menunggu_pembayaran: 'Menunggu pembayaran',
  dibayar: 'Dibayar',
  aktif: 'Aktif',
  tidak_diketahui: 'Tidak diketahui',
};

function mvStatusPillClass(r) {
  if (r.invalidation) return 'status-down';
  const s = String(r.status ?? '').toLowerCase();
  if (s === 'lunas' || s === 'dibayar') return 'status-up';
  if (s === 'batal') return 'status-down';
  if (s === 'dicek' || s === 'menunggu_pembayaran' || s === 'aktif') return 'status-warn';
  if (r.outcome === 'sold') return 'status-up';
  if (r.outcome?.startsWith('cancelled')) return 'status-down';
  return 'status-warn';
}

async function loadMoncsVisits() {
  const [res, st] = await Promise.all([
    api('GET', `/api/data/monitoring_cs/visits?${qs({ ...mvState.filters, limit: mvState.limit, offset: mvState.offset })}`),
    api('GET', '/api/data/monitoring_cs/visits/stats'),
  ]);
  const activeStatus = String(mvState.filters.status ?? '').toLowerCase();
  const pickStatus = (statusVal) => () => {
    const form = $('#mv-filters');
    form.elements.status.value = statusVal && activeStatus === statusVal ? '' : statusVal;
    mvState.filters = formObj(form);
    mvState.offset = 0;
    loadMoncsVisits().catch(fail);
  };
  $('#mv-kpis').replaceChildren(
    h('button', { type: 'button', class: `card stat stat-btn${!activeStatus ? ' active' : ''}`, onclick: pickStatus('') },
      h('strong', {}, fmtNum(st.total)),
      h('span', {}, `Total kunjungan (${fmtNum(st.invalidated)} diinvalidasi)`),
    ),
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(st.jual_total_nominal)), h('span', {}, `Jual ke toko (${fmtNum(st.jual_count)}x)`)),
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(st.beli_total_nominal)), h('span', {}, `Beli dari toko (${fmtNum(st.beli_count)}x)`)),
  );
  const statusCard = (key, count, label, extraCls) => h('button', {
    type: 'button',
    class: `card stat stat-btn ${extraCls}${activeStatus === key ? ' active' : ''}`,
    onclick: pickStatus(key),
  }, h('strong', {}, fmtNum(count ?? 0)), h('span', {}, label));
  $('#mv-status-kpis').replaceChildren(
    statusCard('lunas', st.lunas_count, 'Lunas', 'is-lunas'),
    statusCard('dicek', st.dicek_count, 'Dicek', 'is-dicek'),
    statusCard('batal', st.batal_count, 'Batal', 'is-batal'),
  );
  const known = new Set(['lunas', 'dicek', 'batal']);
  const otherStatuses = (st.byStatus ?? []).filter((x) => !known.has(x.status) && Number(x.count) > 0);
  const otherWrap = $('#mv-status-other');
  if (otherStatuses.length) {
    otherWrap.hidden = false;
    otherWrap.replaceChildren(
      h('span', { class: 'muted' }, 'Status lainnya:'),
      ...otherStatuses.map((x) => h('button', {
        type: 'button',
        class: `status-chip${activeStatus === x.status ? ' active' : ''}`,
        onclick: pickStatus(x.status),
      }, `${MV_STATUS_LABEL[x.status] ?? x.status}: ${fmtNum(x.count)}`)),
    );
  } else {
    otherWrap.hidden = true;
    otherWrap.replaceChildren();
  }
  renderTable($('#mv-table'), [
    { label: 'Nota', fmt: (r) => h('button', { class: 'link', onclick: () => openMoncsVisitDetail(r.id) }, r.number ?? r.id.slice(0, 8)) },
    { label: 'Cabang', fmt: (r) => r.branch?.code ?? r.branch?.name ?? '–' },
    { label: 'Pelanggan', fmt: (r) => r.customer_name ?? r.customer_nik ?? '–' },
    { label: 'Jenis', fmt: (r) => r.transaction_type ?? '–' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${mvStatusPillClass(r)}` }, r.invalidation ? 'diinvalidasi' : (r.status ?? r.outcome ?? '–')) },
    { label: 'Nota total', num: true, fmt: (r) => (r.nota_total ? fmtRp(r.nota_total) : '–') },
    { label: 'Rating', num: true, fmt: (r) => r.rating ?? '–' },
    { label: 'Waktu', fmt: (r) => fmtTime(r.created_at) },
  ], res.data);
  renderPager($('#mv-pager'), res, (o) => { mvState.offset = o; loadMoncsVisits().catch(fail); });
  const reasons = st.topCancellationReasons ?? [];
  $('#mv-reasons-card').hidden = !reasons.length;
  renderBars($('#mv-reasons'), reasons.map((x) => ({ label: x.reason, value: x.count })));
}

async function openMoncsVisitDetail(id) {
  try {
    const { data: v } = await api('GET', `/api/data/monitoring_cs/visits/${encodeURIComponent(id)}`);
    $('#mv-detail-title').textContent = `${v.number ?? v.id} — ${v.transaction_type_label ?? v.transaction_type ?? ''}`;
    const safeLink = (url, label) => (url && /^https:\/\//.test(url) ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'link' }, label) : null);
    const items = v.items ?? [];
    const bars = v.purchased_bars ?? [];
    const docs = v.documents ?? [];
    const itemsTable = h('table');
    renderTable(itemsTable, [
      { label: 'No', key: 'no', num: true },
      { label: 'Jenis', key: 'type' },
      { label: 'Nama', key: 'name' },
      { label: 'Bersih (g)', num: true, fmt: (i) => i.final?.net_weight_g ?? '–' },
      { label: 'Kadar Au%', num: true, fmt: (i) => i.final?.purity_au_pct ?? '–' },
      { label: 'Karat', num: true, fmt: (i) => i.final?.karat ?? '–' },
      { label: 'Sumber kadar', fmt: (i) => i.final?.purity_source ?? '–' },
      { label: 'Nilai', num: true, fmt: (i) => (i.final?.value ? fmtRp(i.final.value) : '–') },
    ], items);
    const barsTable = h('table');
    renderTable(barsTable, [
      { label: 'Jenis / Brand', key: 'gold_type' },
      { label: 'Nama', key: 'name' },
      { label: 'Gram', num: true, key: 'weight_g' },
      { label: 'Serial', key: 'serial_number' },
      { label: 'Harga', num: true, fmt: (b) => (b.price ? fmtRp(b.price) : '–') },
    ], bars);
    $('#mv-detail-body').replaceChildren(
      v.invalidation ? h('p', { class: 'error' }, `DIINVALIDASI: ${v.invalidation.reason ?? '–'} (${v.invalidation.by_name ?? '–'}, ${fmtTime(v.invalidation.at)})`) : null,
      v.cancellation ? h('p', { class: 'error' }, `BATAL (${v.cancellation.by ?? '–'}): ${v.cancellation.reason ?? v.cancel_reason ?? '–'}${v.cancellation.note ? ' — ' + v.cancellation.note : ''}`) : null,
      h('p', { class: 'muted' }, `Cabang: ${v.branch?.name ?? '–'} · Counter: ${v.counter?.name ?? '–'} · CS: ${v.staff?.name ?? '–'} · Status: ${v.status_label ?? v.status ?? '–'} · Pembayaran: ${v.payment?.method ?? '–'}${v.payout ? ` · Payout: ${v.payout.bank} ****${v.payout.account_last4}` : ''}`),
      h('p', { class: 'muted' }, `Nota total: ${v.nota_total ? fmtRp(v.nota_total) : '–'} · Rating: ${v.rating ?? '–'}${v.rating_comment ? ` ("${v.rating_comment}")` : ''} · Google Review: ${v.google_review?.status_label ?? v.google_review?.status ?? '–'}`),
      h('div', { class: 'actions' },
        safeLink(v.nota_url, 'Buka Nota'),
        safeLink(v.check_result_url, 'Hasil Cek Emas'),
        ...docs.map((d) => safeLink(d.url, `${d.title ?? d.kind}`)),
      ),
      items.length ? h('h3', {}, `Item Emas (${fmtNum(items.length)})`) : null,
      items.length ? h('div', { class: 'table-wrap' }, itemsTable) : null,
      bars.length ? h('h3', {}, `Logam Mulia Dibeli (${fmtNum(bars.length)})`) : null,
      bars.length ? h('div', { class: 'table-wrap' }, barsTable) : null,
    );
    $('#mv-detail').hidden = false;
  } catch (err) { fail(err); }
}

async function loadMoncsQueueCalls() {
  const [res, st] = await Promise.all([
    api('GET', `/api/data/monitoring_cs/queue-calls?${qs({ ...mqcState.filters, limit: mqcState.limit, offset: mqcState.offset })}`),
    api('GET', '/api/data/monitoring_cs/queue-calls/stats'),
  ]);
  $('#mqc-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total)), h('span', {}, 'Total panggilan')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.served)), h('span', {}, 'Dilayani (served)')),
    h('div', { class: 'card stat' }, h('strong', {}, st.avg_wait_seconds !== null && st.avg_wait_seconds !== undefined ? `${st.avg_wait_seconds} dtk` : '–'), h('span', {}, 'Rata-rata tunggu')),
    h('div', { class: 'card stat' }, h('strong', {}, `${fmtNum(st.cancelled)} / ${fmtNum(st.superseded)}`), h('span', {}, 'Batal / Diganti')),
  );
  renderTable($('#mqc-table'), [
    { label: 'Tiket', key: 'ticket' },
    { label: 'Cabang', fmt: (r) => r.branch?.code ?? r.branch?.name ?? '–' },
    { label: 'Layanan', fmt: (r) => r.service ?? r.service_type ?? '–' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status === 'served' ? 'status-up' : r.status === 'called' ? 'status-warn' : 'status-down'}` }, r.status ?? '–') },
    { label: 'Recalls', num: true, key: 'recalls' },
    { label: 'Tunggu (dtk)', num: true, fmt: (r) => r.call_to_service_seconds ?? '–' },
    { label: 'CS', fmt: (r) => r.staff?.name ?? '–' },
    { label: 'Nota', fmt: (r) => r.visit?.number ?? '–' },
    { label: 'Dipanggil', fmt: (r) => fmtTime(r.called_at) },
  ], res.data);
  renderPager($('#mqc-pager'), res, (o) => { mqcState.offset = o; loadMoncsQueueCalls().catch(fail); });
}

async function loadCutoffs() {
  const { data } = await api('GET', '/api/moncs/cutoffs');
  renderTable($('#cutoff-table'), [
    { label: 'CRM Outlet ID', key: 'crm_outlet_id' },
    { label: 'Mulai Monitoring CS (UTC)', key: 'moncs_started_at' },
    { label: 'Catatan', key: 'note' },
    { label: 'Diperbarui', fmt: (r) => fmtTime(r.updated_at) },
    {
      label: '',
      fmt: (r) => h('button', {
        class: 'btn small danger',
        type: 'button',
        onclick: async () => {
          if (!confirm(`Hapus cutoff untuk outlet ${r.crm_outlet_id}?`)) return;
          await api('DELETE', `/api/moncs/cutoffs/${encodeURIComponent(r.crm_outlet_id)}`).catch(fail);
          toast('Cutoff dihapus');
          loadCutoffs().catch(fail);
        },
      }, 'Hapus'),
    },
  ], data);
}

async function loadCombinedAnalytics() {
  const { totals, branches } = await api('GET', '/api/data/monitoring_cs/analytics/combined');
  $('#comb-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(totals.ionbit_jual_nominal)), h('span', {}, 'Ionbit jual')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(totals.moncs_jual_nominal)), h('span', {}, 'Monitoring CS jual')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(totals.total_jual_nominal)), h('span', {}, `Total jual (${fmtNum(totals.total_jual_count)}x)`)),
    h('div', { class: 'card stat' }, h('strong', {}, fmtRpShort(totals.total_beli_nominal)), h('span', {}, `Total beli (${fmtNum(totals.total_beli_count)}x)`)),
  );
  renderTable($('#comb-table'), [
    { label: 'Cabang', key: 'name' },
    { label: 'Cutoff', fmt: (r) => (r.cutoff_at ? r.cutoff_at.slice(0, 10) : 'belum') },
    { label: 'Ionbit jual', num: true, fmt: (r) => fmtRpShort(r.ionbit_jual_nominal) },
    { label: 'MonCS jual', num: true, fmt: (r) => fmtRpShort(r.moncs_jual_nominal) },
    { label: 'Total jual', num: true, fmt: (r) => fmtRpShort(r.total_jual_nominal) },
    { label: 'Total beli', num: true, fmt: (r) => fmtRpShort(r.total_beli_nominal) },
  ], branches);
}

async function loadMoncs() {
  const st = await api('GET', '/api/moncs/status');
  $('#moncs-config-info').textContent = st.configured
    ? `Terkonfigurasi · ${st.baseUrl} · Auto-sync: ${st.syncEnabled ? 'aktif' : 'manual'}`
    : `MONITORING_CS_API_KEY belum diisi di .env server (${st.baseUrl})`;
  $('#moncs-sync-branches').disabled = !st.configured;
  $('#moncs-test').disabled = !st.configured;
  renderTable($('#moncs-status-table'), [
    { label: 'Resource', key: 'resource' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.last_status === 'ok' ? 'status-up' : r.last_status === 'error' ? 'status-down' : 'status-warn'}` }, r.implemented ? r.last_status : 'n/a') },
    { label: 'Baris terakhir', num: true, fmt: (r) => fmtNum(r.last_count) },
    { label: 'Total tersinkron', num: true, fmt: (r) => fmtNum(r.total_synced) },
    { label: 'Next updated_since', fmt: (r) => r.next_updated_since ?? '–' },
    { label: 'Selesai terakhir', fmt: (r) => fmtTime(r.last_finished_at) },
    { label: 'Error terakhir', key: 'last_error', wrap: true },
    {
      label: 'Aksi',
      fmt: (r) => (!r.implemented ? '–' : h('div', { class: 'actions' },
        h('button', { class: 'btn small primary', type: 'button', disabled: !st.configured || r.running, onclick: (e) => runMoncsResourceSync(r.resource, e.target) }, 'Sync'),
        r.next_updated_since ? h('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            if (!confirm(`Reset cursor "${r.resource}"? Tarikan berikutnya akan membaca ulang dari awal (tetap aman/upsert).`)) return;
            await api('POST', '/api/moncs/reset-cursor', { resource: r.resource }).catch(fail);
            toast(`Cursor ${r.resource} direset`);
            loadMoncs().catch(fail);
          },
        }, 'Reset') : null,
      )),
    },
  ], st.resources);
  await Promise.all([loadMoncsCustomers(), loadMoncsReviews(), loadMoncsVisits(), loadMoncsQueueCalls(), loadCutoffs(), loadCombinedAnalytics()]);
}

/* ------------------------------------------------------------------ access */

async function loadAccess() {
  const [keys, users] = await Promise.all([api('GET', '/api/keys'), api('GET', '/api/users')]);
  renderTable($('#keys-table'), [
    { label: 'Key ID', key: 'key_id' },
    { label: 'Label', key: 'label' },
    { label: 'Cabang', fmt: (r) => r.cabang_toko ?? 'semua' },
    { label: 'Cakupan', fmt: (r) => r.scopes.join(', ') },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status === 'active' ? 'status-up' : 'status-down'}` }, r.status) },
    { label: 'Dibuat', fmt: (r) => fmtTime(r.created_at) },
    { label: 'Terakhir dipakai', fmt: (r) => fmtTime(r.last_used_at) },
    { label: '', fmt: (r) => (r.status === 'active' ? h('button', { class: 'btn small danger', onclick: () => revokeKey(r) }, 'Cabut') : '') },
  ], keys.data);
  renderTable($('#users-table'), [
    { label: 'Username', key: 'username' },
    { label: 'Peran', key: 'role' },
    { label: 'Cakupan', fmt: (r) => r.scopes.join(', ') },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.disabled ? 'status-down' : 'status-up'}` }, r.disabled ? 'nonaktif' : 'aktif') },
    { label: 'Login terakhir', fmt: (r) => fmtTime(r.last_login_at) },
    { label: '', fmt: (r) => h('button', { class: 'btn small', onclick: () => toggleUser(r) }, r.disabled ? 'Aktifkan' : 'Nonaktifkan') },
  ], users.data);
}
async function revokeKey(r) {
  if (!confirm(`Cabut API key "${r.label}" (${r.key_id})? Aplikasi yang memakainya akan langsung ditolak.`)) return;
  await api('POST', `/api/keys/${r.id}/revoke`).catch(fail);
  toast('API key dicabut');
  loadAccess().catch(fail);
}
async function toggleUser(r) {
  await api('POST', `/api/users/${r.id}/${r.disabled ? 'enable' : 'disable'}`).catch(fail);
  loadAccess().catch(fail);
}

/* ------------------------------------------------------------------ audit */

async function loadAudit() {
  const f = formObj($('#audit-filters'));
  const { data } = await api('GET', `/api/audit?${qs({ ...f, limit: 300 })}`);
  renderTable($('#audit-table'), [
    { label: 'Waktu', fmt: (r) => fmtTime(r.ts) },
    { label: 'Kategori', key: 'category' },
    { label: 'Aktor', key: 'actor' },
    { label: 'IP', key: 'ip' },
    { label: 'Data', key: 'cluster' },
    { label: 'Metode', key: 'method' },
    { label: 'Path / aksi', key: 'path' },
    { label: 'Status', fmt: (r) => (r.status ? h('span', { class: r.status >= 400 ? 'code-err' : 'code-ok' }, r.status) : '–') },
    { label: 'Latensi', num: true, fmt: (r) => (r.latency_ms !== null ? `${r.latency_ms} ms` : '–') },
    { label: 'Detail', key: 'detail', wrap: true },
  ], data);
}

/* ------------------------------------------------------------------ navigation & wiring */

const fail = (err) => toast(err.message, true);
const loaders = {
  overview: async () => {}, policies: () => loadPolicies(true), karyawan: loadKaryawan,
  transactions: loadTransactions, outlets: loadOutlets, cs: loadCustomerServices, products: loadProducts, lms: loadLms, moncs: loadMoncs, wilayah: async () => { if (latestAnalytics) renderAnalytics(latestAnalytics); else renderAnalytics(await api('GET', '/api/analytics')); },
  import: async () => { await refreshClear(); }, nasabah: loadNasabah, access: loadAccess, logs: async () => { renderLive(); await loadAudit(); },
};

function showTab(name) {
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('[data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== name));
  history.replaceState(null, '', `#${name}`);
  loaders[name]?.().catch(fail);
  if (name === 'overview') charts.forEach((c) => c.draw());
}

function bindForms() {
  bindImport();
  bindExport();
  bindClear();
  $('#ns-filters').addEventListener('submit', (e) => { e.preventDefault(); nsState.filters = formObj(e.target); nsState.offset = 0; loadNasabah().catch(fail); });
  $('#ns-group').addEventListener('change', () => loadNasabah().catch(fail));
  $('#ns-import').addEventListener('click', () => showTab('import'));
  $('#icust-sync-new').addEventListener('click', async () => {
    const btn = $('#icust-sync-new');
    btn.disabled = true;
    icustLastRefreshPage = 0;
    renderIcustProgress({ state: 'running', mode: 'auto', pagesDone: 0, pagesTarget: 5, elapsedMs: 0 }, true);
    startIcustPolling();
    try {
      const out = await api('POST', '/api/ionbit-customers/sync', { mode: 'auto', maxPages: 5 });
      toast(`Sync nasabah selesai: +${fmtNum(out.inserted)} baru, ${fmtNum(out.updated)} diperbarui, ${fmtNum(out.existing)} sudah ada.`);
      await loadNasabah();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#icust-auto-btn').addEventListener('click', async () => {
    const btn = $('#icust-auto-btn');
    const isActive = btn.textContent.includes('Hentikan');
    btn.disabled = true;
    try {
      if (isActive) {
        await api('POST', '/api/ionbit-customers/auto-backfill/stop', {});
        toast('Backfill nasabah dihentikan aman — cursor tersimpan.');
      } else {
        await api('POST', '/api/ionbit-customers/auto-backfill/start', { maxPages: 50, delayMs: 250, restMs: 10000 });
        icustLastRefreshPage = 0;
        toast('Backfill nasabah Ionbit aktif (50 hal./batch, istirahat 10 dtk).');
        startIcustPolling();
      }
      await loadIonbitCustomersStatus();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#icust-reset-cursor').addEventListener('click', async () => {
    if (!confirm('Reset cursor backfill nasabah Ionbit? Backfill berikutnya akan mulai ulang dari halaman 1 (aman/dedup by no. HP).')) return;
    try {
      await api('POST', '/api/ionbit-customers/reset-cursor', {});
      toast('Cursor backfill nasabah direset');
      await loadIonbitCustomersStatus();
    } catch (err) { fail(err); }
  });
  $('#ot-filters').addEventListener('submit', (e) => { e.preventDefault(); otState.filters = formObj(e.target); otState.offset = 0; loadOutlets().catch(fail); });
  $('#wot-filters').addEventListener('submit', (e) => { e.preventDefault(); wotState.filters = formObj(e.target); wotState.offset = 0; loadWebsiteOutlets().catch(fail); });
  $('#wot-preview-btn').addEventListener('click', runWebsiteOutletsPreview);
  $('#wot-sync-btn').addEventListener('click', runWebsiteOutletsSync);
  $('#wot-preview-commit').addEventListener('click', runWebsiteOutletsSync);
  $('#wot-preview-close').addEventListener('click', () => { $('#wot-preview-box').hidden = true; });
  $('#ot-class-reset').addEventListener('click', () => {
    const form = $('#ot-filters');
    form.elements.source_type.value = '';
    otState.filters = formObj(form);
    otState.offset = 0;
    loadOutlets().catch(fail);
  });
  $('#ot-import').addEventListener('click', () => {
    $('#api-form').elements.target.value = 'outlets';
    showTab('import');
  });
  $('#ot-detail-close').addEventListener('click', () => { $('#ot-detail').hidden = true; });
  $('#ot-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/data/outlets', formObj(e.target));
      e.target.reset();
      toast('Outlet ditambahkan');
      await loadOutlets();
    } catch (err) { fail(err); }
  });
  const applyCsFilters = () => { csState.filters = formObj($('#cs-filters')); csState.offset = 0; loadCustomerServices().catch(fail); };
  $('#cs-filters').addEventListener('submit', (e) => { e.preventDefault(); applyCsFilters(); });
  $('#cs-filters').elements.role.addEventListener('change', applyCsFilters);
  $('#cs-filters').elements.status_aktif.addEventListener('change', applyCsFilters);
  $('#cs-sync-api').addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      const out = await api('POST', '/api/staff-cs/sync', {});
      const offTxt = out.deactivated ? `, ${fmtNum(out.deactivated)} dinonaktifkan` : '';
      toast(`Sync API Staff selesai: ${fmtNum(out.totalFrontliner)} baris (CS ${out.byRole.cs}, Koord ${out.byRole.koordinator}, Vice ${out.byRole.vice_head}, Head ${out.byRole.headstore}, Finance ${out.byRole.finance}, Checker ${out.byRole.checker}${offTxt})`);
      await loadCustomerServices();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#cs-sync-local').addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      const out = await api('POST', '/api/staff-cs/sync-local', {});
      const offTxt = out.deactivated ? `, ${fmtNum(out.deactivated)} dinonaktifkan` : '';
      toast(`Sync dari Karyawan lokal selesai: ${fmtNum(out.totalFrontliner)} baris (CS ${out.byRole.cs}, Koord ${out.byRole.koordinator}, Vice ${out.byRole.vice_head}, Head ${out.byRole.headstore}, Finance ${out.byRole.finance}, Checker ${out.byRole.checker}${offTxt})`);
      await loadCustomerServices();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#cs-prune-ionbit').addEventListener('click', async (e) => {
    if (!confirm('Hapus seluruh data CS lama dari Ionbit (yang tanpa NIP dan tanpa tautan Monitoring CS)?')) return;
    const btn = e.target;
    btn.disabled = true;
    try {
      const out = await api('POST', '/api/staff-cs/prune-ionbit', {});
      toast(`${fmtNum(out.deleted)} CS Ionbit lama dihapus · tersisa ${fmtNum(out.remaining)}`);
      await loadCustomerServices();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#cs-import').addEventListener('click', () => {
    $('#api-form').elements.target.value = 'customer_services';
    showTab('import');
  });
  $('#cs-detail-close').addEventListener('click', () => { $('#cs-detail').hidden = true; });
  $('#cs-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/data/customer_services', formObj(e.target));
      e.target.reset();
      toast('Customer Service ditambahkan');
      await loadCustomerServices();
    } catch (err) { fail(err); }
  });
  $('#pr-filters').addEventListener('submit', (e) => { e.preventDefault(); prState.filters = formObj(e.target); prState.offset = 0; loadProducts().catch(fail); });
  $('#pr-import').addEventListener('click', () => {
    $('#api-form').elements.target.value = 'products';
    showTab('import');
  });
  $('#pr-detail-close').addEventListener('click', () => { $('#pr-detail').hidden = true; });
  $('#pr-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/data/products', formObj(e.target));
      e.target.reset();
      toast('Produk ditambahkan');
      await loadProducts();
    } catch (err) { fail(err); }
  });
  $('#lms-sync-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#lms-sync-btn');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/lms/sync', formObj(e.target));
      toast(r.kind === 'all' ? 'Semua data LMS berhasil disinkronkan' : `LMS ${r.kind} selesai (${fmtNum(r.row_count ?? r.totalFetched ?? 0)} baris)`);
      await loadLms();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#lms-tx-filters').addEventListener('submit', (e) => { e.preventDefault(); lmsTxState.filters = formObj(e.target); lmsTxState.offset = 0; loadLmsTransactions().catch(fail); });
  $('#moncs-test').addEventListener('click', async () => {
    const out = $('#moncs-test-result');
    out.textContent = 'Menguji koneksi…';
    try {
      const r = await api('GET', '/api/moncs/test');
      out.textContent = `Terhubung! API v${r.api_version ?? '?'} · Key: ${r.key?.name ?? '–'} · All branches: ${r.scope?.all_branches ? 'ya' : 'tidak'} · Rate limit: ${r.rate_limit_per_minute ?? '?'}/mnt · Server: ${r.server_time ?? '–'}`;
    } catch (err) {
      out.textContent = `Gagal: ${err.message}`;
      fail(err);
    }
  });
  $('#moncs-sync-branches').addEventListener('click', (e) => runMoncsResourceSync('branches', e.target));
  $('#mc-filters').addEventListener('submit', (e) => { e.preventDefault(); mcState.filters = formObj(e.target); mcState.offset = 0; loadMoncsCustomers().catch(fail); });
  $('#mc-detail-close').addEventListener('click', () => { $('#mc-detail').hidden = true; });
  $('#mgr-filters').addEventListener('submit', (e) => { e.preventDefault(); mgrState.filters = formObj(e.target); mgrState.offset = 0; loadMoncsReviews().catch(fail); });
  const applyMvFilters = () => { mvState.filters = formObj($('#mv-filters')); mvState.offset = 0; loadMoncsVisits().catch(fail); };
  $('#mv-filters').addEventListener('submit', (e) => { e.preventDefault(); applyMvFilters(); });
  $('#mv-filters').elements.type.addEventListener('change', applyMvFilters);
  $('#mv-filters').elements.status.addEventListener('change', applyMvFilters);
  $('#mv-filters').elements.outcome.addEventListener('change', applyMvFilters);
  $('#mv-filters').elements.exclude_invalidated.addEventListener('change', applyMvFilters);
  $('#mv-detail-close').addEventListener('click', () => { $('#mv-detail').hidden = true; });
  $('#mqc-filters').addEventListener('submit', (e) => { e.preventDefault(); mqcState.filters = formObj(e.target); mqcState.offset = 0; loadMoncsQueueCalls().catch(fail); });
  $('#cutoff-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/moncs/cutoffs', formObj(e.target));
      e.target.reset();
      toast('Cutoff cabang disimpan');
      await loadCutoffs();
    } catch (err) { fail(err); }
  });
  $('#nav').addEventListener('click', (e) => { const tab = e.target.closest('[data-tab]')?.dataset.tab; if (tab) showTab(tab); });
  $('#logout').addEventListener('click', async () => { await api('POST', '/api/logout').catch(() => {}); es?.close(); showLogin(); });

  $('#policy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      currentPolicies = await api('PUT', '/api/policies', readPolicyForm());
      fillPolicyForm(currentPolicies);
      toast(`Kebijakan v${currentPolicies.version} disimpan & diterapkan`);
    } catch (err) { fail(err); }
  });
  $('#policy-reload').addEventListener('click', () => loadPolicies(true).catch(fail));

  const applyKrFilters = () => { krState.filters = formObj($('#kr-filters')); krState.offset = 0; loadKaryawan().catch(fail); };
  $('#kr-filters').addEventListener('submit', (e) => { e.preventDefault(); applyKrFilters(); });
  $('#kr-filters').elements.status_aktif.addEventListener('change', applyKrFilters);
  $('#kr-group').addEventListener('change', () => loadKaryawan().catch(fail));
  const applyKrrFilters = () => { krrState.filters = formObj($('#krr-filters')); krrState.offset = 0; loadKaryawanResign().catch(fail); };
  $('#krr-filters').addEventListener('submit', (e) => { e.preventDefault(); applyKrrFilters(); });
  $('#krr-group').addEventListener('change', () => loadKaryawanResign().catch(fail));
  $('#kr-sync-resign').addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = 'Menarik resign…';
    try {
      const out = await api('POST', '/api/staff-cs/resign/sync', {});
      const ovTxt = out.overlapAktif ? ` · ${fmtNum(out.overlapAktif)} masih aktif di Staff` : '';
      const prunedTxt = out.karyawanPruned ? ` · ${fmtNum(out.karyawanPruned)} nonaktif dipindahkan` : '';
      toast(`Sync resign selesai: ${fmtNum(out.fetched)} ditarik (baru ${fmtNum(out.inserted)}, update ${fmtNum(out.updated)})${prunedTxt}${ovTxt}`);
      krState.mode = 'resign';
      krrState.offset = 0;
      await loadKaryawan();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; btn.textContent = prev; }
  });
  $('#kr-sync-api').addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = 'Menyinkronkan…';
    try {
      const out = await api('POST', '/api/staff-cs/sync', {});
      const kr = out.karyawanImport ?? {};
      const offTxt = out.karyawanDeactivated ? `, nonaktif ${fmtNum(out.karyawanDeactivated)}` : '';
      toast(`Sync API Staff selesai: ${fmtNum(out.staffFetched)} ditarik (baru ${fmtNum(kr.inserted ?? 0)}, update ${fmtNum(kr.updated ?? 0)}, sama ${fmtNum(kr.skipped ?? 0)}${offTxt}) · ${fmtNum(out.totalFrontliner)} masuk cluster CS`);
      await loadKaryawan();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; btn.textContent = prev; }
  });
  $('#kr-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { nik, alamat, no_rekening, ...rest } = formObj(e.target);
    const data_sensitif = Object.fromEntries(Object.entries({ nik, alamat, no_rekening }).filter(([, v]) => v));
    try {
      await api('POST', '/api/data/karyawan/employees', { ...rest, ...(Object.keys(data_sensitif).length ? { data_sensitif } : {}) });
      e.target.reset();
      toast('Karyawan ditambahkan');
      await loadKaryawan();
    } catch (err) { fail(err); }
  });

  $('#tx-filters').addEventListener('submit', (e) => { e.preventDefault(); txState.filters = formObj(e.target); txState.offset = 0; loadTransactions().catch(fail); });
  $('#tu-filters').addEventListener('submit', (e) => { e.preventDefault(); tuState.filters = formObj(e.target); tuState.offset = 0; loadTransactions().catch(fail); });
  const applyItxFilters = () => { itxState.filters = formObj($('#itx-filters')); itxState.offset = 0; loadIonbitTx().catch(fail); };
  $('#itx-filters').addEventListener('submit', (e) => { e.preventDefault(); applyItxFilters(); });
  $('#itx-filters').elements.channel.addEventListener('change', applyItxFilters);
  $('#itx-filters').elements.from.addEventListener('change', applyItxFilters);
  $('#itx-filters').elements.to.addEventListener('change', applyItxFilters);
  $('#itx-filters').elements.include_sensitive.addEventListener('change', applyItxFilters);
  $('#itx-detail-close').addEventListener('click', () => { $('#itx-detail').hidden = true; });
  $('#itx-check-targets-btn').addEventListener('click', async () => {
    const btn = $('#itx-check-targets-btn');
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = 'Mengecek…';
    try {
      const out = await api('POST', '/api/ionbit-tx/targets/refresh', {});
      toast(`Target Ionbit diperbarui: total ${fmtNum(out.total)} transaksi (${fmtMonthLabel(out.minYm, true)} s.d. sekarang).`);
      await loadIonbitTx();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; btn.textContent = prev; }
  });
  $('#itx-auto-btn').addEventListener('click', async () => {
    const btn = $('#itx-auto-btn');
    const isActive = btn.textContent.includes('Hentikan');
    btn.disabled = true;
    try {
      if (isActive) {
        await api('POST', '/api/ionbit-tx/auto-backfill/stop', {});
        toast('Dihentikan aman — progres tersimpan.');
      } else {
        const out = await api('POST', '/api/ionbit-tx/auto-backfill/start', { mode: 'smart', maxPages: 50, delayMs: 250, restMs: 10000 });
        itxLastRefreshPage = 0;
        if (out.alreadyComplete) {
          toast('Semua bulan Juli 2024 – sekarang sudah lengkap!');
        } else {
          toast(`Mulai mengisi ${out.currentYm ? fmtMonthLabel(out.currentYm, true) : 'bulan belum lengkap'} otomatis (bulan penuh dilewati).`);
          startItxPolling();
        }
      }
      await loadIonbitTx();
    } catch (err) { fail(err); }
    finally { btn.disabled = false; }
  });
  $('#itx-reset-cursor').addEventListener('click', async () => {
    if (!confirm('Reset cursor transaksi Ionbit? Sync berikutnya akan mulai ulang dari halaman 1 (aman/upsert).')) return;
    try { await api('POST', '/api/ionbit-tx/reset-cursor', {}); toast('Cursor transaksi Ionbit direset'); await loadIonbitTx(); }
    catch (err) { fail(err); }
  });
  $('#itx-stop-btn').addEventListener('click', async () => {
    const stopBtn = $('#itx-stop-btn');
    stopBtn.disabled = true;
    stopBtn.textContent = 'Menghentikan…';
    try {
      await api('POST', '/api/ionbit-tx/stop', {});
      toast('Permintaan stop dikirim — menunggu halaman saat ini selesai dan cursor disimpan…');
    } catch (err) {
      stopBtn.disabled = false;
      stopBtn.textContent = 'Hentikan batch';
      fail(err);
    }
  });
  $('#itx-sync-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#itx-sync-btn');
    const stopBtn = $('#itx-stop-btn');
    btn.disabled = true;
    if (stopBtn) { stopBtn.hidden = false; stopBtn.disabled = false; stopBtn.textContent = 'Hentikan batch'; }
    const f = formObj(e.target);
    if (f.maxPages) f.maxPages = Number(f.maxPages);
    renderItxProgress({ state: 'running', pagesDone: 0, pagesTarget: f.maxPages || 10, elapsedMs: 0 }, true);
    startItxPolling();
    try {
      const out = await api('POST', '/api/ionbit-tx/sync', f);
      stopItxPolling();
      if (out.cancelled) {
        toast(`Batch dihentikan aman (${fmtDuration(out.elapsedMs)}): ${fmtNum(out.totalFetched)} baris (${out.pagesFetched} hal.). Cursor tersimpan di hal. ${out.nextPage ?? out.lastFetchedPage}.`);
      } else {
        toast(out.hasMore
          ? `Batch selesai (${fmtDuration(out.elapsedMs)}): ${fmtNum(out.totalFetched)} baris (${out.pagesFetched} hal.). Lanjut hal. ${out.nextPage}/${out.lastPage}.`
          : `Sync selesai (${fmtDuration(out.elapsedMs)}): ${fmtNum(out.totalFetched)} baris (${out.pagesFetched} hal.). Total DB: ${fmtNum(out.totalInDb)}.`);
      }
      await loadIonbitTx();
    } catch (err) {
      stopItxPolling();
      renderItxProgress({ state: 'error', percent: 0, elapsedMs: 0, error: err.message }, false);
      fail(err);
    } finally {
      btn.disabled = false;
      if (stopBtn) { stopBtn.hidden = true; stopBtn.disabled = false; stopBtn.textContent = 'Hentikan batch'; }
    }
  });
  $('#tu-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api('POST', '/api/data/transactions/users', formObj(e.target)); e.target.reset(); toast(`Nasabah #${r.data.id} terdaftar`); loadTransactions(); }
    catch (err) { fail(err); }
  });
  $('#tx-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = formObj(e.target);
    try {
      await api('POST', '/api/data/transactions/records', { ...f, user_id: Number(f.user_id), gramasi: Number(f.gramasi), nominal: Number(f.nominal) });
      e.target.reset(); toast('Transaksi dicatat'); loadTransactions();
    } catch (err) { fail(err); }
  });
  $('#audit-verify').addEventListener('click', async () => {
    try {
      const r = await api('GET', '/api/data/transactions/audit/verify');
      const out = $('#audit-result');
      out.className = r.valid ? 'pill status-up' : 'pill status-down';
      out.textContent = r.valid ? `Rantai hash valid · ${fmtNum(r.checked)} entri` : `RUSAK pada entri #${r.brokenAtId}`;
    } catch (err) { fail(err); }
  });

  $('#key-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const r = await api('POST', '/api/keys', { label: fd.get('label'), cabang_toko: fd.get('cabang_toko') || null, scopes: fd.getAll('scopes') });
      const box = $('#key-secret');
      box.replaceChildren(h('strong', {}, 'Simpan sekarang — tidak akan ditampilkan lagi.'),
        h('pre', {}, `X-API-Key:    ${r.apiKey}\nHMAC secret:  ${r.hmacSecret}\nCakupan:      ${r.scopes.join(', ')}\nCabang:       ${r.cabangToko ?? 'semua'}`));
      box.hidden = false;
      e.target.reset();
      loadAccess();
    } catch (err) { fail(err); }
  });
  $('#password-change').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('POST', '/api/password', formObj(e.target));
      e.target.reset();
      if (r.signedOut) { es?.close(); showLogin(); }
      toast(r.signedOut ? 'Password diganti, silakan masuk lagi' : 'Password diganti');
    } catch (err) { fail(err); }
  });
  $('#user-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/users', formObj(e.target)); e.target.reset(); toast('Pengguna ditambahkan'); loadAccess(); }
    catch (err) { fail(err); }
  });

  $('#live-errors-only').addEventListener('change', renderLive);
  $('#audit-filters').addEventListener('submit', (e) => { e.preventDefault(); loadAudit().catch(fail); });
}

/* ------------------------------------------------------------------ boot */

function showLogin() {
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
}

async function startApp(me) {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  $('#whoami').textContent = `${me.username} (${me.role})`;
  await loadPolicies(true).catch(fail);
  connectEvents();
  const hash = location.hash.slice(1);
  const tab = ['frontoffice', 'backoffice'].includes(hash) ? 'karyawan' : hash; // old bookmarks
  showTab(loaders[tab] ? tab : 'overview');
}

document.addEventListener('DOMContentLoaded', async () => {
  initCharts();
  buildPolicyCards();
  bindForms();
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#login-error').textContent = '';
    try { startApp(await api('POST', '/api/login', formObj(e.target))); }
    catch (err) { $('#login-error').textContent = err.message; }
  });
  try { startApp(await api('GET', '/api/me')); } catch { showLogin(); }
});
