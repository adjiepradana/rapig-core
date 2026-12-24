# Dokumentasi API `rapig-core` (Karyawan, Outlet, Monitoring CS, LMS, Customer Service, Transaksi Ionbit)

Sumber spesifikasi: codebase `rapig-core` branch `main` (skema DB **`v12`**, commit `512ae35`) dan pengecekan endpoint `https://rapig-core.richmee.xyz/`.

> **Penting — Perbedaan URL Dashboard vs API Gateway**
>
> Saat dicek langsung pada `https://rapig-core.richmee.xyz/`:
> - `GET /health` → `404 {"error":"not found"}`
> - `GET /healthz` → `200 {"status":"ok"}`
> - `GET /api/outlets` → `401 {"error":"login required"}`
>
> Artinya domain `https://rapig-core.richmee.xyz/` saat ini mengarah ke **Admin Dashboard (`:3000`)**, **bukan** ke **API Gateway (`:8080`)**.
>
> Semua endpoint konsumsi di dokumentasi ini dilayani oleh **API Gateway (`:8080`)**. Sebelum integrasi dari aplikasi consumer (mis. CRM), pastikan reverse proxy mengarahkan domain/path gateway (contoh `https://api-rapig-core.richmee.xyz` atau routing `/auth/*` & `/api/*` → port `:8080`). Pada seluruh contoh di bawah digunakan placeholder `BASE_URL` = URL API Gateway Anda.

---

## Daftar Isi

