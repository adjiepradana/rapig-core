# rapig-core

rapig-core — Native API Gateway & Multi-Cluster DB

Implementasi spesifikasi *Arsitektur API Gateway & Clustering Database* dengan **Node.js murni tanpa dependensi** (`node:http`, `node:stream`, `node:crypto`, `node:sqlite`).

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
         +-----------------+-----------------+
         v                 v                 v
   frontoffice.db    backoffice.db    transactions.db
   karyawan toko     karyawan pusat   nasabah & transaksi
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
       |       |-- jabatan kasir / penaksir / kepala toko --> frontoffice.db
       |       |-- divisi HRD / Finance / Audit / IT / Legal --> backoffice.db
       |       `-- nomor telepon / jual / beli --> transactions.db
       v
  Export --> CSV / JSON (bisa diimpor lagi bila data sensitif disertakan)
```

## Menjalankan

```bash
node --version   # wajib >= 22.13 (node:sqlite tanpa flag)
npm start        # = node main.js
npm test         # unit test (node:test)
npm run demo     # smoke test keamanan end-to-end terhadap gateway yang sedang berjalan
```

Saat pertama kali dijalankan, `main.js` membuat:

- `data/.secrets.json`: master key AES, secret JWT, dan token internal (mode 600). Bisa diganti lewat env `RAPIG_MASTER_KEY`, `RAPIG_JWT_SECRET`, `RAPIG_INTERNAL_TOKEN`.
- `data/bootstrap-credentials.json`: password admin dashboard + API key demo cabang. **Pindahkan isinya ke tempat aman lalu hapus berkasnya.**
- Data demo di ketiga klaster, hanya jika dijalankan dengan `SEED_DEMO=1` (default: database kosong).

| Proses | Alamat | Berkas |
|---|---|---|
| Public API Gateway | `127.0.0.1:8080` (`0.0.0.0` bila TLS aktif) | `gateway/server.js` |
| Multi-Cluster Data Engine | `127.0.0.1:9001` (privat) | `clusters/service.js` |
| Admin Dashboard & Control Plane | `127.0.0.1:3000` | `dashboard/adminServer.js` |

Env lain: `GATEWAY_PORT`, `GATEWAY_HOST` (default lokal saja; terbuka ke jaringan otomatis bila TLS aktif — jangan set `0.0.0.0` tanpa TLS kecuali di dalam VPN atau di belakang proxy HTTPS), `DASHBOARD_HOST` (default 127.0.0.1, buka hanya lewat VPN), `TLS_KEY_PATH` + `TLS_CERT_PATH` (gateway HTTPS), `DASHBOARD_SECURE_COOKIE=1`.

## Alur request di Gateway

`IP whitelist → jam operasional → rate limit per IP → batas unggah (413) → autentikasi → RBAC klaster (403) → nonce anti-replay (409) → rate limit per identitas (429) → proxy dengan AbortSignal.timeout (504) → token bucket egress → audit log + telemetri SSE`

**Hemat bandwidth:** kirim `Accept-Encoding: gzip` agar respons ≥ 1 KB dikompresi (kebanyakan HTTP client, termasuk `fetch` dan OkHttp, sudah melakukannya otomatis). Pakai juga koneksi keep-alive.

**Statistik tetap cepat saat data membesar:** angka ringkasan disimpan di tabel `rollup_users` dan `rollup_ledger` (`clusters/rollups.js`) yang diperbarui otomatis oleh trigger SQLite, jadi dashboard tidak menghitung ulang seluruh ledger. Pada database lama, tabel dan index dibuat sekali saat start pertama (±2 detik per 1 juta transaksi).

## Deployment di belakang proxy

- `RAPIG_TRUST_PROXY=1` — percaya entri **terakhir** `X-Forwarded-For` (yang ditambahkan proxy/ingress Anda) sebagai IP klien, untuk whitelist dan rate limit. Jangan aktifkan jika gateway bisa dijangkau langsung tanpa proxy. Env ini menimpa `global.trustProxy` di policies.
- `RAPIG_HSTS=1` — selalu kirim `Strict-Transport-Security` (dipakai bila ingress TLS tidak meneruskan `X-Forwarded-Proto`).
- `RAPIG_CONFIG_DIR=/data/config` — `policies.json` disalin sekali dari image ke volume, sehingga perubahan dari dashboard tidak hilang saat pod restart. Default baru dari image tidak otomatis menimpa file di volume.

