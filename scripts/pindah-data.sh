#!/usr/bin/env bash
# Memindahkan data rapig-core dari /app/data (hilang tiap restart) ke volume permanen /data.
# Hanya untuk instalasi versi SQLite (sebelum PostgreSQL). Data di /data dipindahkan ke PostgreSQL otomatis
# saat versi baru start pertama; skrip ini memastikan datanya sudah ada di /data.
# Jalankan SEBELUM men-deploy image atau manifest baru: restart pod menghapus /app/data.
#
#   scripts/pindah-data.sh <namespace> cek               hanya membaca: isi kedua folder
#   scripts/pindah-data.sh <namespace> pindah            backup, lalu salin ke /data
#   scripts/pindah-data.sh <namespace> pindah --ganti    bila /data sudah berisi (disimpan di /data/lama-*)
set -euo pipefail

NS=${1:-}
MODE=${2:-}
REPLACE=${3:-}
if [[ -z $NS || ! $MODE =~ ^(cek|pindah)$ || ! $REPLACE =~ ^(--ganti)?$ ]]; then
  sed -n '2,10p' "$0"; exit 2
fi
SRC=${SRC:-/app/data}
DST=${DST:-/data}
pod() { kubectl -n "$NS" exec -i deploy/rapig-core -- "$@"; }

if [[ $MODE == pindah ]]; then
  backup="${BACKUP_DIR:-$HOME}/rapig-backup-$NS-$(date +%Y%m%d-%H%M%S).tgz"
  (umask 077; pod tar -czf - "$SRC" "$DST" > "$backup")
  tar -tzf "$backup" > /dev/null
  echo "Backup mentah kedua folder: $backup (berisi kunci enkripsi, simpan di tempat aman)"
fi

pod env SRC="$SRC" DST="$DST" MODE="$MODE" REPLACE="$REPLACE" node --disable-warning=ExperimentalWarning - <<'JS'
const fs = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SRC, DST, MODE, REPLACE } = process.env;
const TABLES = {
  control: [['api_keys', 'created_at'], ['admin_users', 'created_at'], ['audit_logs', 'ts']],
  frontoffice: [['frontoffice_employees', 'updated_at']],
  backoffice: [['backoffice_employees', 'updated_at']],
  transactions: [['transaction_users', 'updated_at'], ['gold_transactions', 'waktu_transaksi']],
};
const FILES = [...Object.keys(TABLES).flatMap((n) => [`${n}.db`, `${n}.db-wal`, `${n}.db-shm`]), '.secrets.json', 'bootstrap-credentials.json'];
const holdsData = (dir) => FILES.some((f) => fs.existsSync(join(dir, f)));

function report(dir) {
  console.log(`\n== ${dir}${holdsData(dir) ? '' : ' (kosong)'}`);
  for (const [name, tables] of Object.entries(TABLES)) {
    const file = join(dir, `${name}.db`);
    if (!fs.existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    for (const [table, time] of tables) {
      try {
        const r = db.prepare(`SELECT COUNT(*) AS n, MAX(${time}) AS last FROM ${table}`).get();
        console.log(`   ${table.padEnd(24)} ${String(r.n).padStart(9)} baris   terakhir: ${r.last ?? '-'}`);
      } catch (err) { console.log(`   ${table.padEnd(24)} tidak terbaca: ${err.message}`); }
    }
    db.close();
  }
}
const stop = (message) => { console.error(`\nBERHENTI: ${message}`); process.exit(1); };

report(SRC);
report(DST);
if (process.env.RAPIG_DATA_DIR === DST) stop(`aplikasi sudah memakai ${DST}; tidak ada yang perlu dipindah.`);
if (MODE === 'cek') process.exit(0);
if (!fs.existsSync(join(SRC, 'control.db'))) stop(`tidak ada data di ${SRC}.`);
if (holdsData(DST) && REPLACE !== '--ganti') {
  stop(`${DST} sudah berisi data (lihat di atas). Bandingkan dulu; bila data ${SRC} yang dipakai, ulangi dengan --ganti.`);
}

// Copy to a staging folder first, so a failure leaves DST untouched.
const stage = join(DST, '.pindah');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { mode: 0o700 });
for (const name of Object.keys(TABLES)) {
  const from = join(SRC, `${name}.db`);
  if (!fs.existsSync(from)) continue;
  const to = join(stage, `${name}.db`);
  const db = new DatabaseSync(from);
  db.exec('PRAGMA busy_timeout = 10000');
  db.prepare('VACUUM INTO ?').run(to); // consistent copy while the app is running
  db.close();
  const copy = new DatabaseSync(to, { readOnly: true });
  const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
  copy.close();
  if (check !== 'ok') stop(`salinan ${name}.db rusak: ${check}`);
}
for (const f of ['.secrets.json', 'bootstrap-credentials.json']) {
  if (fs.existsSync(join(SRC, f))) fs.copyFileSync(join(SRC, f), join(stage, f));
}
if (holdsData(DST)) {
  const old = join(DST, `lama-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(old, { mode: 0o700 });
  for (const f of FILES) if (fs.existsSync(join(DST, f))) fs.renameSync(join(DST, f), join(old, f));
  console.log(`\nData lama di ${DST} disimpan di ${old}`);
}
for (const f of fs.readdirSync(stage)) {
  fs.chmodSync(join(stage, f), 0o600);
  fs.renameSync(join(stage, f), join(DST, f));
}
fs.rmdirSync(stage);
console.log('\nSelesai disalin. Isi sekarang:');
report(DST);
JS
