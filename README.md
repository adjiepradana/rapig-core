# rapig-core

rapig-core — Native API Gateway & database karyawan, nasabah, dan transaksi

Implementasi spesifikasi *Arsitektur API Gateway & Clustering Database* dengan **Node.js** (`node:http`, `node:stream`, `node:crypto`) dan **PostgreSQL**. Satu-satunya dependensi adalah [`pg`](https://www.npmjs.com/package/pg), klien PostgreSQL.

## Daftar isi

- [Alur kerja](#alur-kerja) · [Menjalankan](#menjalankan) · [Deployment di belakang proxy](#deployment-di-belakang-proxy)
- **[Panduan penggunaan API Gateway](#panduan-penggunaan-api-gateway)**: langkah cepat, autentikasi, tanda tangan HMAC, referensi endpoint, error dan batas
- **[Memasukkan data dari aplikasi lain](#memasukkan-data-dari-aplikasi-lain)**: push lewat API, tarik dari API, impor berkas
- **[Memakai API rapig-core dari aplikasi lain](#memakai-api-rapig-core-dari-aplikasi-lain)**: daftar periksa, pola pemakaian, pemecahan masalah
- [Import & export database](#import--export-database) · [Menghapus data](#menghapus-data) · [API Nasabah](#api-nasabah) · [Keamanan akses](#keamanan-akses) · [Keamanan data](#keamanan-data)

## Alur kerja

**Gambaran besar**

```
  APLIKASI LAIN                        ADMIN (browser)
  (kasir cabang, aplikasi nasabah)            |
          |                                   |
          v                                   v
  +----------------+     kebijakan     +----------------+
  |  API GATEWAY   | <---------------- |   DASHBOARD    |
  |     :8080      |                   |     :3000      |
  +----------------+                   +----------------+
          |                                   |
          +----------------+------------------+
                           v
                  +----------------+
                  |  DATA ENGINE   |
                  |     :9001      |   hanya bisa diakses lokal
                  +----------------+
                           |
                           v
         +-----------------------------------+
         |     PostgreSQL (satu database)    |
         |  karyawan semua divisi · nasabah  |
         |  transaksi · akun, API key & log  |
         +-----------------------------------+
```

**Saat aplikasi lain memanggil API**

```
  Request masuk
       |
       v
  1. IP, jam operasional, batas request   -- ditolak --> 403 / 429
       |
       v
  2. Ukuran data                          -- ditolak --> 413
       |
       v
  3. API key + tanda tangan, atau token   -- ditolak --> 401
       |
       v
  4. Hak akses & anti-kirim-ulang         -- ditolak --> 403 / 409
       |
       v
  5. Ambil / simpan data                  -- lambat  --> 504
       |
       v
  Respons dikirim (gzip bila diminta) + dicatat di log
```

**Memasukkan dan mengeluarkan data (menu Data)**

```
  Berkas CSV / JSON / SQLite
       |
       v
  Pratinjau  (belum disimpan)
       |
       v
  Impor --> dikelompokkan otomatis
       |       |-- divisi / jabatan --> karyawan
       |       `-- nomor telepon / jual / beli --> nasabah & transaksi
       v
  Export --> CSV / JSON (bisa diimpor lagi bila data sensitif disertakan)
```

## Menjalankan

```bash
node --version             # wajib >= 22.13
npm ci                     # memasang klien PostgreSQL
# berkas .env (dibaca npm start dan npm test):
#   PGHOST=127.0.0.1
#   PGPORT=5433
#   PGPASSWORD=<password pilihan Anda>
docker compose up -d       # PostgreSQL untuk pengembangan (lewati bila sudah punya server)
npm start                  # = node main.js, dengan .env
npm test                   # tes; tiap berkas membuat database sementara (TEST_DATABASE_URL bila memakai server lain)
npm run demo               # smoke test keamanan end-to-end terhadap gateway yang sedang berjalan
```

Saat pertama kali dijalankan, `main.js` membuat:

- `data/.secrets.json`: master key AES, secret JWT, dan token internal (mode 600). Bisa diganti lewat env `RAPIG_MASTER_KEY`, `RAPIG_JWT_SECRET`, `RAPIG_INTERNAL_TOKEN`.
- `data/bootstrap-credentials.json`: password admin dashboard + API key demo cabang. **Pindahkan isinya ke tempat aman lalu hapus berkasnya.**
- Data demo (karyawan, nasabah, transaksi), hanya jika dijalankan dengan `SEED_DEMO=1` (default: database kosong).

| Proses | Alamat | Berkas |
|---|---|---|
| Public API Gateway | `127.0.0.1:8080` (`0.0.0.0` bila TLS aktif) | `gateway/server.js` |
| Data Engine | `127.0.0.1:9001` (privat) | `clusters/service.js` |
| Admin Dashboard & Control Plane | `127.0.0.1:3000` | `dashboard/adminServer.js` |

Env lain: `GATEWAY_PORT`, `GATEWAY_HOST` (default lokal saja; terbuka ke jaringan otomatis bila TLS aktif — jangan set `0.0.0.0` tanpa TLS kecuali di dalam VPN atau di belakang proxy HTTPS), `DASHBOARD_HOST` (default 127.0.0.1, buka hanya lewat VPN), `TLS_KEY_PATH` + `TLS_CERT_PATH` (gateway HTTPS), `DASHBOARD_SECURE_COOKIE=1`.

### Database PostgreSQL

Semua data ada di **satu database** yang ditunjuk `DATABASE_URL` (atau variabel `PG*`). Diuji dengan PostgreSQL 17. Buat database kosong beserta pemiliknya; tabel dibuat otomatis saat start pertama (`clusters/schema.js`).

| Env | Arti |
|---|---|
| `DATABASE_URL` | `postgres://user:password@host:5432/nama_db`. Simpan sebagai secret. **Wajib**, kecuali memakai variabel di baris berikut. |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` | Pengganti `DATABASE_URL`. Bawaan: port 5432, database `rapig_core`, user `rapig` |
| `PGSSL=1`, `PGSSL_REJECT_UNAUTHORIZED=0` | Koneksi TLS; yang kedua menerima sertifikat buatan sendiri |
| `PGPOOL_MAX` | Koneksi maksimal per proses (bawaan 10). Ada tiga proses, jadi sampai 30 koneksi per instance. |
| `RAPIG_DATA_DIR` | Tetap perlu volume permanen: berisi **kunci enkripsi** (`.secrets.json`) dan kebijakan. Tanpa kunci ini, nomor telepon dan data sensitif di database tidak bisa dibaca. |

| Tabel | Isi |
|---|---|
| `karyawan` | Karyawan semua divisi. `cabang_toko` kosong berarti tidak bertugas di cabang |
| `transaction_users`, `gold_transactions`, `audit_trail` | Nasabah, ledger transaksi, jejak audit |
| `rollup_users`, `rollup_ledger` | Angka ringkasan, diisi trigger |
| `api_keys`, `admin_users`, `audit_logs`, `revoked_sessions`, `used_nonces` | Akses dan log |

**Pindah dari versi sebelumnya.** Otomatis saat start pertama, selama tabel baru masih kosong. Akun, API key, nasabah, transaksi (dengan ID yang sama), dan rantai audit ikut. Semuanya dalam satu transaksi dan jumlah baris tiap tabel dicocokkan; bila gagal, aplikasi berhenti dan tidak ada yang tersimpan setengah. Data lama hanya dibaca.

| Versi lama | Letak data | Dikenali dari |
|---|---|---|
| PostgreSQL pertama | skema `control`, `frontoffice`, `backoffice`, `transactions` di **database yang sama** (awalan `RAPIG_PG_SCHEMA_PREFIX` ikut dibaca) | tabel `control.admin_users` |
| SQLite | `control.db` dkk. di folder data | berkas `control.db` |

Bila keduanya ada, yang dipakai skema PostgreSQL. Kecuali bila skema itu hanya berisi akun dan log sedangkan SQLite berisi karyawan atau nasabah: aplikasi berhenti dan meminta Anda memilih dengan `RAPIG_PINDAH_DARI=sqlite` atau `RAPIG_PINDAH_DARI=postgres`.

**Karyawan frontoffice dan backoffice disatukan** saat pemindahan itu, juga bila database sudah memakai tabel `karyawan` versi sebelumnya. Ringkasannya tercetak di log saat start:

- ID karyawan frontoffice tetap. ID karyawan backoffice berubah: ID lama ditambah ID frontoffice terbesar. Aplikasi lain sebaiknya mengacu ke NIP.
- NIP sekarang unik untuk semua karyawan. NIP **dan** nama sama di kedua sisi dianggap satu orang dan digabung: data cabang yang aktif didahulukan, kolom kosong diisi dari sisi lain (`orang_sama_digabung`).
- NIP sama tetapi namanya berbeda dianggap dua orang. Yang dari backoffice diberi akhiran, mis. `EMA01-BO7` (`nip_kembar_diberi_akhiran_BO`). Cari `-BO` di menu Karyawan, lalu betulkan dengan `PATCH /api/karyawan/employees/:id`.
- Karyawan backoffice dulu tidak punya status; semuanya menjadi aktif.
- Cakupan `frontoffice` pada API key menjadi `karyawan`; role `backoffice` menjadi `karyawan`. Semua pengguna harus login sekali lagi.
- Bila ada orang yang digabung saat naik dari versi bertabel `karyawan`, data aslinya disimpan di tabel `karyawan_lama`. Hapus setelah diperiksa.

Yang perlu dipastikan:

1. Aplikasi versi lama sudah **berhenti** sebelum versi baru start. Di Kubernetes pakai strategi `Recreate`, bukan `RollingUpdate`; data yang ditulis pod lama setelah pemindahan tidak ikut.
2. Buat `pg_dump` dulu, dan pakai folder data (termasuk `.secrets.json`) yang sama dengan versi lama.
3. User database harus boleh membuat tabel di skema `public` dan membuat skema baru (untuk cadangan sebelum hapus data). Pemilik database otomatis boleh.
4. Setelah isi dashboard diperiksa, arsipkan berkas `*.db` lama atau hapus keempat skema lama (`DROP SCHEMA ... CASCADE`). Kembali ke versi lama berarti kehilangan data yang masuk sesudah pindah.

**Cadangan rutin** dibuat dengan alat PostgreSQL (`pg_dump`, atau fitur penyedia database). Simpan bersama `.secrets.json`, di tempat terpisah.

## Alur request di Gateway

`IP whitelist → jam operasional → rate limit per IP → batas unggah (413) → autentikasi → RBAC kelompok data (403) → nonce anti-replay (409) → rate limit per identitas (429) → proxy dengan AbortSignal.timeout (504) → token bucket egress → audit log + telemetri SSE`

**Hemat bandwidth:** kirim `Accept-Encoding: gzip` agar respons ≥ 1 KB dikompresi (kebanyakan HTTP client, termasuk `fetch` dan OkHttp, sudah melakukannya otomatis). Pakai juga koneksi keep-alive.

**Statistik tetap cepat saat data membesar:** angka ringkasan disimpan di tabel `rollup_users` dan `rollup_ledger` yang diperbarui otomatis oleh trigger database (`clusters/schema.js`), jadi dashboard tidak menghitung ulang seluruh ledger.

## Deployment di belakang proxy

- `RAPIG_TRUST_PROXY=1` — percaya entri **terakhir** `X-Forwarded-For` (yang ditambahkan proxy/ingress Anda) sebagai IP klien, untuk whitelist dan rate limit. Jangan aktifkan jika gateway bisa dijangkau langsung tanpa proxy. Env ini menimpa `global.trustProxy` di policies.
- `RAPIG_HSTS=1` — selalu kirim `Strict-Transport-Security` (dipakai bila ingress TLS tidak meneruskan `X-Forwarded-Proto`).
- `RAPIG_CONFIG_DIR=/data/config` — `policies.json` disalin sekali dari image ke volume, sehingga perubahan dari dashboard tidak hilang saat pod restart. Default baru dari image tidak otomatis menimpa file di volume.

## Panduan penggunaan API Gateway

Semua aplikasi lain berbicara ke **satu pintu**: gateway (`:8080`). Gateway memeriksa siapa pemanggilnya, apa haknya, dan seberapa sering ia memanggil, baru meneruskan ke data engine. Data engine tidak bisa dijangkau dari luar.

### 1. Langkah cepat

1. **Jalankan** (`npm start`) dan catat kredensial admin dari `data/bootstrap-credentials.json` (atau set `ADMIN_USERNAME` / `ADMIN_PASSWORD` sebelum start pertama).
2. **Buat API key** untuk aplikasi yang akan memanggil: dashboard → menu **Akses** (*API Key & Pengguna*) → *Buat API key cabang*. Isi:
   - *Label*: nama aplikasi (mis. `Aplikasi kasir Bandung`).
   - *Cabang*: isi bila key milik satu cabang. Key bercabang hanya melihat dan mengubah data cabangnya sendiri; kosongkan untuk aplikasi pusat.
   - *Scope*: kelompok data yang boleh dipanggil. Pilih `karyawan` dan/atau `transactions`.
   - Klik *Buat kunci*. Untuk akun JWT (admin atau karyawan), pakai *Tambah pengguna* di halaman yang sama.
3. **Salin `apiKey` dan `hmacSecret`**. Keduanya hanya tampil **sekali**. Kehilangan secret berarti harus membuat key baru.
4. **Tes koneksi** tanpa kredensial: `curl http://127.0.0.1:8080/health` → `{"status":"ok",...}` (alias `/healthz`).
5. **Panggilan pertama** dengan klien siap pakai (lihat bagian 4):

   ```bash
   export RAPIG_URL=http://127.0.0.1:8080 RAPIG_API_KEY=rek_xxxx_xxxx RAPIG_HMAC_SECRET=xxxx
   scripts/rapig-curl.sh GET '/api/nasabah?limit=5'
   ```

Untuk produksi: pasang di belakang HTTPS (`TLS_KEY_PATH` + `TLS_CERT_PATH`, atau ingress TLS), baca bagian [Deployment di belakang proxy](#deployment-di-belakang-proxy), dan atur **Kebijakan** (whitelist IP, rate limit, jam operasional) di dashboard.

### 2. Memilih cara autentikasi

| | **API key + HMAC** | **JWT (Bearer)** |
|---|---|---|
| Untuk | aplikasi cabang / aplikasi lain (server ke server) | admin dan sistem pusat |
| Didapat dari | dashboard → Akses | `POST /auth/token` dengan username + password admin |
| Kelompok data | sesuai scope key; `karyawan` hanya yang punya cabang | semua kelompok data sesuai role; **satu-satunya** cara ke karyawan tanpa cabang dan `data_sensitif` |
| Masa berlaku | sampai dicabut | 1 jam |
| `X-Timestamp` + `X-Nonce` | **wajib**, plus `X-Signature` | wajib untuk kelompok data dengan `requireNonce` (bawaan: semua) |
| Terikat cabang | ya, bila key dibuat dengan cabang | tidak |

Tanpa kredensial, gateway menjawab `401 UNAUTHENTICATED`. Kredensial benar tetapi kelompok data di luar scope → `403`.

### 3. Menandatangani request (API key + HMAC)

Setiap request membawa empat header:

```
X-API-Key:   rek_<keyId>_<secret>
X-Timestamp: <epoch milidetik, selisih maks. 5 menit dari jam server>
X-Nonce:     <16–128 karakter [A-Za-z0-9_-], unik di setiap request>
X-Signature: hex( HMAC-SHA256( hmacSecret, kanonik ) )
```

Teks **kanonik** (lima baris dipisah `\n`, tanpa `\n` di akhir):

```
METHOD            huruf besar, mis. POST
PATH+QUERY        persis seperti dikirim, mis. /api/nasabah?kota=Bandung&limit=20
TIMESTAMP         sama dengan header X-Timestamp
NONCE             sama dengan header X-Nonce
SHA256(body)      heksadesimal; body kosong (GET) = e3b0c442…b855
```

Aturan yang sering menjebak:

- **Byte-nya harus sama.** Body yang ditandatangani harus identik dengan yang dikirim (jangan serialisasi JSON dua kali dengan urutan atau spasi berbeda). Query string juga persis: `?a=1&b=2` dan `?b=2&a=1` menghasilkan tanda tangan berbeda.
- **Nonce hanya sekali pakai**, per key. Request yang diulang (termasuk retry) harus memakai nonce baru, kalau tidak jawabannya `409 REPLAY_DETECTED`.
- **Jam server aplikasi harus akurat** (NTP). Selisih lebih dari 5 menit → `401 STALE_REQUEST`.
- Rahasia HMAC dipakai **apa adanya sebagai teks** (string heksadesimal 64 karakter), bukan didekode ke byte.

Contoh lengkap (semuanya sudah diuji terhadap gateway ini):

**Node.js ≥ 18** — [`scripts/nasabah-client.js`](scripts/nasabah-client.js)

```js
import { createHmac, createHash, randomBytes } from 'node:crypto';

export async function rapig(method, path, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString('base64url');
  const canonical = [method, path, timestamp, nonce, createHash('sha256').update(raw).digest('hex')].join('\n');
  const res = await fetch(process.env.RAPIG_URL + path, {
    method,
    headers: {
      'x-api-key': process.env.RAPIG_API_KEY, 'x-timestamp': timestamp, 'x-nonce': nonce,
      'x-signature': createHmac('sha256', process.env.RAPIG_HMAC_SECRET).update(canonical).digest('hex'),
      ...(raw ? { 'content-type': 'application/json' } : {}),
    },
    body: raw || undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${json.error?.code}: ${json.error?.message}`);
  return json;
}
```

**Python 3 (tanpa dependensi)** — [`scripts/rapig-client.py`](scripts/rapig-client.py), sudah termasuk retry dan pagination:

```python
raw = json.dumps(body, separators=(",", ":")).encode() if body is not None else b""
ts, nonce = str(int(time.time() * 1000)), secrets.token_urlsafe(16)
canonical = "\n".join([method, path, ts, nonce, hashlib.sha256(raw).hexdigest()])
signature = hmac.new(HMAC_SECRET.encode(), canonical.encode(), hashlib.sha256).hexdigest()
```

**Bash + curl + openssl** — [`scripts/rapig-curl.sh`](scripts/rapig-curl.sh):

```bash
BODY_HASH=$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | awk '{print $NF}')
SIG=$(printf '%s\n%s\n%s\n%s\n%s' "$METHOD" "$REQ_PATH" "$TS" "$NONCE" "$BODY_HASH" \
      | openssl dgst -sha256 -hmac "$RAPIG_HMAC_SECRET" -hex | awk '{print $NF}')
```

Bahasa lain (PHP, Java, Go, C#) cukup mengikuti lima baris kanonik di atas; semua punya HMAC-SHA256 dan SHA-256 bawaan.

**Login JWT (admin / sistem pusat)**

```bash
curl -X POST http://127.0.0.1:8080/auth/token -H 'Content-Type: application/json' \
     -d '{"username":"admin","password":"…"}'
# → {"access_token":"eyJ…","token_type":"Bearer","expires_in":3600,"role":"admin","scopes":["karyawan","transactions"]}

curl http://127.0.0.1:8080/api/karyawan/employees \
     -H "Authorization: Bearer $TOKEN" \
     -H "X-Timestamp: $(date +%s%3N)" -H "X-Nonce: $(openssl rand -hex 16)"
```

Login dibatasi 10 percobaan/menit per IP dan 20/menit per username. Ambil token baru sebelum kedaluwarsa; akun yang dinonaktifkan atau diganti passwordnya langsung memutus tokennya (`401 SESSION_REVOKED`).

### 4. Referensi endpoint (prefix `/api`)

Daftar selalu berbentuk `{ "data": [...], "total": N, "limit": L, "offset": O }`. Satu data: `{ "data": {...} }`. `limit` bawaan 50 (maks. 500; riwayat transaksi 100/1000), `offset` untuk halaman berikutnya.

| Kelompok data | Endpoint |
|---|---|
| karyawan | `GET/POST /karyawan/employees`, `GET/PATCH/DELETE /karyawan/employees/:id` (DELETE = nonaktifkan; `?permanen=1` khusus admin = hapus), `GET /karyawan/stats?group_by=divisi\|jabatan\|kategori_jabatan\|cabang_toko\|perusahaan\|provinsi\|kota\|kecamatan\|matrix` (tiap baris berisi `total`, `aktif`, `per_jabatan`). Filter: kolom yang sama, `status_aktif`, `q`. `?include_sensitive=1` (khusus admin) mendekripsi `data_sensitif` |
| transactions | `GET/POST /transactions/users` (POST = pendaftaran + log `HANYA_DAFTAR`), `GET/PATCH /transactions/users/:id`, `GET /transactions/users/:id/transactions`, `GET/POST /transactions/records` (`JUAL_EMAS`/`BELI_EMAS`), `GET /transactions/stats`, `GET /transactions/audit[/verify]` (khusus admin) |
| nasabah (alias) | `/api/nasabah/...`, lihat [API Nasabah](#api-nasabah) |

**Pindah dari `/api/frontoffice` dan `/api/backoffice`.** Kedua alamat itu sudah tidak ada dan menjawab `410 ENDPOINT_MERGED`. Ganti dengan `/api/karyawan`; nama kolomnya:

| Lama | Baru |
|---|---|
| frontoffice `jenis_pekerjaan` | `jabatan` |
| frontoffice `sub_divisi` | `divisi` |
| backoffice `asal_kota_kabupaten` | `kota` |
| `per_jenis_pekerjaan` di `/stats` | `per_jabatan` |

**Field wajib per resource**

| Resource | Field |
|---|---|
| Nasabah (`POST /api/nasabah`) | `nama_user`, `no_telepon` (format `08…`, 9–14 digit), `provinsi`, `kota_kabupaten`, `kecamatan`; opsional `data_tambahan` |
| Transaksi (`POST /api/transactions/records`) | `user_id`, `jenis_aktivitas` (`JUAL_EMAS`\|`BELI_EMAS`), `gramasi` (> 0), `nominal` (Rupiah, bilangan bulat) |
| Karyawan (`POST /api/karyawan/employees`) | `nip` (unik), `nama_lengkap`, dan `divisi` atau `jabatan` (teks bebas maks. 80 karakter, disimpan sesuai data). Opsional: `cabang_toko` (wajib bila memakai API key), `kategori_jabatan`, `perusahaan`, `provinsi`, `kota`, `kecamatan`, `status_aktif`, `data_sensitif` (objek, tersimpan terenkripsi; tidak bisa lewat API key) |

**Contoh: mendaftarkan nasabah lalu mencatat pembelian emas**

```bash
scripts/rapig-curl.sh POST /api/nasabah \
  '{"nama_user":"Budi Santoso","no_telepon":"081234567890","provinsi":"DKI Jakarta","kota_kabupaten":"Jakarta Selatan","kecamatan":"Kebayoran Baru"}'
# 201 → {"data":{"id":1,"nama_user":"Budi Santoso","no_telepon":"0812****7890","pernah_transaksi":false,"cabang_toko":"…", …}}

scripts/rapig-curl.sh POST /api/transactions/records \
  '{"user_id":1,"jenis_aktivitas":"BELI_EMAS","gramasi":2.5,"nominal":5250000}'
# 201 → {"data":{"id":2,"user_id":1,"jenis_aktivitas":"BELI_EMAS","gramasi":2.5,"nominal":5250000,"harga_per_gram":2100000,"waktu_transaksi":"…","request_id":"…"}}
```

Mencari: `GET /api/nasabah?kota=Bandung&transaksi=ya&q=budi&limit=20`, `GET /api/transactions/records?user_id=1`, `GET /api/transactions/users?no_telepon=081234567890` (pencarian nomor memakai blind index, jadi tetap bisa walau terenkripsi).

**Data sensitif.** Nomor telepon nasabah selalu tampil tersamar (`0812****7890`). Admin (JWT) dapat meminta data asli dengan `?include_sensitive=1`; key cabang tidak pernah bisa (`403 FORBIDDEN`).

**Ledger transaksi bersifat append-only**: tidak ada `PUT`/`PATCH`/`DELETE` untuk `/records`. Koreksi dicatat sebagai transaksi baru.

### 5. Format error, kode status, dan batas

Semua error berbentuk:

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "validation failed", "details": ["no_telepon is required"] }, "requestId": "…" }
```

`requestId` juga ada di header `X-Request-Id`; sertakan saat melapor masalah, karena tercatat di Log dashboard.

| Status | `code` | Penyebab dan tindakan |
|---|---|---|
| 400 | `BAD_PATH`, `BAD_NONCE`, `NONCE_REQUIRED`, `INVALID_JSON` | Path berisi `..` atau garis miring ter-encode; nonce/timestamp tidak ada atau salah format; body bukan JSON |
| 401 | `UNAUTHENTICATED`, `INVALID_API_KEY`, `INVALID_TOKEN`, `SESSION_REVOKED`, `INVALID_CREDENTIALS` | Tidak ada/salah/dicabut kredensial. Token kedaluwarsa → login ulang |
| 401 | `SIGNATURE_REQUIRED`, `BAD_SIGNATURE`, `STALE_REQUEST` | Header tanda tangan kurang; tanda tangan tidak cocok (cek kanonik, byte body, secret); jam selisih > 5 menit |
| 403 | `AUTH_METHOD_NOT_ALLOWED`, `SCOPE_FORBIDDEN`, `FORBIDDEN` | Kelompok data tidak menerima jenis kredensial itu, key tidak punya scope, atau data milik cabang lain |
| 403 | `IP_NOT_ALLOWED`, `OUTSIDE_OPERATING_HOURS` | Whitelist IP atau jam operasional kelompok data (Kebijakan) |
| 404 | `NOT_FOUND`, `UNKNOWN_CLUSTER` | Rute atau data tidak ada. Untuk key bercabang, nasabah dan transaksi milik cabang lain juga dijawab 404 |
| 405 | `METHOD_NOT_ALLOWED` | Mis. mengubah ledger |
| 410 | `ENDPOINT_MERGED` | Alamat lama `/api/frontoffice` atau `/api/backoffice`; pakai `/api/karyawan` |
| 409 | `REPLAY_DETECTED`, `DUPLICATE_PHONE`, `DUPLICATE_NIP` | Nonce dipakai ulang; nomor telepon atau NIP sudah terdaftar |
| 413 | `PAYLOAD_TOO_LARGE`, `IMPORT_TOO_MANY_ROWS` | Body melebihi batas kelompok data (bawaan 1 MB); impor API maks. 1000 baris |
| 422 | `VALIDATION_FAILED` | Field salah; rinciannya di `error.details` |
| 429 | `RATE_LIMITED` | Terlalu sering; tunggu sebanyak header `Retry-After` (detik) |
| 502 / 503 / 504 | `BAD_GATEWAY`, `CLUSTER_DISABLED`, `DB_BUSY`, `UPSTREAM_TIMEOUT` | Engine tidak tersedia, kelompok data dimatikan lewat Kebijakan, database sibuk, atau lewat batas waktu (karyawan 10 detik, transactions 3 detik) |

**Rate limit** diterapkan tiga lapis: per IP (bawaan 600/menit), per identitas per kelompok data (karyawan 300, transactions 600 per menit), dan login. Sisa kuota ada di header `X-RateLimit-Ip-Remaining` dan `X-RateLimit-Cluster-Remaining`. Semua angka bisa diubah di dashboard → Kebijakan tanpa restart. Di belakang proxy, pastikan `RAPIG_TRUST_PROXY=1` agar yang dihitung IP klien, bukan IP proxy.

**Kompresi.** Kirim `Accept-Encoding: gzip`; respons ≥ 1 KB dikompres. Gunakan koneksi keep-alive.

## Menu Karyawan

Dashboard → menu **Karyawan** berisi karyawan semua divisi dalam satu daftar, lengkap dengan filter, rekap, dan formulir tambah. Datanya satu tabel (`karyawan`) dengan satu API (`/api/karyawan`); tidak ada lagi pemisahan frontoffice dan backoffice.

Siapa melihat apa:

| Pemanggil | Karyawan yang terlihat |
|---|---|
| Dashboard dan JWT (role `admin` atau `karyawan`) | semua; `data_sensitif` hanya untuk admin |
| API key terikat cabang | cabangnya sendiri |
| API key tanpa cabang | semua yang punya `cabang_toko`; karyawan tanpa cabang (kantor pusat) tidak terlihat |

**Kebijakan** kelompok data `karyawan` mengikuti aturan frontoffice lama, termasuk jam operasional 08.00–21.00. Whitelist IP backoffice lama menjadi *IP whitelist khusus pengguna JWT*, jadi data kantor pusat tetap hanya bisa dibuka lewat API dari jaringan kantor. `policies.json` lama diubah otomatis saat dibaca. Jam operasional dan whitelist ini tidak berlaku untuk dashboard.

## Import & export database

Dashboard → menu **Data**. Terima CSV/TSV, Excel `.xlsx`, JSON (array baris atau objek berisi beberapa array), NDJSON, XML, SQLite, dump SQL, dan semuanya boleh dikompres `.gz`; maks. 100 MB / 2.000.000 baris. Excel lama `.xls`, `.ods`, dan dump biner PostgreSQL belum didukung.

- Format dikenali dari isinya, bukan dari nama berkas. Objek bersarang menjadi kolom berawalan (`pelanggan.nama` → `pelanggan_nama`).
- Excel: semua sheet dibaca; baris terisi pertama tiap sheet adalah judul kolom.
- Dump SQL hanya **dibaca**, tidak pernah dijalankan: baris diambil dari `INSERT ... VALUES` dan `COPY ... FROM stdin`.
- **Pemetaan kolom** (menu Data) mengganti nama kolom sumber, mis. `nomor_ponsel = no_telepon`; `= -` membuang kolom. Nasabah wajib punya `no_telepon`, `kota`, dan `kecamatan`.

Berkas besar butuh waktu dan memori: pada pengujian lokal, 100 ribu baris nasabah + transaksi memakan ±14 detik **per langkah** (pratinjau, lalu impor). Selama itu data lain tetap bisa dibaca, tetapi penulisan nasabah dan transaksi ditolak dengan `503 DB_BUSY` setelah menunggu 5 detik, jadi impor berkas besar di luar jam operasional. Bila dashboard menyerah setelah 5 menit, impor tetap berjalan di belakang; cek datanya dulu sebelum mengulang (mengulang aman, data yang sudah ada dilewati).

- Tiap baris dipilah dari kolomnya: ada divisi atau jabatan → karyawan; ada aktivitas atau nomor telepon → transaksi. Kolom `klaster` (`karyawan` / `transaksi`) menentukan tujuan secara eksplisit; nilai lama `frontoffice` dan `backoffice` tetap diterima sebagai karyawan. Divisi dan jabatan tidak dibatasi daftar tetap: ejaannya mengikuti yang tersimpan (`KASIR` ikut `Kasir`), dan yang belum dikenal menjadi jenis baru yang ditampilkan di hasil impor (`newTypes`). Unit kantor pusat di kolom `cabang` (mis. `Finance`, `HRGA`; daftarnya di `clusters/import/classify.js`) disimpan sebagai divisi, bukan cabang. Daftar kolom yang dikenali ada di menu Data.
- **Pratinjau** menjalankan impor lalu membatalkannya (rollback), jadi tidak ada yang tersimpan sampai tombol impor ditekan.
- Validasi, enkripsi, dan audit trail sama dengan input manual. NIP, nomor telepon, dan transaksi yang sudah ada dilewati (tidak ditimpa).
- Transaksi jual/beli wajib punya tanggal dan nomor telepon pada baris yang sama (tidak ada penggabungan antar-tabel).
- Gramasi jual/beli boleh kosong atau 0 bila sumbernya tidak mencatat berat: disimpan sebagai 0 (tidak diketahui), dan jumlahnya disebut di hasil impor (`withoutGram`). Di tabel dashboard, gramasi kosong, 0, atau 0,001 tampil `–` dan kolom Harga/gram menampilkan nominal transaksinya. Jangan mengisi angka pengganti seperti 0,001. Input manual dan `POST /records` tetap wajib > 0.
- Data lama yang telanjur berisi 0,001 g: `node scripts/koreksi-gramasi.js` menghitung, `node scripts/koreksi-gramasi.js --jalankan` membuat cadangan lalu mengoreksi. Jalankan **sebelum** mengimpor ulang berkas yang gramasinya sudah dikosongkan, karena gramasi ikut menentukan transaksi yang sama.

### Tarik dari API aplikasi lain

Dashboard → menu **Data** → *Tarik dari API*. Isi URL, header autentikasi (bila ada), lalu pratinjau dan impor. Data yang diimpor sama persis dengan yang dipratinjau (disimpan di memori maks. 15 menit).

- Hanya `GET`. Respons boleh JSON atau format berkas di atas. Daftar data JSON dicari otomatis (`data`, `items`, `results`, ...) atau tentukan lewat *Lokasi data*.
- Banyak halaman: tautan `next` (header `Link` atau field `next`) diikuti otomatis, atau isi *Parameter halaman* (mis. `page`). Pagination berbasis kursor/token belum didukung. Maks. 1000 halaman, 100 MB, 150 detik.
- Keamanan: API di internet wajib `https://`; `http://` hanya untuk jaringan lokal. Alamat `localhost`/link-local ditolak (set `RAPIG_PULL_ALLOW_LOCAL=1` bila aplikasinya satu server). Redirect tidak diikuti dan halaman berikutnya harus di server yang sama. Token tidak disimpan maupun dicatat di log.

**Export:** nasabah, transaksi, karyawan (CSV atau JSON), atau semua sekaligus (JSON). Dengan *Sertakan data sensitif*, berkas bisa diimpor kembali (backup / pindah database); tanpa itu nomor telepon disamarkan. Setiap export tercatat di log. Berkas hasil export **tidak terenkripsi**. Untuk impor ulang tetap berlaku batas 100 MB / 2.000.000 baris per berkas. Akun pengguna, API key, dan audit trail tidak ikut diexport.

## API Nasabah

Alias `/api/nasabah` mengikuti kebijakan dan scope kelompok data `transactions` (API key + HMAC atau JWT, wajib `X-Timestamp` + `X-Nonce`).

| Method & path | Fungsi |
|---|---|
| `GET /api/nasabah?kota=&kecamatan=&transaksi=ya\|tidak&q=&limit=&offset=` | Daftar nasabah (telepon disamarkan) |
| `GET /api/nasabah/cluster?group_by=kota\|kecamatan\|transaksi` | Jumlah nasabah, sudah transaksi, dan belum per kelompok (filter yang sama berlaku) |
| `GET /api/nasabah/:id` | Satu nasabah |
| `POST /api/nasabah` | Daftarkan: `nama_user, no_telepon, provinsi, kota_kabupaten, kecamatan` |
| `POST /api/nasabah/import` | Migrasi: `{"commit": false, "data": [{nama, no_telepon, kota, kecamatan, status_transaksi}]}`, maks. 1000 baris; `commit: false` = pratinjau |

**Kolom bebas.** Selain kolom tetap, nasabah boleh punya kolom apa saja mengikuti data sumbernya (maks. 50 kolom, 500 karakter per isi). Kolom itu ada di `data_tambahan`:

- Impor (berkas atau `POST /api/nasabah/import`): kolom yang bukan kolom tetap otomatis disimpan. Nama kolom diseragamkan (`Hobi Favorit` → `hobi_favorit`). Untuk nasabah yang sudah ada, hanya kolom yang belum dimiliki yang ditambahkan.
- `POST /api/nasabah` dan `PATCH /transactions/users/:id` menerima `"data_tambahan": {"hobi": "memancing"}`. Pada `PATCH`, isi `null` menghapus kolom.
- Isinya dienkripsi, jadi tidak bisa dipakai untuk filter atau pencarian. Kolom bernama pribadi (NIK, alamat, email, rekening, gaji, tanggal lahir, nomor HP, dan sejenisnya) hanya tampil untuk admin dengan `include_sensitive=1` dan di export dengan data sensitif. Penentuannya berdasarkan **nama kolom**, bukan isinya.
- Bila data punya kolom `jabatan`, `pekerjaan`, atau `divisi`, tambahkan kolom `klaster` bernilai `transaksi` agar baris tidak dianggap karyawan.

Contoh klien siap pakai: [`scripts/nasabah-client.js`](scripts/nasabah-client.js). Berkas besar (CSV/JSON/SQLite) lebih mudah lewat menu **Data**.

### Menghapus data

Dashboard → menu **Data** → kartu **Hapus data**. Pilihan: nasabah (beserta seluruh transaksinya), karyawan, atau semuanya.

Pengamannya berlapis:

1. **Password Anda** diminta ulang, walau sudah login. Salah password → ditolak dan tercatat (`DATA_CLEAR_DENIED`). Maks. 5 percobaan per menit.
2. **Ketik konfirmasi** persis, mis. `HAPUS NASABAH`, dan setujui dialog yang menampilkan jumlah baris yang akan hilang.
3. **Cadangan dulu** (bawaan aktif): baris yang akan dihapus disalin ke skema tersendiri di database yang sama, mis. `cadangan_20261219_101500123`, sehingga ikut dalam `pg_dump`; kolom sensitif tetap terenkripsi dengan master key, tetapi nama dan wilayah tidak. `node scripts/pulihkan-cadangan.js` menampilkan daftarnya, `node scripts/pulihkan-cadangan.js <nama>` mengembalikan, hanya bila data sejenis di database masih kosong. Bila datanya memang harus hilang total, hapus juga skemanya: `DROP SCHEMA <nama> CASCADE`.
4. Hanya **admin** lewat dashboard. Gateway publik tidak punya rute penghapusan sama sekali, jadi API key dan JWT tidak bisa menghapus data.

Yang **tidak** ikut terhapus: audit trail transaksi (isinya hash, bukan data pribadi; rantainya tetap valid dan mencatat `DATA_CLEAR`), akun admin, API key, dan kebijakan. Ledger tetap append-only setelahnya. Penghapusan nasabah berjalan dalam satu transaksi, jadi bila gagal semuanya dikembalikan. ID nasabah dan transaksi dimulai lagi dari 1 setelah database kosong. Selama penghapusan, penulisan data lain menunggu (maks. 5 detik, lalu `503 DB_BUSY`); membaca tetap bisa.

Log dashboard mencatat `DATA_CLEAR_START`, `DATA_CLEAR`, dan jumlah baris yang dihapus.

## Memasukkan data dari aplikasi lain

Ada tiga jalur. Pilih menurut siapa yang memulai pengiriman dan seberapa besar datanya.

| Situasi | Jalur | Ukuran |
|---|---|---|
| Aplikasi lain **mengirim** data ke rapig-core secara berkala atau saat kejadian | **A. Push lewat API** (`POST /api/nasabah`, `POST /api/nasabah/import`) | s.d. 1000 baris per request |
| rapig-core **mengambil** data dari API aplikasi lain | **B. Tarik dari API** (dashboard → Data) | s.d. 100 MB / 2 juta baris |
| Migrasi satu kali dari berkas atau database lama | **C. Impor berkas** (dashboard → Data) | s.d. 100 MB / 2 juta baris |

### A. Push dari aplikasi lain (API)

**Satu nasabah**: `POST /api/nasabah` (lihat [referensi endpoint](#4-referensi-endpoint-prefix-api)). Nomor telepon yang sudah ada dijawab `409 DUPLICATE_PHONE`, jadi aman diulang.

**Banyak nasabah**: `POST /api/nasabah/import`. Selalu **pratinjau dulu** dengan `"commit": false`; tidak ada yang disimpan sampai Anda mengirim ulang dengan `"commit": true`.

```bash
# 1. pratinjau: menjalankan impor lalu membatalkannya
scripts/rapig-curl.sh POST /api/nasabah/import '{
  "commit": false,
  "data": [
    {"nama":"Siti","no_telepon":"081311112222","kota":"Bandung","kecamatan":"Coblong","hobi":"membaca"},
    {"nama":"Joko","no_telepon":"bukan-nomor","kota":"Bandung","kecamatan":"Coblong"}
  ]}'
# → {"committed":false,"totalRows":2,"inserted":1,"updated":0,"skipped":0,"failed":1,
#    "errors":[{"baris":2,"alasan":"no_telepon must be a valid Indonesian mobile number"}]}

# 2. perbaiki baris yang gagal, lalu simpan sungguhan
scripts/rapig-curl.sh POST /api/nasabah/import '{"commit":true,"data":[{"nama":"Siti","no_telepon":"081311112222","kota":"Bandung","kecamatan":"Coblong","hobi":"membaca"}]}'
# → {"committed":true,"totalRows":1,"inserted":1,"updated":0,"skipped":0,"failed":0,"errors":[]}
```

Hal yang perlu diketahui:

- **Nama kolom dikenali otomatis**: `nama`/`name`/`nama_pelanggan` → nama, `no_hp`/`phone`/`telepon` → no_telepon, dan seterusnya. Kolom yang tidak dikenali (`hobi` di atas) disimpan sebagai **kolom bebas** di `data_tambahan` (terenkripsi). Kolom berjudul pribadi (NIK, alamat, rekening, gaji, tanggal lahir) hanya tampil untuk admin.
- **Aman diulang.** Nomor telepon yang sudah ada dilewati (`skipped`) atau hanya ditambah kolom yang belum dimilikinya (`updated`), tidak pernah ditimpa. Jadi kalau request terputus, kirim ulang saja seluruh batch.
- **Batch maksimal 1000 baris** (`413 IMPORT_TOO_MANY_ROWS`). Untuk data lebih besar, potong per 1000 baris atau pakai jalur B/C.
- Jalur ini **hanya untuk profil nasabah**. Transaksi jual/beli dicatat satu per satu lewat `POST /api/transactions/records` (append-only), atau massal lewat impor berkas dengan kolom tanggal + nomor telepon.
- Key bercabang membuat semua nasabah masuk ke cabangnya otomatis.
- Perlu mengubah data nasabah yang sudah ada? `PATCH /api/transactions/users/:id` dengan field yang ingin diganti, atau `"data_tambahan": {"hobi": "memancing"}` (nilai `null` menghapus kolom).

**Mencatat transaksi dari kasir.** Satu `POST /api/transactions/records` per transaksi. Ledger **tidak punya kunci idempotensi**: bila request time-out (`504`) atau jaringan putus, jangan langsung kirim ulang. Cek dulu `GET /api/transactions/users/:id/transactions` apakah transaksinya sudah tercatat, baru kirim ulang bila belum. Klien Python di `scripts/rapig-client.py` memakai `retries=0` untuk kasus ini.

### B. Tarik dari API aplikasi lain (rapig-core yang mengambil)

Dipakai bila aplikasi lain sudah punya API daftar data (pelanggan, karyawan, transaksi) dan Anda ingin menyedotnya ke rapig-core. Langkahnya di dashboard → **Data** → *Tarik dari API aplikasi lain*; rinciannya ada di bagian [Tarik dari API aplikasi lain](#tarik-dari-api-aplikasi-lain) di bawah. Ringkasnya:

1. Isi **URL** endpoint daftar (`GET`), mis. `https://aplikasi.contoh.com/api/customers`.
2. Isi **header autentikasi** bila perlu: nama `Authorization`, isi `Bearer <token aplikasi itu>`. Token tidak disimpan dan tidak masuk log.
3. Isi **Lokasi data** bila daftarnya bukan di tempat yang umum, mis. `data.items`. Isi **Parameter halaman** (mis. `page`) bila API memakai nomor halaman; tautan `next` diikuti otomatis.
4. (Opsional) **Pemetaan kolom** bila nama kolom sumber berbeda, satu per baris `kolom_sumber = kolom_tujuan`:

   ```
   nama_customer = nama
   nomor_ponsel  = no_telepon
   wilayah_kota  = kota
   kolom_tak_perlu = -
   ```
5. Klik **Tarik & pratinjau**, periksa jumlah baris, kolom, dan baris bermasalah, lalu **Impor sekarang**. Yang diimpor persis yang dipratinjau.

Contoh yang diuji: API sumber membalas `{"status":"ok","data":{"items":[…]}}` dengan 2 baris per halaman, dilindungi `Authorization: Bearer …`. Dengan *Lokasi data* `data.items` dan *Parameter halaman* `page`, ketiga halaman ditarik otomatis dan 5 baris terbaca (`member_level` disimpan sebagai kolom bebas).

Batasan: hanya `GET`; API di internet wajib `https://`; alamat `localhost`/link-local ditolak (set `RAPIG_PULL_ALLOW_LOCAL=1` bila aplikasi sumber satu server dengan rapig-core); redirect tidak diikuti; pagination berbasis kursor/token belum didukung. Penarikan hanya berjalan atas permintaan admin; **tidak ada penjadwalan otomatis**. Untuk sinkronisasi rutin, jalur A (aplikasi sumber yang mendorong) lebih cocok.

### C. Impor berkas

Untuk migrasi satu kali (CSV, Excel, JSON, SQLite, dump SQL; boleh `.gz`). Lihat [Import & export database](#import--export-database).

## Memakai API rapig-core dari aplikasi lain

Pola yang disarankan: **aplikasi Anda (server) memanggil gateway**, bukan browser atau aplikasi mobile langsung.

```
 Browser / HP  ──►  Backend aplikasi Anda  ──(API key + HMAC, HTTPS)──►  rapig-core gateway
                    (menyimpan secret)
```

Alasannya: API key dan HMAC secret adalah kredensial penuh untuk cabang itu. Kalau ditanam di aplikasi yang didistribusikan, siapa pun bisa mengambilnya. Biarkan backend Anda yang menandatangani, lalu meneruskan hasilnya ke frontend.

### Daftar periksa integrasi

1. **Buat satu API key per aplikasi** (dan per cabang bila perlu). Beri scope seminimal mungkin. Dengan begitu satu key bocor tidak membuka semuanya, dan bisa dicabut sendiri-sendiri di dashboard (*Akses* → cabut) tanpa mengganggu aplikasi lain.
2. **Simpan secret di environment / secret manager** (`RAPIG_API_KEY`, `RAPIG_HMAC_SECRET`), bukan di kode atau repositori.
3. **Pakai HTTPS** ke gateway. Tanpa TLS, kredensial dan data nasabah lewat sebagai teks biasa.
4. **Sinkronkan jam server** dengan NTP (toleransi 5 menit).
5. **Whitelist IP** server aplikasi Anda di dashboard → Kebijakan → kelompok data yang dipakai (kosong berarti semua IP boleh).
6. **Atur timeout klien** sedikit di atas batas gateway (≥ 15 detik) dan aktifkan **keep-alive** + **gzip**.
7. **Tangani error** sesuai tabel kode: perbaiki sendiri untuk `4xx` (jangan diulang), ulangi dengan jeda untuk `429`/`502`/`503`/`504`.

### Pola pemakaian

**Membaca semua data (sinkronisasi ke sistem Anda).** Daftar dipaginasi dengan `limit`/`offset`; ulangi sampai habis. Untuk pembaruan berkala, saring dengan filter yang tersedia (mis. `kota`, `transaksi=ya`) dan jangan menarik ulang semuanya setiap menit: batas per IP 600 request/menit dan batas per kelompok data berlaku.

```python
from rapig_client import rapig, paginate      # salin scripts/rapig-client.py ke proyek Anda sebagai rapig_client.py

for nasabah in paginate("/api/nasabah", page_size=200, kota="Bandung"):
    simpan_ke_sistem_saya(nasabah)

ringkasan = rapig("GET", "/api/nasabah/cluster?group_by=kecamatan")   # jumlah per wilayah, tanpa menarik baris
```

**Tidak ada webhook.** rapig-core tidak mengirim notifikasi ke aplikasi lain; gunakan polling berkala yang ringan (`/stats`, `/api/nasabah/cluster`, atau daftar dengan filter dan `limit` kecil).

**Menulis data (daftar nasabah, catat transaksi).** Gunakan `POST` seperti di [referensi endpoint](#4-referensi-endpoint-prefix-api). Untuk `POST /records` jangan retry otomatis (lihat bagian A).

**Retry yang benar.** Setiap percobaan ulang harus mengambil **nonce dan timestamp baru** dan menandatangani ulang (klien Python di repo melakukannya). Hormati header `Retry-After` pada `429`. Jangan mengulang `401`, `403`, `404`, `409`, `422`: hasilnya sama.

**Memakai JWT dari sistem pusat.** Untuk karyawan tanpa cabang dan fitur admin, login ke `/auth/token` dengan akun khusus integrasi (buat di *Akses* → *Tambah pengguna*, role `karyawan` bila hanya perlu data karyawan), simpan token di memori, dan perbarui sebelum 1 jam habis.

### Pemecahan masalah

| Gejala | Biasanya karena |
|---|---|
| `401 BAD_SIGNATURE` | Kanonik tidak sama persis: body yang dikirim berbeda dari yang ditandatangani, query string berbeda urutan, `\n` di akhir kanonik, atau secret salah salin (jangan didekode dari hex) |
| `401 STALE_REQUEST` | Jam server aplikasi melenceng > 5 menit, atau `X-Timestamp` dalam detik (harus **milidetik**) |
| `409 REPLAY_DETECTED` | Nonce dipakai ulang; buat nonce baru di setiap request dan setiap retry |
| `403 AUTH_METHOD_NOT_ALLOWED` | Kelompok data itu tidak menerima jenis kredensial yang dipakai (Kebijakan → metode autentikasi) |
| `403 SCOPE_FORBIDDEN` | Key tidak punya scope untuk kelompok data itu; buat key baru dengan scope yang benar |
| `403 IP_NOT_ALLOWED` / `OUTSIDE_OPERATING_HOURS` | Whitelist IP atau jam operasional di Kebijakan |
| `429` padahal aplikasi sepi | Di belakang proxy tanpa `RAPIG_TRUST_PROXY=1`, semua klien terhitung satu IP |
| `404` untuk data yang pasti ada | Key terikat cabang lain; data cabang lain tidak terlihat |
| `504 UPSTREAM_TIMEOUT` | Data engine sedang sibuk (mis. impor besar atau ekspor berjalan); coba lagi di luar jam sibuk |
| Pratinjau impor `failed` | Lihat `errors[].alasan`; nomor harus berformat `08…` dan `no_telepon`, `kota`, `kecamatan` wajib |

## Keamanan akses

- **API key cabang** (terikat cabang) hanya bisa melihat dan mengubah nasabah serta transaksi cabangnya sendiri. Nasabah yang didaftarkan lewat key tersebut otomatis menjadi milik cabang itu. Nasabah tanpa cabang (didaftarkan pusat atau diimpor tanpa kolom `cabang`) hanya terlihat oleh admin dan key tanpa cabang.
- **Sesi** langsung berakhir bila akun dinonaktifkan atau password diganti; logout membatalkan sesi dashboard tersebut.
- **Ganti password** di menu **Akses**.

## Keamanan data

- **No. telepon nasabah** dan **data_sensitif karyawan** dienkripsi dengan AES-256-GCM. Setiap kolom punya kunci turunan HKDF sendiri. Pencarian no. telepon memakai blind index HMAC.
- **`gold_transactions` dan `audit_trail`** bersifat append-only (ditegakkan trigger database). Audit trail dirantai dengan SHA-256 dan bisa diverifikasi dari dashboard.
- **API key** disimpan sebagai hash SHA-256 dan dicocokkan dengan `timingSafeEqual`. Secret HMAC disimpan terenkripsi.
- **Kebijakan** (`config/policies.json`) bisa diubah dari dashboard dan langsung diterapkan lewat IPC + `fs.watch`, tanpa restart. Perubahan bandwidth juga berlaku untuk unduhan yang sedang berjalan.