## Autentikasi

**Aplikasi cabang: API key + HMAC.** Setiap request wajib membawa header:

```
X-API-Key:   rek_<keyId>_<secret>
X-Timestamp: <epoch ms>                 (selisih maks. 5 menit)
X-Nonce:     <16–128 karakter url-safe, sekali pakai>
X-Signature: hex(HMAC-SHA256(hmacSecret, METHOD \n PATH+QUERY \n TIMESTAMP \n NONCE \n hex(SHA256(body))))
```

Contoh implementasinya ada di `scripts/demo-client.js` (`signedRequest`). Kunci yang terikat ke sebuah cabang hanya bisa melihat dan mengubah karyawan frontoffice cabangnya sendiri.

**Admin / backoffice: JWT.** `POST /auth/token {"username","password"}` menghasilkan token Bearer (HS256, berlaku 1 jam). Klaster backoffice hanya menerima JWT. Untuk klaster transaksi, `X-Timestamp` dan `X-Nonce` juga wajib dikirim.

## Endpoint (lewat gateway, prefix `/api`)

| Klaster | Endpoint |
|---|---|
| frontoffice | `GET/POST /frontoffice/employees`, `GET/PATCH/DELETE /frontoffice/employees/:id` (DELETE = nonaktifkan), `GET /frontoffice/stats?group_by=provinsi\|kota\|kecamatan\|cabang_toko\|jenis_pekerjaan`. Filter: `provinsi, kota, kecamatan, jenis_pekerjaan, cabang_toko, status_aktif, q` |
| backoffice | `GET/POST /backoffice/employees`, `GET/PATCH/DELETE /backoffice/employees/:id`, `GET /backoffice/stats?group_by=divisi\|asal_kota_kabupaten\|matrix`. `?include_sensitive=1` (khusus admin) mendekripsi `data_sensitif` |
| transactions | `GET/POST /transactions/users` (POST = pendaftaran + log `HANYA_DAFTAR`), `GET/PATCH /transactions/users/:id`, `GET /transactions/users/:id/transactions`, `GET/POST /transactions/records` (`JUAL_EMAS`/`BELI_EMAS`), `GET /transactions/stats`, `GET /transactions/audit[/verify]` (khusus admin) |

Klaster data engine juga menyediakan `GET /internal/analytics/summary`, yang hanya bisa diakses dari dashboard.

## Import & export database

Dashboard → menu **Data**. Terima CSV/TSV, Excel `.xlsx`, JSON (array baris atau objek berisi beberapa array), NDJSON, XML, SQLite, dump SQL, dan semuanya boleh dikompres `.gz`; maks. 100 MB / 2.000.000 baris. Excel lama `.xls`, `.ods`, dan dump biner PostgreSQL belum didukung.

- Format dikenali dari isinya, bukan dari nama berkas. Objek bersarang menjadi kolom berawalan (`pelanggan.nama` → `pelanggan_nama`).
- Excel: semua sheet dibaca; baris terisi pertama tiap sheet adalah judul kolom.
- Dump SQL hanya **dibaca**, tidak pernah dijalankan: baris diambil dari `INSERT ... VALUES` dan `COPY ... FROM stdin`.
- **Pemetaan kolom** (menu Data) mengganti nama kolom sumber, mis. `nomor_ponsel = no_telepon`; `= -` membuang kolom. Nasabah wajib punya `no_telepon`, `kota`, dan `kecamatan`.

Berkas besar butuh waktu dan memori: 100 MB (±1 juta baris) memakan 2–4 menit **per langkah** (pratinjau, lalu impor) dan RAM sekitar 2 GB. **Selama itu data engine tidak melayani request lain**, jadi impor di luar jam operasional. Bila dashboard menyerah setelah 5 menit, impor tetap berjalan di belakang; cek datanya dulu sebelum mengulang (mengulang aman, data yang sudah ada dilewati).