1. [Gambaran Kebijakan & Batasan](#1-gambaran-kebijakan--batasan)
2. [Autentikasi & Keamanan](#2-autentikasi--keamanan)
3. [Konvensi Umum, Pagination & Format Error](#3-konvensi-umum-pagination--format-error)
4. [Health Check](#4-health-check)
5. [API Karyawan (`/api/karyawan`)](#5-api-karyawan-apikaryawan)
6. [API Outlet (`/api/outlets`)](#6-api-outlet-apioutlets)
7. [API Monitoring CS (`/api/monitoring-cs`)](#7-api-monitoring-cs-apimonitoring-cs)
8. [API LMS (`/api/lms`)](#8-api-lms-apilms)
9. [API Customer Service & Staff Operasional (`/api/customer-services`)](#9-api-customer-service--staff-operasional-apicustomer-services)
10. [API Transaksi Ionbit (`/api/transactions/ionbit`)](#10-api-transaksi-ionbit-apitransactionsionbit)
11. [Endpoint Control Plane Admin Dashboard](#11-endpoint-control-plane-admin-dashboard)
12. [Catatan Endpoint Tambahan](#12-catatan-endpoint-tambahan)

---

## 1. Gambaran Kebijakan & Batasan

Berdasarkan [config/policies.json](../config/policies.json) (default bawaan; dapat diubah admin dari menu **Kebijakan** tanpa restart):

| Kelompok (`scope`) | Base Path Gateway | Akses API Key | Jam Operasional (WIB) | Rate Limit (per identitas/menit) | Timeout Upstream | Max Body Upload | `ipWhitelistJwt` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `karyawan` | `/api/karyawan` | Baca & Tulis *(sesuai cabang)* | **Aktif: `08:00–21:00`** | `300 req / 60 dtk` | `10.000 ms` | `1 MB` | Lokal/privat (`127.0.0.1/32`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) |
| `outlets` | `/api/outlets` | **Read-only (`GET`)** | Buka 24 jam | `600 req / 60 dtk` | `5.000 ms` | `1 MB` | Semua IP |
| `monitoring_cs` | `/api/monitoring-cs` atau `/api/monitoring_cs` | **Read-only (`GET`)** | Buka 24 jam | `600 req / 60 dtk` | `5.000 ms` | `1 MB` | Semua IP |
| `lms` | `/api/lms` | **Read-only (`GET`)** | Buka 24 jam | `600 req / 60 dtk` | `5.000 ms` | `1 MB` | Semua IP |
| `customer_services` | `/api/customer-services` | **Read-only (`GET`)** | Buka 24 jam | `600 req / 60 dtk` | `5.000 ms` | `1 MB` | Semua IP |
| `transactions` | `/api/transactions` *(incl. `/ionbit`)* | Baca & Tulis *(khusus `/ionbit` read-only)* | Buka 24 jam | `600 req / 60 dtk` | `10.000 ms` | `1 MB` | Semua IP |
| `products` | `/api/products` | **Read-only (`GET`)** | Buka 24 jam | `600 req / 60 dtk` | `5.000 ms` | `1 MB` | Semua IP |

Pengaturan global:
- **Timezone**: `Asia/Jakarta` (WIB)
- **Rate limit global per IP**: `600 req / 60 dtk`
- **Toleransi selisih jam (`maxClockSkewMs`)**: `300.000 ms` (5 menit)
- **`requireNonce`**: `true` pada keempat kelompok (wajib kirim `X-Timestamp` dan `X-Nonce` unik)

> **Catatan `karyawan`**: bila consumer berjalan di luar jam `08:00–21:00 WIB`, request ke `/api/karyawan/*` akan ditolak `403 OUTSIDE_OPERATING_HOURS` kecuali jam operasional diubah di menu **Kebijakan**.

---

## 2. Autentikasi & Keamanan

Semua endpoint `/api/*` wajib menggunakan salah satu metode berikut:

### Opsi A — API Key + HMAC-SHA256 *(direkomendasikan untuk server-to-server / CRM)*

Buat API key melalui Dashboard `https://rapig-core.richmee.xyz/#access` dan centang scope yang dibutuhkan: `karyawan`, `outlets`, `monitoring_cs`, `lms`.

Header wajib pada **setiap request**:

| Header | Format | Keterangan |
| --- | --- | --- |
| `X-API-Key` | `rek_<keyId>_<secret>` | API key aktif dari menu Akses |
| `X-Timestamp` | Unix epoch dalam **milidetik** | Maks. selisih ±5 menit dari waktu server |
| `X-Nonce` | String acak `[A-Za-z0-9_-]{16,128}` | Sekali pakai (disimpan di DB, tidak boleh diulang) |
| `X-Signature` | Hex lowercase SHA-256 (64 karakter) | HMAC-SHA256 atas *canonical string* memakai `hmac_secret` |

#### Rumus *Canonical String* & Signature

```text
canonical = UPPER(METHOD) + "\n"
          + PATH_WITH_QUERY + "\n"
          + X_TIMESTAMP + "\n"
          + X_NONCE + "\n"
          + SHA256_HEX(RAW_REQUEST_BODY)

X-Signature = HMAC_SHA256_HEX(HMAC_SECRET, canonical)
```

- Untuk request tanpa body (`GET`, `HEAD`, `DELETE`), gunakan buffer kosong (`SHA256_HEX("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`).
- `PATH_WITH_QUERY` harus persis sama dengan `req.url` yang dikirim (mis. `/api/outlets?limit=50&offset=0`).

#### Contoh Client (Node.js)

```js
import crypto from 'node:crypto';

const BASE_URL = 'https://<GATEWAY_HOST>';
const API_KEY = process.env.RAPIG_API_KEY;
const HMAC_SECRET = process.env.RAPIG_HMAC_SECRET;

async function rapigRequest(method, pathWithQuery, bodyObj = null) {
  const bodyBuf = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : Buffer.alloc(0);
  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('base64url');
  const bodyHash = crypto.createHash('sha256').update(bodyBuf).digest('hex');
  const canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const signature = crypto.createHmac('sha256', HMAC_SECRET).update(canonical).digest('hex');

  const res = await fetch(`${BASE_URL}${pathWithQuery}`, {
    method,
    headers: {
      'X-API-Key': API_KEY,
      'X-Timestamp': timestamp,
      'X-Nonce': nonce,
      'X-Signature': signature,
      ...(bodyObj ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(bodyObj ? { body: bodyBuf } : {}),
  });
  return res.json();
}

// Contoh:
const outlets = await rapigRequest('GET', '/api/outlets?limit=50&offset=0');
```

#### Pembatasan Cabang (`cabang_toko`)
Jika API key diikat ke satu cabang tertentu (mis. `AEON Delta Mas`), server otomatis membatasi data yang dapat dibaca:
- **Karyawan**: hanya baris dengan `cabang_toko = actor.cabang`. API key *tanpa* ikatan cabang pun tetap **tidak** bisa melihat karyawan dengan `cabang_toko = NULL` (kantor pusat).
- **Outlet**: hanya outlet aktif (`status_aktif = 1`) dengan nama cocok `actor.cabang`.
- **Monitoring CS**: hanya baris yang nama cabangnya cocok `actor.cabang`.
- **LMS**: transaksi hanya yang `outlet_name` cocok `actor.cabang`.

---

### Opsi B — JWT Bearer Token *(untuk user/admin login)*

#### `POST /auth/token`
Rate limit: `10 req / 60 dtk` per IP dan `20 req / 60 dtk` per username.

Request body:
```json
{
  "username": "admin",
  "password": "********"
}
```

Response `200`:
```json
{
  "access_token": "<jwt>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "role": "admin",
  "scopes": ["karyawan", "transactions", "outlets", "customer_services", "monitoring_cs", "products", "lms"]
}
```

Header request selanjutnya:
- `Authorization: Bearer <access_token>`
- `X-Timestamp`: epoch ms *(tetap wajib karena `requireNonce: true`)*
- `X-Nonce`: string acak 16–128 karakter URL-safe

> **Catatan**: Akses `role = 'admin'` melalui JWT juga mengizinkan `?include_sensitive=1` (dekripsi PII) serta operasi tulis (`POST`/`PATCH`/`PUT`/`DELETE`) pada `karyawan` dan `outlets`. Untuk `/api/karyawan`, default `ipWhitelistJwt` hanya mengizinkan IP privat/localhost.

---

## 3. Konvensi Umum, Pagination & Format Error

### Pagination standar
| Query Param | Default | Maksimal | Keterangan |
| --- | --- | --- | --- |
| `limit` | `50` | `500` | Jumlah baris per halaman |
| `offset` | `0` | — | Mulai baris ke-`offset` |

> Khusus `GET /api/outlets`, juga mendukung `page` (mulai `1`) dan `per_page` (default `50`, maks `500`).

### Format respons daftar
```json
{
  "data": [ ... ],
  "total": 167,
  "limit": 50,
  "offset": 0
}
```

### Header respons penting
- `x-request-id`: UUID korelasi log/audit
- `x-ratelimit-ip-limit`, `x-ratelimit-ip-remaining`
- `x-ratelimit-cluster-limit`, `x-ratelimit-cluster-remaining`
- `x-upstream-latency-ms`: latensi data engine internal

### Format error Gateway / Data Engine
```json
{
  "error": {
    "code": "SCOPE_FORBIDDEN",
    "message": "credential is not scoped for cluster \"lms\"",
    "details": []
  },
  "requestId": "6f7d..."
}
```

### Daftar status & kode error umum
| HTTP | `code` | Penyebab |
| --- | --- | --- |
| `400` | `INVALID_ID` / `INVALID_VALUE` / `BAD_PATH` / `NONCE_REQUIRED` / `BAD_NONCE` | Parameter atau header nonce tidak valid |
| `401` | `UNAUTHENTICATED` / `INVALID_API_KEY` / `SIGNATURE_REQUIRED` / `BAD_SIGNATURE` / `STALE_REQUEST` / `SESSION_REVOKED` | Kredensial hilang/salah/kedaluwarsa |
| `403` | `SCOPE_FORBIDDEN` / `FORBIDDEN` / `IP_NOT_ALLOWED` / `OUTSIDE_OPERATING_HOURS` / `AUTH_METHOD_NOT_ALLOWED` | Akses ditolak oleh kebijakan / RBAC |
| `404` | `NOT_FOUND` | Route atau record tidak ditemukan |
| `405` | `METHOD_NOT_ALLOWED` | Method HTTP tidak diizinkan (mis. POST pada API read-only) |
| `409` | `REPLAY_DETECTED` / `DUPLICATE_NIP` / `DUPLICATE_OUTLET` | Nonce pernah dipakai atau data duplikat |
| `413` | `PAYLOAD_TOO_LARGE` | Body melebihi `maxUploadBytes` (default 1 MB) |
| `422` | `VALIDATION_FAILED` | Validasi field body gagal |
| `429` | `RATE_LIMITED` | Melewati batas request (cek header `retry-after`) |
| `502` / `503` / `504` | `BAD_GATEWAY` / `CLUSTER_DISABLED` / `DB_BUSY` / `UPSTREAM_TIMEOUT` | Gangguan sementara / cluster dinonaktifkan |

---

## 4. Health Check

### `GET /health` atau `GET /healthz`
Tanpa autentikasi.

```json
{
  "status": "ok",
  "policiesVersion": 1
}
```

---

## 5. API Karyawan (`/api/karyawan`)

Scope wajib: `karyawan`.  
Catatan privasi: `data_sensitif` (NIK, alamat, rekening, NPWP, gaji, no HP) terenkripsi AES-256-GCM. Hanya `role = 'admin'` yang dapat membaca dengan `?include_sensitive=1` atau menulis `data_sensitif`. API key cabang hanya melihat karyawan pada `cabang_toko`-nya; API key tanpa cabang tetap tidak melihat karyawan kantor pusat (`cabang_toko = NULL`).

### 5.1 Daftar Karyawan
`GET /api/karyawan/employees`

Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` | string | Pencarian `ILIKE` pada `nama_lengkap` atau `nip` |
| `divisi` | string | Exact match divisi |
| `jabatan` | string | Exact match jabatan |
| `kategori_jabatan` | string | Exact match kategori jabatan |
| `cabang_toko` | string | Exact match cabang toko |
| `perusahaan` | string | Exact match perusahaan |
| `provinsi` | string | Exact match provinsi |
| `kota` | string | Exact match kota |
| `kecamatan` | string | Exact match kecamatan |
| `status_aktif` | `0` \| `1` | Filter status aktif *(untuk **API key**, default otomatis **`1`** jika tidak dikirim; kirim `0` untuk nonaktif)* |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: mendekripsi `data_sensitif` |
| `limit`, `offset` | int | Default `50`, maks `500` |

Contoh respons `200`:
```json
{
  "data": [
    {
      "id": 1,
      "nip": "RE001",
      "nama_lengkap": "Budi Santoso",
      "divisi": "Frontliner",
      "jabatan": "Customer Service",
      "kategori_jabatan": null,
      "cabang_toko": "AEON Delta Mas",
      "perusahaan": "PT Raja Emas Indonesia",
      "provinsi": "Jawa Barat",
      "kota": "Bekasi",
      "kecamatan": null,
      "status_aktif": 1,
      "has_data_sensitif": true,
      "created_at": "2026-12-20T05:00:00.000Z",
      "updated_at": "2026-12-20T05:00:00.000Z"
    }
  ],
  "total": 1850,
  "limit": 50,
  "offset": 0
}
```

### 5.2 Detail Karyawan
`GET /api/karyawan/employees/{id}`

Query opsional: `?include_sensitive=1` (khusus JWT `role=admin`).  
Respons `200`: `{ "data": { ... } }`.

### 5.3 Statistik Karyawan
`GET /api/karyawan/stats`

Query parameters:
- `group_by`: `divisi` *(default)* | `jabatan` | `kategori_jabatan` | `cabang_toko` | `perusahaan` | `provinsi` | `kota` | `kecamatan` | `matrix` (`divisi x kota`).
- Mendukung seluruh filter yang sama seperti `GET /api/karyawan/employees`.

Respons `200`:
```json
{
  "group_by": "divisi",
  "data": [
    {
      "key": "Frontliner",
      "total": 1200,
      "aktif": 1190,
      "per_jabatan": {
        "Customer Service": 900,
        "Kepala Toko": 150
      }
    }
  ]
}
```

### 5.4 Tambah Karyawan
`POST /api/karyawan/employees`

Body JSON:
| Field | Wajib | Aturan |
| --- | --- | --- |
| `nip` | Ya | Unik, maks `32`, pola `^[A-Za-z0-9.\-]+$` |
| `nama_lengkap` | Ya | Maks `120` |
| `divisi` | Salah satu* | Maks `80` (`divisi` atau `jabatan` wajib ada) |
| `jabatan` | Salah satu* | Maks `80` |
| `kategori_jabatan` | Tidak | Maks `80` |
| `cabang_toko` | Tidak | Maks `120` (API key wajib sesuai cabang / non-null) |
| `perusahaan` | Tidak | Maks `120` |
| `provinsi` | Tidak | Maks `80` |
| `kota` | Tidak | Maks `120` |
| `kecamatan` | Tidak | Maks `80` |
| `status_aktif` | Tidak | Boolean / `0` / `1` (default `1`) |
| `data_sensitif` | Tidak | Object JSON maks `4096` byte (**hanya admin**, ditolak `403` untuk API key) |

Respons `201`: `{ "data": { ... } }`.

### 5.5 Ubah Karyawan
`PATCH /api/karyawan/employees/{id}` atau `PUT /api/karyawan/employees/{id}`

Body JSON: sebagian field dari `POST` (minimal 1 field).  
Respons `200`: `{ "data": { ... } }`.

### 5.6 Nonaktifkan / Hapus Karyawan
`DELETE /api/karyawan/employees/{id}`
- Default: soft delete (`status_aktif = 0`), respons `200 { "data": { ... } }`.
- `?permanen=1`: hapus permanen (**khusus JWT `role=admin`**), respons `200 { "deleted": <id> }`.

---

## 6. API Outlet (`/api/outlets`)

Scope wajib: `outlets`.  
API key bersifat **read-only** (`GET` saja) dan hanya melihat outlet dengan `status_aktif = 1`. Operasi tulis hanya untuk JWT `role=admin`.

### 6.1 Daftar Outlet
`GET /api/outlets`

Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` / `search` | string | Pencarian `ILIKE` pada `name`, `phone`, `address` |
| `province` / `provinsi` | string | Filter provinsi (case-insensitive) |
| `city_id` / `area_id` | int | Filter ID kota/area |
| `source_type` | enum | `linked` \| `ionbit_only` \| `moncs_only` \| `non_store` \| `manual` |
| `status_aktif` | `0` \| `1` | Khusus admin (API key selalu `1`) |
| `limit`, `offset` | int | Default `50`, maks `500` |
| `page`, `per_page` | int | Alternatif pagination berbasis halaman |

Contoh respons `200`:
```json
{
  "data": [
    {
      "id": 2,
      "external_id": "36",
      "name": "AEON Delta Mas",
      "phone": "0811-1928-9991",
      "address": "AEON Mall Deltamas ...",
      "lat": "-6.35223",
      "long": "107.19737",
      "city": { "id": 12, "name": "Bekasi" },
      "city_id": 12,
      "city_name": "Bekasi",
      "province": "Jawa Barat",
      "status_aktif": 1,
      "crm_created_at": "2024-01-10T00:00:00Z",
      "moncs_branch_id": "uuid-cabang-moncs",
      "rei_branch_id": 36,
      "code": "AEON-DELTAMAS",
      "opening_hours": "10:00 - 22:00",
      "opening_note": null,
      "maps_url": "https://maps.google.com/...",
      "gold_price_per_gram": 1850000,
      "gold_price_updated_at": "2026-12-20T05:00:00.000Z",
      "counter_count": 3,
      "moncs_synced_at": "2026-12-20T05:51:52.056Z",
      "source_type": "linked",
      "karyawan_count": 5,
      "created_at": "2026-12-20T04:00:00.000Z",
      "updated_at": "2026-12-20T05:51:52.056Z"
    }
  ],
  "total": 167,
  "limit": 50,
  "offset": 0
}
```

### 6.2 Detail Outlet
`GET /api/outlets/{id}`

Query opsional:
- `cs_divisi`: default `Frontliner`. Gunakan `all` untuk semua divisi karyawan aktif di cabang tersebut.

Respons `200`: `{ "data": { ...outlet, "customer_services": [{ "id", "name", "divisi", "jabatan" }], "transactions_summary": { "count", "total_nominal", "customers_count", "last_date" } } }`.

### 6.3 Statistik & Klasifikasi Sumber Outlet
`GET /api/outlets/stats`

Respons `200`:
```json
{
  "total": 167,
  "aktif": 167,
  "provinsiCount": 31,
  "bySource": {
    "linked": 146,
    "ionbit_only": 2,
    "moncs_only": 14,
    "non_store": 5,
    "manual": 0
  },
  "byProvinsi": [
    { "key": "DKI Jakarta", "total": 40, "aktif": 40 }
  ],
  "matchedCabangCount": 140,
  "unmatchedCabangCount": 0
}
```
*(Khusus admin juga menyertakan array `unmatchedCabang`.)*

### 6.4 Endpoint Tulis Outlet *(khusus JWT `role=admin`)*
- `POST /api/outlets` — buat outlet baru (`name` wajib; opsional: `external_id`, `phone`, `address`, `lat`, `long`, `city_id`/`city.id`, `city_name`/`city.name`, `province`, `crm_created_at`, `status_aktif`).
- `PATCH /api/outlets/{id}` atau `PUT /api/outlets/{id}` — ubah outlet.
- `DELETE /api/outlets/{id}` — nonaktifkan (`status_aktif = 0`); `?permanen=1` hapus permanen.

### 6.5 Outlet Website Resmi (`rajaemasindonesia.co.id/#lokasi`)
`GET /api/outlets/website`

Endpoint **read-only (`GET` saja)** yang mengembalikan daftar murni **143 toko fisik resmi** hasil crawl `https://rajaemasindonesia.co.id/#lokasi` dari tabel `website_outlets`.  
Menggunakan **scope `outlets`** yang sama, buka **24 jam**, dan mendukung autentikasi **API Key + HMAC-SHA256** atau **JWT Bearer**.

#### Query parameters
| Parameter | Tipe | Default | Keterangan |
| --- | --- | --- | --- |
| `q` / `search` | string | — | Pencarian `ILIKE` pada `nama_outlet`, `alamat`, atau `hp_whatsapp` |
| `linked` | `1`/`true` \| `0`/`false` | — | Filter yang sudah (`1`) / belum (`0`) tertaut ke `outlets.id` |
| `incomplete` | `1` \| `true` | — | Tampilkan hanya baris dengan kolom kosong (`hp_whatsapp`, `jam_operasional`, `catatan`, atau `maps_url`) |
| `limit` / `per_page` | int | `200` | Jumlah baris per halaman (maks `500` — default `200` agar seluruh 143 outlet cukup 1 request) |
| `offset` / `page` | int | `0` / `1` | Posisi awal data atau nomor halaman |

#### Contoh respons `200`
```json
{
  "data": [
    {
      "nomor": 1,
      "nama_outlet": "Jakarta Utara - Batavia PIK",
      "alamat": "Rukan Golf Island Blok C No.36, Pantai Indah Kapuk, Jakarta Utara.",
      "hp_whatsapp": "0822-9999-5125",
      "wa_url": "https://wa.me/6282299995125",
      "jam_operasional": "10.00 - 21.00 WIB",
      "catatan": "BUKA SETIAP HARI",
      "maps_url": "https://maps.app.goo.gl/3XNo4DWb8LheRtPu9",
      "outlet_id": 9,
      "source_url": "https://rajaemasindonesia.co.id/",
      "synced_at": "2026-12-21T12:40:00.000Z"
    }
  ],
  "total": 143,
  "limit": 200,
  "offset": 0,
  "stats": {
    "total": 143,
    "with_hp": 143,
    "with_hours": 141,
    "with_note": 143,
    "with_maps": 142,
    "linked_count": 130,
    "last_synced_at": "2026-12-21T12:40:00.000Z",
    "last_status": "ok",
    "last_error": null
  }
}
```

> **Catatan integrasi CRM**:
> - Field `outlet_id` bersifat opsional (berisi `outlets.id` bila cocok otomatis lewat nomor WA atau nama cabang, `null` bila belum tertaut). Gunakan `GET /api/outlets/{outlet_id}` bila butuh data operasional tambahan (harga emas, jumlah counter, daftar CS, koordinat `lat`/`long`, transaksi).
> - Sebelum endpoint ini mengembalikan 143 baris, admin wajib menjalankan sinkronisasi sekali dari Dashboard **Outlet → Outlet Website → Sync & Simpan** (atau `POST /api/website-outlets/sync`).

#### Contoh pemanggilan (Node.js — API Key + HMAC-SHA256)
```js
import crypto from 'node:crypto';

const BASE_URL = 'https://<GATEWAY_HOST>';
const API_KEY = process.env.RAPIG_API_KEY;       // wajib punya scope "outlets"
const HMAC_SECRET = process.env.RAPIG_HMAC_SECRET;

const pathWithQuery = '/api/outlets/website?limit=200';
const timestamp = String(Date.now());
const nonce = crypto.randomBytes(16).toString('base64url');
const bodyHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
const canonical = `GET\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
const signature = crypto.createHmac('sha256', HMAC_SECRET).update(canonical).digest('hex');

const res = await fetch(`${BASE_URL}${pathWithQuery}`, {
  method: 'GET',
  headers: {
    'X-API-Key': API_KEY,
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': signature,
  },
});
const { data, total, stats } = await res.json();
```

#### Error khusus endpoint ini
- `405 METHOD_NOT_ALLOWED`: selain `GET` (endpoint bersifat read-only).
- `403 SCOPE_FORBIDDEN`: API key belum dicentang scope **`outlets`**.

---

## 7. API Monitoring CS (`/api/monitoring-cs`)

Scope wajib: `monitoring_cs`.  
Alias path: `/api/monitoring-cs/*` atau `/api/monitoring_cs/*`.  
Seluruh endpoint **read-only (`GET` saja)**. PII (`nik`, `id_number`, `birth_date`, `address`, `phone`, `customer_snapshot`) selalu disamarkan kecuali JWT `role=admin` menambahkan `?include_sensitive=1`.

### 7.1 Pelanggan Monitoring CS

#### `GET /api/monitoring-cs/customers`
Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` | string | Pencarian `ILIKE` pada `name` |
| `phone` | string | Exact lookup via blind index E.164 |
| `nik` | string | Exact lookup via NIK asli atau `nik_idx` (64 hex SHA-256) |
| `verified` | `1`/`true` \| `0`/`false` | Filter `identity_verified` |
| `google_reviewed` | `1`/`true` \| `0`/`false` | Filter status review Google Maps |
| `branch` | string | Cocokkan `code`, `id` (UUID), atau `crm_outlet_id` |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: buka `nik`, `id_number`, `birth_date`, `address`, `phone`, `phone_e164` |
| `limit`, `offset` | int | Default `50`, maks `500` |

#### `GET /api/monitoring-cs/customers/{nik_atau_nik_idx}`
Mengambil detail satu pelanggan berdasarkan `nik_idx` (64 hex) atau NIK asli. Mendukung `?include_sensitive=1` untuk admin.

Field utama: `nik_idx`, `nik` *(masked)*, `id_type`, `nationality`, `name`, `phone` *(masked)*, `identity_verified`, `identity`, `first_visit_at`, `last_visit_at`, `first_branch`, `last_branch`, `branches_visited`, `last_staff`, `acquisition_source`, `last_cancellation`, `stats`, `review`, `transaction_user_id`, `created_at`, `updated_at`, `synced_at`.

### 7.2 Google Reviews

#### `GET /api/monitoring-cs/google-reviews` *(alias: `google_reviews`)*
Query parameters: `q`, `status` (`sudah` | `diminta` | `belum`), `reviewed` (`1`/`0`/`true`/`false`), `phone`, `nik`, `branch`, `limit`, `offset`.

Field utama: `nik_idx`, `nik` *(masked)*, `id_type`, `name`, `phone` *(masked)*, `ionbit_customer_id`, `google_reviewed`, `status`, `status_label`, `known_from`, `reviewed_at`, `reviewed_visit`, `proof_url`, `last_requested_at`, `visit_count`, `last_visit_at`, `last_branch`, `updated_at`, `synced_at`.

#### `GET /api/monitoring-cs/google-reviews/stats`
Respons `200`: `{ "total", "sudah", "diminta", "belum", "with_proof", "byBranch": [{ "key", "total", "sudah", "diminta", "belum" }] }`.

### 7.3 Kunjungan / Transaksi (`visits`)

#### `GET /api/monitoring-cs/visits`
Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` | string | Pencarian nomor nota (`number`) atau `customer_name` |
| `branch` | string | Cocokkan `code`, `branch_id`, atau `crm_outlet_id` |
| `type` | string | `jual` \| `cek` \| `beli` \| `tukar` |
| `status` | csv | Satu atau lebih status dipisah koma (mis. `lunas,dibayar`) |
| `outcome` | csv | `sold` \| `checked` \| `cancelled_by_customer` \| `cancelled` \| `in_progress` |
| `reason_code` | string | Filter kode alasan pembatalan |
| `customer_nik` | string | NIK asli atau `nik_idx` |
| `from`, `to` | ISO string | Filter rentang `moncs_created_at` (`>= from`, `< to`) |
| `exclude_invalidated` | `1` \| `true` | Kecualikan nota yang di-invalidate |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: buka `customer_snapshot` |
| `limit`, `offset` | int | Default `50`, maks `500` |

#### `GET /api/monitoring-cs/visits/{id_atau_nomor_nota}`
Mendukung UUID kunjungan atau nomor nota (format `RE-2026-...` otomatis dinormalisasi ke `RE/2026/...`).  
Mengembalikan seluruh field ringkasan + detail lengkap: `price_list`, `survey`, `identity_check`, `ownership`, `documents`, `items`, `purchased_bars`, `approved_at`, `signed_at`, `paid_at`, `received_at`, `whatsapp_sent_at`.

#### `GET /api/monitoring-cs/visits/stats`
Respons `200`: `total`, `invalidated`, `sold_count`, `checked_count`, `cancelled_count`, `jual_count`, `jual_total_nominal`, `beli_count`, `beli_total_nominal`, dan `topCancellationReasons` *(mengecualikan `reason_code = 'salah_input'`)*.

### 7.4 Panggilan Antrian (`queue-calls`)

#### `GET /api/monitoring-cs/queue-calls` *(alias: `queue_calls`)*
Query parameters: `branch`, `status` (csv: `called,served,superseded,cancelled`), `ticket`, `customer_nik`, `from`, `to` (`called_at`), `limit`, `offset`.

#### `GET /api/monitoring-cs/queue-calls/stats`
Respons `200`: `total`, `served`, `called`, `superseded`, `cancelled`, `total_recalls`, `avg_wait_seconds`.

### 7.5 Cutoffs & Analitik Gabungan (Ionbit + Monitoring CS)

#### `GET /api/monitoring-cs/cutoffs`
Daftar titik potong transisi cabang dari Ionbit ke Monitoring CS (`branch_cutoffs`).

#### `GET /api/monitoring-cs/analytics/combined`
Menggabungkan data transaksi Ionbit (`gold_transactions` **sebelum** `moncs_started_at`) dan Monitoring CS (`moncs_visits` `outcome = 'sold'` **sejak** `moncs_started_at`) per cabang tanpa *double-counting*.

Respons `200`:
```json
{
  "totals": {
    "ionbit_jual_nominal": 0,
    "ionbit_beli_nominal": 0,
    "moncs_jual_nominal": 0,
    "moncs_beli_nominal": 0,
    "total_jual_count": 0,
    "total_jual_nominal": 0,
    "total_beli_count": 0,
    "total_beli_nominal": 0
  },
  "cutoffsConfigured": 0,
  "branches": [ ... ]
}
```

### 7.6 Kunjungan Ionbit (`ionbit-visits`, Monitoring CS v1.11.0)

#### `GET /api/monitoring-cs/ionbit-visits` *(alias: `ionbit_visits`)*
Data kunjungan historis dari Monitoring CS (`moncs_ionbit_visits`). Nomor HP selalu disamarkan kecuali JWT `role=admin` menambahkan `?include_sensitive=1`.

Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `ionbit_outlet_id` | int | Exact match ID outlet Ionbit |
| `ionbit_customer_id` | int | Exact match ID customer Ionbit |
| `phone` | string | Pencarian blind index nomor HP (dinormalisasi ke E.164) |
| `nik` | string | Pencarian blind index NIK atau SHA-256 hex 64 karakter |
| `date_from`, `date_to` | string (`YYYY-MM-DD`) | Filter rentang kolom `visit_date` |
| `include_deleted` | `1` \| `true` | Sertakan baris dengan `deleted = 1` (default disembunyikan) |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: dekripsi nomor HP |
| `limit`, `offset` | int | Default `50`, maks `500` |

#### `GET /api/monitoring-cs/ionbit-visits/stats`
Respons `200`: `total`, `deleted_count`, `date_suspect_count`, `linked_nik_count`, `total_transactions`, `total_nominal`, `grand_total_nominal`.

---

## 8. API LMS (`/api/lms`)

Scope wajib: `lms`.  
Seluruh endpoint **read-only (`GET` saja)** membaca arsip snapshot LMS Ionbit (`lms_snapshots`) dan transaksi LMS (`lms_transactions`). Nomor telepon nasabah selalu disamarkan kecuali JWT `role=admin` menambahkan `?include_sensitive=1`.

### 8.1 Status & Daftar Snapshot

#### `GET /api/lms/status`
Status konfigurasi env Ionbit, daftar 50 snapshot terbaru, total `lms_transactions`, dan sinkronisasi yang sedang berjalan.

```json
{
  "configured": true,
  "baseUrl": "https://emas-crm.ionbit.id/api/v1",
  "snapshots": [
    {
      "id": 1,
      "kind": "dashboard_statistics",
      "range_key": "this_month",
      "model_type": "",
      "row_count": 1,
      "synced_at": "2026-12-20T09:00:00.000Z"
    }
  ],
  "transactionsCount": 0,
  "running": []
}
```

#### `GET /api/lms/snapshots`
Daftar maks. 100 metadata snapshot terbaru (`id`, `kind`, `range_key`, `model_type`, `row_count`, `synced_at`).

#### `GET /api/lms/snapshots/{kind}`
Ambil isi snapshot terbaru untuk `kind` tertentu (`dashboard_statistics` | `app_download` | `google_review` | `combined` | `leaderboard`).  
Query opsional: `range_key` (alias `range_date`), `model_type`.

### 8.2 Endpoint Snapshot Spesifik
Semua endpoint di bawah menerima query opsional `range_key` / `range_date` (mis. `this_month`, `last_month`, `all_time`, atau `YYYY-MM-DD..YYYY-MM-DD`) dan `model_type` (khusus leaderboard: `1` | `2` | `3` | `4`):

| Endpoint | `kind` snapshot |
| --- | --- |
| `GET /api/lms/dashboard/statistics` | `dashboard_statistics` |
| `GET /api/lms/statistics/app-download` | `app_download` |
| `GET /api/lms/statistics/google-review` | `google_review` |
| `GET /api/lms/statistics/combined` | `combined` |
| `GET /api/lms/leaderboard` | `leaderboard` |

Format respons `200`:
```json
{
  "data": { ... },
  "meta": { ... },
  "kind": "dashboard_statistics",
  "range_key": "this_month",
  "model_type": "",
  "row_count": 1,
  "synced_at": "2026-12-20T09:00:00.000Z"
}
```
*(Jika snapshot belum pernah disinkronkan: `data` bernilai `null` untuk `dashboard_statistics` atau `[]` untuk jenis lain, dan `synced_at: null`.)*

### 8.3 Transaksi LMS

#### `GET /api/lms/transactions`
Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` | string | Pencarian `ILIKE` pada `transaction_code`, `customer_name`, atau `cs_name` |
| `cs_id` | string | Exact match `cs_external_id` |
| `outlet_id` | string | Exact match `outlet_external_id` |
| `download` / `customer_download_app` | `1`/`true` \| `0`/`false` | Filter unduh aplikasi |
| `review` / `customer_review_google_maps` | `1`/`true` \| `0`/`false` | Filter review Google Maps |
| `from`, `to` | string (`YYYY-MM-DD`) | Filter rentang kolom `date` (`>= from`, `<= to`) |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: dekripsi `customer.phone` |
| `limit`, `offset` | int | Default `50`, maks `500` |

Contoh item respons `200`:
```json
{
  "id": 12345,
  "transaction_code": "TRX-001",
  "date": "2026-12-20",
  "total_transaction": 5000000,
  "grand_total_transaction": 5000000,
  "qty": 1,
  "customer_download_app": true,
  "customer_review_google_maps": false,
  "cs_rating": 5,
  "cs_comment": "Pelayanan ramah",
  "customer_service": { "id": "10", "name": "Siti", "email": "siti@rajaemas.id" },
  "outlet": { "id": "36", "name": "AEON Delta Mas" },
  "customer": { "id": "999", "name": "Andi", "phone": "0812****7890" },
  "product": { "id": "1", "name": "LM 1 Gr", "sku": "LM-1" },
  "created_at": "2026-12-20T04:00:00Z",
  "synced_at": "2026-12-20T09:00:00.000Z"
}
```

#### `GET /api/lms/transactions/stats`
Respons `200`:
```json
{
  "total": 100,
  "total_nominal": 500000000,
  "download_count": 70,
  "review_count": 45,
  "avg_rating": 4.85,
  "total_ratings": 80
}
```

---

## 9. API Customer Service & Staff Operasional (`/api/customer-services`)

Scope wajib: `customer_services`.  
Data bersumber dari **API Staff (`api-staff.rajaemas.cloud/api/staff`)** yang dikelompokkan ke **6 cluster operasional resmi** (hanya karyawan asli ber-NIP; akun generik tanpa NIP tidak dimasukkan):
- Frontliner: `cs` (`CS`), `koordinator` (`Koordinator`), `vice_head` (`Vice Head`), `headstore` (`Head Store`)
- Support operasional: `finance` (mempertahankan **`jabatan` HR asli** seperti `Staff`, `Manager (MG)`, `Manager Assistant`, `Leader Area`), `checker` (mempertahankan `jabatan` HR asli)

API key bersifat **read-only (`GET` saja)** dan hanya melihat baris dengan `status_aktif = 1`. Operasi tulis hanya untuk JWT `role=admin`.

### 9.1 Daftar Staff Operasional / Customer Service
`GET /api/customer-services`

Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` / `search` | string | Pencarian `ILIKE` pada `name`, `email`, `nip`, atau `outlet_name` |
| `role` | enum | `cs` \| `koordinator` \| `vice_head` \| `headstore` \| `finance` \| `checker` |
| `jabatan` | string | Exact match jabatan (case-insensitive) |
| `cabang` / `outlet_name` | string | Pencarian `ILIKE` pada nama cabang/outlet |
| `outlet_id` / `outlet_external_id` | string | Exact match ID outlet Ionbit |
| `email` | string | Exact match email (case-insensitive) |
| `has_outlet` | `1`/`true` \| `0`/`false` | Filter baris yang ter-link / tanpa outlet |
| `status_aktif` | `0` \| `1` | Khusus admin (API key selalu `1`) |
| `limit`, `offset` | int | Default `50`, maks `500` |
| `page`, `per_page` | int | Alternatif pagination berbasis halaman |

Contoh respons `200`:
```json
{
  "data": [
    {
      "id": 1,
      "external_id": null,
      "moncs_staff_id": null,
      "nip": "EMA.1023004",
      "name": "Aan Amanah",
      "email": null,
      "outlet": { "id": null, "name": "RAJA EMAS - PUSAT" },
      "outlet_external_id": null,
      "outlet_name": "RAJA EMAS - PUSAT",
      "jabatan": "Staff",
      "role": "finance",
      "karyawan_id": 120,
      "crm_created_at": null,
      "status_aktif": 1,
      "created_at": "2026-12-22T02:00:00.000Z",
      "updated_at": "2026-12-22T02:55:08.000Z"
    }
  ],
  "total": 1313,
  "limit": 50,
  "offset": 0
}
```

### 9.2 Detail & Statistik
- `GET /api/customer-services/{id}` — detail 1 record (`{ "data": { ... } }`).
- `GET /api/customer-services/stats` — respons `200`:
  ```json
  {
    "total": 1313,
    "aktif": 1313,
    "linkedOutlet": 1313,
    "withoutOutlet": 0,
    "withoutEmail": 12,
    "linkedMoncs": 0,
    "byRole": { "cs": 1085, "koordinator": 154, "vice_head": 24, "headstore": 32, "finance": 12, "checker": 6, "lainnya": 0 },
    "byRoleAktif": { "cs": 1085, "koordinator": 154, "vice_head": 24, "headstore": 32, "finance": 12, "checker": 6, "lainnya": 0 }
  }
  ```

### 9.3 Endpoint Tulis *(khusus JWT `role=admin`)*
- `POST /api/customer-services` — tambah manual (`name` wajib).
- `PATCH /api/customer-services/{id}` atau `PUT /api/customer-services/{id}` — ubah data / `status_aktif`.
- `DELETE /api/customer-services/{id}` — nonaktifkan (`?permanen=1` hapus permanen).

---

## 10. API Transaksi Ionbit (`/api/transactions/ionbit`)

Scope wajib: `transactions`.  
Membaca tabel pendamping **`ionbit_transaction_meta`** (hasil sync `GET /transactions?include_type_6=1` dari Ionbit, **tanpa mengubah** ledger append-only `gold_transactions`). Seluruh endpoint bersifat **read-only (`GET` saja)**. Nomor telepon nasabah selalu disamarkan kecuali JWT `role=admin` menambahkan `?include_sensitive=1`.

### 10.1 Daftar Transaksi Ionbit
`GET /api/transactions/ionbit`

Query parameters:
| Parameter | Tipe | Keterangan |
| --- | --- | --- |
| `q` | string | Pencarian `ILIKE` pada `transaction_code`, `customer_name`, atau `product_name` |
| `channel` | enum | `app` (`42`) \| `tiktok_shop` (`45`) \| `shopee` (`44`,`69`) \| `marketplace` (`44`,`45`,`69`) \| `online` (`42`,`44`,`45`,`69`) \| `offline` (toko fisik) |
| `outlet_id` | string | Exact match `outlet_external_id` |
| `transaction_type_id` | int | Filter tipe transaksi (mis. `6` = Beli, `1` = Jual) |
| `reference_id` | int | Filter sumber referensi |
| `cs_id` | string | Exact match `cs_external_id` |
| `customer_id` | string | Exact match `customer_external_id` |
| `download` / `customer_download_app` | `1`/`true` \| `0`/`false` | Filter status download aplikasi |
| `from`, `to` | string (`YYYY-MM-DD`) | Filter rentang kolom `date` (`>= from`, `<= to`) |
| `include_sensitive` | `1` | Khusus JWT `role=admin`: dekripsi `customer.phone` |
| `limit`, `offset` | int | Default `50`, maks `500` |

### 10.2 Detail & Statistik per Channel
- `GET /api/transactions/ionbit/{id}` — detail lengkap 1 transaksi (`{ "data": { ... } }`).
- `GET /api/transactions/ionbit/stats` — mendukung seluruh filter di atas; respons `200` berisi `total`, `total_nominal`, `grand_total_nominal`, `total_bonus`, `total_qty`, `download_count`, `avg_rating`, `total_ratings`, `byChannel`, `byType`, dan `byReference`.

---

## 11. Endpoint Control Plane Admin Dashboard

Endpoint berikut dilayani **Admin Dashboard (`:3000` / lokal `:3001`)** menggunakan sesi login admin (bukan API Key Gateway):

| Kelompok | Method & Path | Keterangan |
| --- | --- | --- |
| Staff / CS | `GET /api/staff-cs/status` | Status konfigurasi `STAFF_API_KEY` & sync terakhir |
| Staff / CS | `POST /api/staff-cs/sync` | Tarik `GET /api/staff` (timeout 90 dtk, proxy 120 dtk) → upsert `karyawan` → soft-deactivate NIP yang hilang (guard `>= 80%`) → guard kolom bergeser (`HTTP 502`) → cluster 6 role `#cs` |
| Staff / CS | `POST /api/staff-cs/sync-local` | Re-cluster `#cs` dari tabel `karyawan` lokal (0 request keluar) |
| Staff / CS | `POST /api/staff-cs/prune-ionbit` | Hapus baris CS Ionbit lama tanpa NIP dan tanpa `moncs_staff_id` |
| Transaksi Ionbit | `GET /api/ionbit-tx/status` | Status backfill, auto-sync, cursor, `countByChannel`, `nominalByChannel`, dan `progress` |
| Transaksi Ionbit | `GET /api/ionbit-tx/progress` | Snapshot progres in-memory ringan (**0 query DB**, dipakai polling bar ETA) |
| Transaksi Ionbit | `POST /api/ionbit-tx/sync` | Jalankan batch sync `mode='backfill'` (cursor `transactions_backfill`, terpisah dari auto-sync `today`) |
| Transaksi Ionbit | `POST /api/ionbit-tx/stop` | *Graceful stop* setelah halaman berjalan selesai & cursor tersimpan |
| Transaksi Ionbit | `POST /api/ionbit-tx/reset-cursor` | Reset cursor `transactions_backfill` saja |
| Outlet Website | `GET /api/website-outlets/preview` | Preview hasil crawl `rajaemasindonesia.co.id/#lokasi` tanpa menulis DB |
| Outlet Website | `POST /api/website-outlets/sync` | Simpan & tautkan 143 outlet resmi ke `website_outlets` |

---

## 12. Catatan Endpoint Tambahan

Di luar cakupan utama di atas, Gateway `rapig-core` juga menyediakan:
- `GET /api/transactions/*` & alias `/api/nasabah/*` (scope `transactions` — `transaction_users` & ledger `gold_transactions`)
- `GET /api/products/*` (scope `products`)
- Kompatibilitas Monitoring CS v1 (aktif hanya bila `COMPAT_V1_API_KEY` diset): `GET /api/v1/outlets` dan `GET /api/v1/customer-services` menggunakan header `X-API-Key` statis tanpa HMAC.
