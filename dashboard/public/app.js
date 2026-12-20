// rapig-core Control Plane — vanilla ES modules, fetch API + EventSource. No framework.
// All untrusted data is inserted with textContent (never innerHTML).

const CLUSTERS = ['karyawan', 'transactions', 'outlets'];
const CLUSTER_LABEL = { karyawan: 'Karyawan', transactions: 'Transaksi', outlets: 'Outlet' };
const SERIES_VAR = { karyawan: '--series-1', transactions: '--series-3', outlets: '--series-2' };
const SWATCH = { karyawan: 's1', transactions: 's3', outlets: 's2' };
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

const krState = { filters: {}, offset: 0, limit: 25 };
async function loadKaryawan() {
  const { include_sensitive, ...filters } = krState.filters;
  const [list, stats] = await Promise.all([
    api('GET', `/api/data/karyawan/employees?${qs({ ...filters, include_sensitive, limit: krState.limit, offset: krState.offset })}`),
    api('GET', `/api/data/karyawan/stats?${qs({ ...filters, group_by: $('#kr-group').value })}`),
  ]);
  renderTable($('#kr-table'), [
    { label: 'NIP', key: 'nip' },
    { label: 'Nama', key: 'nama_lengkap' },
    { label: 'Divisi', key: 'divisi' },
    { label: 'Jabatan', key: 'jabatan' },
    { label: 'Kategori', key: 'kategori_jabatan' },
    { label: 'Cabang', key: 'cabang_toko' },
    { label: 'Perusahaan', key: 'perusahaan' },
    { label: 'Provinsi', key: 'provinsi' },
    { label: 'Kota', key: 'kota' },
    { label: 'Kecamatan', key: 'kecamatan' },
    { label: 'Status', fmt: (r) => h('span', { class: `pill ${r.status_aktif ? 'status-up' : 'status-warn'}` }, r.status_aktif ? 'aktif' : 'nonaktif') },
    include_sensitive === '1'
      ? { label: 'Data sensitif (didekripsi)', wrap: true, fmt: (r) => (r.data_sensitif ? Object.entries(r.data_sensitif).map(([k, v]) => `${k}: ${v}`).join(' · ') : r.data_sensitif_error ?? '–') }
      : { label: 'Data sensitif', fmt: (r) => (r.has_data_sensitif ? '🔒 terenkripsi' : '–') },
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
  divisi: 'Divisi', jabatan: 'Jabatan', cabang_toko: 'Cabang', provinsi: 'Provinsi', province: 'Provinsi', jenis_aktivitas: 'Aktivitas',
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
  $('#import-clusters').replaceChildren(...CLUSTERS.map((c) => {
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

const nsState = { filters: {}, offset: 0, limit: 25 };
async function loadNasabah() {
  const [list, clusters] = await Promise.all([
    api('GET', `/api/data/transactions/nasabah?${qs({ ...nsState.filters, limit: nsState.limit, offset: nsState.offset })}`),
    api('GET', `/api/data/transactions/nasabah/cluster?${qs({ ...nsState.filters, group_by: $('#ns-group').value })}`),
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

const otState = { filters: {}, offset: 0, limit: 25 };
async function loadOutlets() {
  const [list, st] = await Promise.all([
    api('GET', `/api/data/outlets?${qs({ ...otState.filters, limit: otState.limit, offset: otState.offset })}`),
    api('GET', '/api/data/outlets/stats'),
  ]);
  $('#ot-kpis').replaceChildren(
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.total)), h('span', {}, 'Total outlet')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.aktif)), h('span', {}, 'Outlet aktif')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.provinsiCount)), h('span', {}, 'Provinsi')),
    h('div', { class: 'card stat' }, h('strong', {}, fmtNum(st.unmatchedCabangCount)), h('span', {}, 'Cabang belum ter-mapping')),
  );
  renderTable($('#ot-table'), [
    { label: 'ID CRM', key: 'external_id' },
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
      h('p', { class: 'muted' }, `ID CRM: ${o.external_id ?? '–'} · Kota: ${o.city?.name ?? '–'} (${o.city?.id ?? '–'}) · Provinsi: ${o.province ?? '–'} · Telepon: ${o.phone ?? '–'} · Koordinat: ${coord}`),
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
  transactions: loadTransactions, outlets: loadOutlets, wilayah: async () => { if (latestAnalytics) renderAnalytics(latestAnalytics); else renderAnalytics(await api('GET', '/api/analytics')); },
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
  $('#ot-filters').addEventListener('submit', (e) => { e.preventDefault(); otState.filters = formObj(e.target); otState.offset = 0; loadOutlets().catch(fail); });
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

  $('#kr-filters').addEventListener('submit', (e) => { e.preventDefault(); krState.filters = formObj(e.target); krState.offset = 0; loadKaryawan().catch(fail); });
  $('#kr-group').addEventListener('change', () => loadKaryawan().catch(fail));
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