- Tiap baris diarahkan ke klaster dari jabatan/divisi/aktivitasnya; kolom `klaster` dapat dipakai untuk menentukan tujuan secara eksplisit. Daftar kolom yang dikenali ada di halaman Upload Data.
- **Pratinjau** menjalankan impor lalu membatalkannya (rollback), jadi tidak ada yang tersimpan sampai tombol impor ditekan.
- Validasi, enkripsi, dan audit trail sama dengan input manual. NIP, nomor telepon, dan transaksi yang sudah ada dilewati (tidak ditimpa).
- Transaksi jual/beli wajib punya tanggal dan nomor telepon pada baris yang sama (tidak ada penggabungan antar-tabel).

### Tarik dari API aplikasi lain

Dashboard → menu **Data** → *Tarik dari API*. Isi URL, header autentikasi (bila ada), lalu pratinjau dan impor. Data yang diimpor sama persis dengan yang dipratinjau (disimpan di memori maks. 15 menit).

- Hanya `GET`. Respons boleh JSON atau format berkas di atas. Daftar data JSON dicari otomatis (`data`, `items`, `results`, ...) atau tentukan lewat *Lokasi data*.
- Banyak halaman: tautan `next` (header `Link` atau field `next`) diikuti otomatis, atau isi *Parameter halaman* (mis. `page`). Pagination berbasis kursor/token belum didukung. Maks. 1000 halaman, 100 MB, 150 detik.
- Keamanan: API di internet wajib `https://`; `http://` hanya untuk jaringan lokal. Alamat `localhost`/link-local ditolak (set `RAPIG_PULL_ALLOW_LOCAL=1` bila aplikasinya satu server). Redirect tidak diikuti dan halaman berikutnya harus di server yang sama. Token tidak disimpan maupun dicatat di log.

**Export:** nasabah, transaksi, frontoffice, backoffice (CSV atau JSON), atau semua sekaligus (JSON). Dengan *Sertakan data sensitif*, berkas bisa diimpor kembali (backup / pindah database); tanpa itu nomor telepon disamarkan. Setiap export tercatat di log. Berkas hasil export **tidak terenkripsi**. Untuk impor ulang tetap berlaku batas 100 MB / 2.000.000 baris per berkas. Akun pengguna, API key, dan audit trail tidak ikut diexport.

## API Nasabah

Alias `/api/nasabah` mengikuti kebijakan dan scope klaster `transactions` (API key + HMAC atau JWT, wajib `X-Timestamp` + `X-Nonce`).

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

## Keamanan akses

- **API key cabang** (terikat cabang) hanya bisa melihat dan mengubah nasabah serta transaksi cabangnya sendiri. Nasabah yang didaftarkan lewat key tersebut otomatis menjadi milik cabang itu. Nasabah tanpa cabang (didaftarkan pusat atau diimpor tanpa kolom `cabang`) hanya terlihat oleh admin dan key tanpa cabang.
- **Sesi** langsung berakhir bila akun dinonaktifkan atau password diganti; logout membatalkan sesi dashboard tersebut.
- **Ganti password** di menu **Akses**.

## Keamanan data

- **No. telepon nasabah** dan **data_sensitif backoffice** dienkripsi dengan AES-256-GCM. Setiap kolom punya kunci turunan HKDF sendiri. Pencarian no. telepon memakai blind index HMAC.
- **`gold_transactions` dan `audit_trail`** bersifat append-only (ditegakkan trigger SQLite). Audit trail dirantai dengan SHA-256 dan bisa diverifikasi dari dashboard.
- **API key** disimpan sebagai hash SHA-256 dan dicocokkan dengan `timingSafeEqual`. Secret HMAC disimpan terenkripsi.
- **Kebijakan** (`config/policies.json`) bisa diubah dari dashboard dan langsung diterapkan lewat IPC + `fs.watch`, tanpa restart. Perubahan bandwidth juga berlaku untuk unduhan yang sedang berjalan.
