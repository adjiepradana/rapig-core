// Website outlets crawler (rajaemasindonesia.co.id/#lokasi):
// parser edge cases, dry-run preview, upsert sync + master linking, GET /api/outlets/website, and v10 -> v11 migration.
import http from 'node:http';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTestDatabase } from './pg.js';

const database = await createTestDatabase();
process.env.DATABASE_URL = database.url;
const dir = mkdtempSync(join(tmpdir(), 're-wot-'));
process.env.RAPIG_DATA_DIR = dir;
process.env.WEBSITE_OUTLETS_ALLOW_LOCAL = '1';
for (const k of ['RAPIG_MASTER_KEY', 'RAPIG_JWT_SECRET', 'RAPIG_INTERNAL_TOKEN']) process.env[k] ??= randomBytes(32).toString('hex');

const { get, all, run, initDb, closeDb } = await import('../clusters/dbManager.js');
const { SCHEMA_VERSION } = await import('../clusters/schema.js');
const { previewWebsiteOutlets, syncWebsiteOutlets, parseWebsiteOutletsHtml } = await import('../clusters/sync/websiteOutletsSync.js');
const outletsRepo = await import('../clusters/handlers/outletsRepo.js');

await initDb();

const SAMPLE_HTML = `
<html><body>
  <section id="lokasi">
    <div><h1>01<br />Outlet Batavia PIK</h1></div>
    <div id="reiFilterWrapper">
      <div class="bde-column-492-1 bde-column">
        <div class="bde-rich-text">
          <h1>01<br />Jakarta Utara - Batavia PIK</h1>
          <div>Rukan Golf Island Blok C No.36, Pantai Indah Kapuk, Jakarta Utara.</div>
          <p><a href="https://wa.me/6282299995125">Hp &amp; Whatsapp: <span>0822-9999-5125</span></a></p>
          <p>Jam Operasional : 10.00 - 21.00 WIB<br />Catatan: BUKA SETIAP HARI</p>
        </div>
        <div class="bde-google-map"></div>
        <a href="https://maps.app.goo.gl/3XNo4DWb8LheRtPu9">Menuju Lokasi</a>
      </div>
      <div class="bde-column-492-2 bde-column">
        <div class="bde-rich-text">
          <h1>27</h1><h1>Cibubur - Lapangan Tembak</h1>
          <p>Jl. Lap. Tembak, Cibubur, Jakarta Timur.</p>
          <p><a href="https://wa.me/6281114648503">Hp &amp; Whatsapp: 081114648503</a></p>
          <p>Buka : Pukul 10.00 - 20.00 WIB<br />Catatan: BUKA SETIAP HARI</p>
        </div>
        <div class="bde-google-map"></div>
        <a href="https://maps.app.goo.gl/b68ybTjVf7aUgrPm8">Menuju Lokasi</a>
      </div>
      <div class="bde-column-492-3 bde-column">
        <div class="bde-rich-text">
          <h1>143<br />Tarakan</h1>
          <p>Jl. Yos Sudarso No 11, Tarakan, Kalimantan Utara, 77111 BUKA SETIAP HARI</p>
          <p><a href="https://wa.me/6281111183701">0811-1118-3701</a></p>
          <p>10.00 - 20.00 WITA</p>
        </div>
        <div class="bde-google-map"></div>
        <a href="https://maps.app.goo.gl/pe4viF5SA3LtTvhx5">Menuju Lokasi</a>
      </div>
    </div>
  </section>
</body></html>
`;

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(SAMPLE_HTML);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.WEBSITE_OUTLETS_URL = `http://127.0.0.1:${server.address().port}/`;

after(async () => {
  server.close();
  await closeDb();
  await database.drop();
  rmSync(dir, { recursive: true, force: true });
});

const apiKeyActor = { id: 'key:crm', type: 'apikey', role: 'branch_app', cabang: null };
const callOutlets = (method, path, query = '', actor = apiKeyActor) =>
  outletsRepo.handle({ method, segments: path.split('/').filter(Boolean), query: new URLSearchParams(query), actor });

test('parser extracts single/split h1 cards, inline note, wa link, and maps link cleanly', () => {
  const rows = parseWebsiteOutletsHtml(SAMPLE_HTML);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].nomor, 1);
  assert.equal(rows[0].nama_outlet, 'Jakarta Utara - Batavia PIK');
  assert.equal(rows[0].hp_whatsapp, '0822-9999-5125');
  assert.equal(rows[0].jam_operasional, '10.00 - 21.00 WIB');
  assert.equal(rows[0].catatan, 'BUKA SETIAP HARI');
  assert.equal(rows[0].maps_url, 'https://maps.app.goo.gl/3XNo4DWb8LheRtPu9');
  assert.equal(rows[1].nomor, 27);
  assert.equal(rows[1].nama_outlet, 'Cibubur - Lapangan Tembak');
  assert.equal(rows[1].jam_operasional, '10.00 - 20.00 WIB');
  assert.equal(rows[2].nomor, 143);
  assert.equal(rows[2].catatan, 'BUKA SETIAP HARI');
  assert.ok(!rows[2].alamat.includes('BUKA SETIAP HARI'));
});

test('preview writes nothing; sync upserts, links master outlet, and GET /outlets/website is read-only', async () => {
  await run("INSERT INTO outlets (external_id, name, phone, status_aktif) VALUES ('9', 'BATAVIA PIK', '0822-9999-5125', 1)");
  const master = await get("SELECT id FROM outlets WHERE external_id = '9'");

  const prev = await previewWebsiteOutlets();
  assert.equal(prev.dryRun, true);
  assert.equal(prev.totalParsed, 3);
  assert.equal(prev.matchedCount, 1);
  assert.equal((await get('SELECT COUNT(*) AS n FROM website_outlets')).n, 0);

  const synced = await syncWebsiteOutlets({ minSafeCount: 1 });
  assert.equal(synced.dryRun, false);
  assert.equal(synced.totalParsed, 3);
  assert.equal((await get('SELECT COUNT(*) AS n FROM website_outlets')).n, 3);

  const allList = await callOutlets('GET', 'website', '');
  assert.equal(allList.total, 3);
  assert.equal(allList.stats.linked_count, 1);
  assert.equal(allList.stats.with_hp, 3);
  assert.equal(allList.stats.with_note, 3);
  assert.equal(allList.data[0].outlet_id, master.id);

  const unlinked = await callOutlets('GET', 'website', 'linked=0');
  assert.equal(unlinked.total, 2);
  const searched = await callOutlets('GET', 'website', 'q=Tarakan');
  assert.equal(searched.total, 1);

  await assert.rejects(() => callOutlets('POST', 'website', ''), { status: 405 });
});

test('v10 database upgrades cleanly to v11 adding website_outlets', async () => {
  await run('DROP TABLE website_outlets');
  await run('UPDATE skema SET versi = 10');
  await initDb();
  assert.equal(SCHEMA_VERSION, 14);
  assert.equal((await get('SELECT versi FROM skema')).versi, 14);
  const tables = await all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'website_outlets'");
  assert.equal(tables.length, 1);
});
