// Master orchestrator: bootstraps secrets & databases, then runs three isolated processes
//   clusters/service.js     (127.0.0.1:9001)  Multi-Cluster Data Engine
//   gateway/server.js       (:8080)           Public API Gateway
//   dashboard/adminServer.js (:3000)          Admin Dashboard & Control Plane
// and relays IPC between them:
//   gateway   --telemetry/requests/policy:applied-->  master  -->  dashboard (SSE)
//   dashboard --policy:update-->                      master  -->  gateway (hot reload)
import { fork } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR, ROOT_DIR, CONFIG_DIR, POLICIES_PATH, ensureSecrets } from './shared/secrets.js';
import { loadPolicies } from './shared/policies.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js >= 22.13 required (node:sqlite without flags, for imports and backups). Current: ${process.versions.node}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ bootstrap */

mkdirSync(DATA_DIR, { recursive: true });
ensureSecrets();
// When the config dir is relocated (e.g. onto the persistent volume) seed it once from the image defaults,
// so policy edits made in the dashboard survive restarts.
if (!existsSync(POLICIES_PATH)) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  copyFileSync(join(ROOT_DIR, 'config', 'policies.json'), POLICIES_PATH);
  console.log(`[main] policies.json seeded into ${CONFIG_DIR}`);
}
loadPolicies(); // fail fast on a broken policies.json

const { initDb, get, closeDb } = await import('./clusters/dbManager.js');
const { hasOldDatabases, migrateOldDatabases } = await import('./clusters/sqliteStore.js');
const { createUser, createApiKey } = await import('./shared/controlStore.js');
const isFirstRun = async () => (await get('SELECT COUNT(*) AS n FROM admin_users')).n === 0;
try {
  await initDb();
  // Earlier versions kept four SQLite files in the data directory.
  if (await isFirstRun() && hasOldDatabases(DATA_DIR)) {
    console.log(`[main] database PostgreSQL masih kosong; memindahkan data SQLite dari ${DATA_DIR} …`);
    console.log('[main] selesai, berkas SQLite lama tidak diubah:', await migrateOldDatabases(DATA_DIR));
  }
} catch (err) {
  console.error('[main] database tidak siap:', err.message || err.code);
  process.exit(1);
}

if (await isFirstRun()) {
  const password = process.env.ADMIN_PASSWORD || randomBytes(12).toString('base64url');
  await createUser({ username: process.env.ADMIN_USERNAME || 'admin', password, role: 'admin' });
  const key = await createApiKey({ label: 'Demo kasir app — Raja Emas Kebayoran Baru', cabangToko: 'Raja Emas Kebayoran Baru', scopes: ['frontoffice', 'transactions'] });
  const creds = {
    note: 'Generated on first run. Move these somewhere safe and delete this file.',
    dashboard: { url: 'http://127.0.0.1:3000', username: process.env.ADMIN_USERNAME || 'admin', password },
    demoBranchKey: { apiKey: key.apiKey, hmacSecret: key.hmacSecret, cabang: key.cabangToko, scopes: key.scopes },
  };
  const file = join(DATA_DIR, 'bootstrap-credentials.json');
  writeFileSync(file, JSON.stringify(creds, null, 2), { mode: 0o600 });
  console.log(`\n[main] First run: admin user "${creds.dashboard.username}" and a demo branch API key were created.`);
  console.log(`[main] Credentials written to ${file} (mode 600).\n`);
}

if (process.env.SEED_DEMO === '1') {
  const { seedDemoData } = await import('./clusters/seed.js');
  const seeded = await seedDemoData();
  if (Object.keys(seeded).length) console.log('[main] demo data seeded:', seeded);
}
await closeDb(); // children open their own connections

/* ------------------------------------------------------------------ process supervision */

const SERVICES = {
  clusters: { script: 'clusters/service.js' },
  gateway: { script: 'gateway/server.js' },
  dashboard: { script: 'dashboard/adminServer.js' },
};
const children = {};
const restarts = {};
let shuttingDown = false;

function notifyDashboard(msg) {
  const d = children.dashboard;
  if (d?.connected) d.send(msg);
}

function start(name) {
  const child = fork(join(ROOT_DIR, SERVICES[name].script), [], {
    env: { ...process.env, RAPIG_SERVICE: name },
    execArgv: ['--disable-warning=ExperimentalWarning'],
  });
  children[name] = child;
  restarts[name] ??= 0;
  const startedAt = Date.now();

  child.on('message', (msg) => {
    switch (msg?.type) {
      case 'ready':
        notifyDashboard({ type: 'service:status', service: name, status: 'up', pid: child.pid, restarts: restarts[name] });
        for (const [other, c] of Object.entries(children)) {
          if (name === 'dashboard' && other !== 'dashboard' && c.connected) {
            notifyDashboard({ type: 'service:status', service: other, status: 'up', pid: c.pid, restarts: restarts[other] });
          }
        }
        break;
      case 'telemetry':
      case 'requests':
      case 'policy:applied':
        if (name === 'gateway') notifyDashboard(msg);
        break;
      case 'policy:update':
        if (name === 'dashboard' && children.gateway?.connected) children.gateway.send({ type: 'policy:apply', policies: msg.policies });
        break;
    }
  });

  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    // Exponential backoff, reset if the process had been healthy for a while.
    if (Date.now() - startedAt > 60_000) restarts[name] = 0;
    restarts[name]++;
    const delay = Math.min(30_000, 500 * 2 ** (restarts[name] - 1));
    console.error(`[main] ${name} exited (code=${code} signal=${signal}); restarting in ${delay} ms`);
    notifyDashboard({ type: 'service:status', service: name, status: 'down', pid: child.pid, restarts: restarts[name] });
    setTimeout(() => !shuttingDown && start(name), delay);
  });
  return child;
}

function waitReady(child) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('service did not become ready in time')), 15_000);
    child.on('message', (m) => { if (m?.type === 'ready') { clearTimeout(t); resolve(); } });
    child.once('exit', () => { clearTimeout(t); reject(new Error('service exited during startup')); });
  });
}

try {
  await waitReady(start('clusters'));
  await Promise.all([waitReady(start('gateway')), waitReady(start('dashboard'))]);
  console.log('[main] all services up — gateway :8080 | clusters 127.0.0.1:9001 | dashboard :3000');
} catch (err) {
  console.error('[main] startup failed:', err.message);
  shutdown(1);
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[main] shutting down…');
  const alive = Object.values(children).filter((c) => c.exitCode === null && c.signalCode === null);
  let pending = alive.length;
  if (!pending) process.exit(code);
  for (const c of alive) {
    c.once('exit', () => { if (--pending === 0) process.exit(code); });
    if (c.connected) c.send({ type: 'shutdown' }); else c.kill('SIGTERM');
  }
  setTimeout(() => { for (const c of alive) c.kill('SIGKILL'); process.exit(code); }, 8000).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
