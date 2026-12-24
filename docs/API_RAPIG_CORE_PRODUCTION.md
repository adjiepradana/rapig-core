# Dokumentasi API Production — `rapig-core`

> **Diverifikasi langsung terhadap server Production pada `2026-12-24 09:22 WIB` (read-only).**  
> Seluruh kredensial, API key, secret HMAC, dan password **tidak dicantumkan** di dokumen ini.

---

## Ringkasan Arsitektur & URL

| Layanan | URL Production | Port Internal | Status Live |
| --- | --- | --- | --- |
| **API Gateway** *(untuk CRM, aplikasi consumer, server-to-server)* | `https://api-rapig.rajaemas.cloud` | `:8080` | `GET /health` → **`200`** `{"status":"ok","policiesVersion":1}` |
| **Admin Dashboard** *(khusus admin UI, bukan untuk consumer API)* | `https://rapig-core.rajaemas.cloud` | `:3000` | `GET /healthz` → **`200`**, `GET /health` → **`404`** |

- Build Dashboard yang sedang aktif di production: `app.js?v=d89133b1d68c`, `style.css?v=3c0a10d7d39c` (setara `upstream/main` commit `6c81b40`).
- Gunakan **`https://api-rapig.rajaemas.cloud`** sebagai `BASE_URL` untuk seluruh request API consumer.

---

## Daftar Isi

1. [Autentikasi & Header Wajib](#1-autentikasi--header-wajib)
2. [Kebijakan Gateway Production (`policiesVersion: 1`)](#2-kebijakan-gateway-production-policiesversion-1)
3. [Konvensi Umum, Pagination & Format Error](#3-konvensi-umum-pagination--format-error)
4. [Snapshot Data Live Production](#4-snapshot-data-live-production)
5. [Referensi Lengkap Endpoint Gateway](#5-referensi-lengkap-endpoint-gateway)
   - [Health Check](#51-health-check)
   - [Karyawan (`/api/karyawan`)](#52-karyawan-apikaryawan)
   - [Outlet & Outlet Website (`/api/outlets`)](#53-outlet--outlet-website-apioutlets)
   - [Customer Service & Staff Operasional (`/api/customer-services`)](#54-customer-service--staff-operasional-apicustomer-services)
   - [Produk (`/api/products`)](#55-produk-apiproducts)
   - [Transaksi & Nasabah (`/api/transactions`, `/api/nasabah`)](#56-transaksi--nasabah-apitransactions-apinasabah)
   - [Transaksi Ionbit (`/api/transactions/ionbit`)](#57-transaksi-ionbit-apitransactionsionbit)
   - [Monitoring CS (`/api/monitoring-cs`)](#58-monitoring-cs-apimonitoring-cs)
   - [LMS (`/api/lms`)](#59-lms-apilms)
6. [Daftar Scope API Key Terdaftar (Tanpa Secret)](#6-daftar-scope-api-key-terdaftar-tanpa-secret)
7. [Status Sinkronisasi & Temuan Penting Production](#7-status-sinkronisasi--temuan-penting-production)

---

## 1. Autentikasi & Header Wajib

Semua endpoint `/api/*` di `https://api-rapig.rajaemas.cloud` **wajib** memakai salah satu metode di bawah:

### Opsi A — API Key + HMAC-SHA256 *(direkomendasikan untuk CRM / server-to-server)*

Buat atau kelola API Key di Dashboard `https://rapig-core.rajaemas.cloud/#access`.

| Header | Format | Wajib |
| --- | --- | --- |
| `X-API-Key` | `rek_<keyId>_<secret>` | Ya |
| `X-Timestamp` | Unix epoch **milidetik** (toleransi ±5 menit) | Ya |
| `X-Nonce` | String acak unik `[A-Za-z0-9_-]{16,128}` | Ya |
| `X-Signature` | HMAC-SHA256 hex lowercase (64 karakter) | Ya |

**Rumus Signature:**
```text
canonical = UPPER(METHOD) + "\n"
          + PATH_WITH_QUERY + "\n"
          + X_TIMESTAMP + "\n"
          + X_NONCE + "\n"
          + SHA256_HEX(RAW_REQUEST_BODY)

X-Signature = HMAC_SHA256_HEX(HMAC_SECRET, canonical)
```
- Untuk request tanpa body (`GET`, `DELETE`), `SHA256_HEX("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- `PATH_WITH_QUERY` harus persis sama dengan URL path + query string yang dikirim.

**Contoh Client Node.js (HMAC-SHA256):**
```js
import crypto from 'node:crypto';

const BASE_URL = 'https://api-rapig.rajaemas.cloud';
const API_KEY = process.env.RAPIG_API_KEY;
const HMAC_SECRET = process.env.RAPIG_HMAC_SECRET;

export async function rapigGet(pathWithQuery) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('base64url');
  const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const canonical = `GET\n${pathWithQuery}\n${timestamp}\n${nonce}\n${emptyHash}`;
  const signature = crypto.createHmac('sha256', HMAC_SECRET).update(canonical).digest('hex');

  const res = await fetch(`${BASE_URL}${pathWithQuery}`, {
    headers: {
      'X-API-Key': API_KEY,
      'X-Timestamp': timestamp,
      'X-Nonce': nonce,
      'X-Signature': signature,
    },
  });
  return res.json();
}

// Contoh pemakaian:
// await rapigGet('/api/outlets/website');
// await rapigGet('/api/transactions/ionbit?channel=shopee&limit=50');
// await rapigGet('/api/customer-services?role=cs&limit=50');
```

### Opsi B — JWT Bearer Token *(untuk admin / integrasi internal)*

```bash
curl -sS -X POST https://api-rapig.rajaemas.cloud/auth/token \
  -H "Content-Type: application/json" \
  -d '{"username":"<ADMIN_USER>","password":"<ADMIN_PASS>"}'
```

Respons `200`:
```json
{
  "access_token": "<jwt>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "role": "admin",
  "scopes": ["karyawan", "transactions", "outlets", "customer_services", "monitoring_cs", "products", "lms"]
}
```

Header wajib pada setiap request berikutnya *(tetap butuh `X-Timestamp` & `X-Nonce` karena `requireNonce: true`)*:
- `Authorization: Bearer <access_token>`
- `X-Timestamp: <epoch_ms>`
- `X-Nonce: <random_16_128_chars>`

---

## 2. Kebijakan Gateway Production (`policiesVersion: 1`)

Terverifikasi langsung dari `/api/policies` pada `2026-12-24`:

| Scope (`cluster`) | Enabled | Jam Operasional (WIB) | Rate Limit / Identitas | Rate Limit IP | `requireNonce` | `ipWhitelistJwt` | Akses API Key |
| --- | :---: | --- | --- | --- | :---: | --- | --- |
| `karyawan` | Ya | **`08:00–21:00` (AKTIF)** | `300 / mnt` | `600 / mnt` | Ya | Lokal/privat (`127.0.0.1/32`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) | Baca & Tulis *(cabang)* |
| `transactions` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | Baca & Tulis *(`/ionbit` read-only)* |
| `outlets` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | **Read-only (`GET`)** |
| `customer_services` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | **Read-only (`GET`)** |
| `monitoring_cs` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | **Read-only (`GET`)** |
| `products` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | **Read-only (`GET`)** |
| `lms` | Ya | 24 jam | `600 / mnt` | `600 / mnt` | Ya | Semua IP | **Read-only (`GET`)** |

> **Perhatian `karyawan`:** request di luar `08:00–21:00 WIB` ditolak `403 OUTSIDE_OPERATING_HOURS` kecuali jam operasional diubah di menu **Kebijakan** Dashboard.

---

## 3. Konvensi Umum, Pagination & Format Error

- **Pagination standar**: `?limit=50&offset=0` (maks `limit=500`). Beberapa endpoint (`/api/outlets`, `/api/outlets/website`, `/api/customer-services`) juga mendukung `?page=1&per_page=50`.
- **Format daftar**: `{ "data": [...], "total": 167, "limit": 50, "offset": 0 }`.
- **Header respons**: `x-request-id`, `x-ratelimit-ip-limit`, `x-ratelimit-ip-remaining`, `x-ratelimit-cluster-limit`, `x-ratelimit-cluster-remaining`, `x-upstream-latency-ms`.
- **Format error**:
  ```json
  { "error": { "code": "NOT_FOUND", "message": "route not found", "details": [] }, "requestId": "..." }
  ```
- **HTTP status umum**: `400` (`INVALID_ID`/`INVALID_VALUE`/`BAD_NONCE`), `401` (`UNAUTHENTICATED`/`BAD_SIGNATURE`/`STALE_REQUEST`), `403` (`SCOPE_FORBIDDEN`/`OUTSIDE_OPERATING_HOURS`/`IP_NOT_ALLOWED`), `404` (`NOT_FOUND`), `405` (`METHOD_NOT_ALLOWED`), `409` (`REPLAY_DETECTED`/duplikat), `422` (`VALIDATION_FAILED`), `429` (`RATE_LIMITED`).
- **Privasi / UU PDP**: field sensitif (`data_sensitif`, `no_telepon` nasabah, `customer.phone`) selalu terenkripsi / disamarkan. Parameter `?include_sensitive=1` hanya diizinkan untuk JWT `role=admin`.

---

## 4. Snapshot Data Live Production

Hasil probe `2026-12-24 09:22 WIB` ke `https://api-rapig.rajaemas.cloud`:

| Endpoint | HTTP | Latensi | Total Live | Catatan |
| --- | :---: | ---: | ---: | --- |
| `GET /health` | `200` | — | — | `policiesVersion: 1` |
| `GET /api/karyawan/employees` | `200` | `13.67 ms` | **`1.896`** | `aktif: 1.896`, `nonaktif: 0` *(lihat temuan #1)* |
| `GET /api/karyawan/stats?group_by=divisi` | `200` | `7.36 ms` | `32` divisi | OK |
| `GET /api/outlets` | `200` | `9.54 ms` | **`167`** | `linked: 146`, `ionbit_only: 2`, `moncs_only: 14`, `non_store: 5` |
| `GET /api/outlets/website` | `200` | `10.26 ms` | **`143`** | `with_hp: 143`, `with_hours: 141`, `with_note: 143`, `with_maps: 142`, `linked_count: 139` |
| `GET /api/customer-services` | `200` | `4.16 ms` | **`1.384`** | `aktif: 1.251` (`cs: 1104`, `koordinator: 165`, `vice_head: 20`, `headstore: 32`, `finance: 57`, `checker: 6`) |
| `GET /api/products` | `200` | `7.39 ms` | **`51`** | OK |
| `GET /api/transactions/records` | `200` | `8.71 ms` | **`1.023.164`** | Ledger append-only `gold_transactions` |
| `GET /api/transactions/users` | `200` | `32.64 ms` | **`420.467`** | Nasabah master Ionbit |
| `GET /api/nasabah` | `200` | `123.97 ms` | **`420.467`** | Alias `/api/transactions/users` |
| `GET /api/transactions/ionbit` | `200` | `16.14 ms` | **`10.092`** | `app_rei: 44`, `tiktok_shop: 100`, `shopee: 145`, `beli_type_6: 1556`, `jual_type_1: 8323` |
| `GET /api/monitoring-cs/branches` | **`404`** | `1.16 ms` | — | **Route tidak ada — gunakan `/api/outlets`** |
| `GET /api/monitoring-cs/customers` | `200` | `6.18 ms` | **`13`** | OK |
| `GET /api/monitoring-cs/visits` | `200` | `9.35 ms` | **`65`** | OK |
| `GET /api/monitoring-cs/google-reviews` | `200` | `6.78 ms` | **`13`** | OK |
| `GET /api/monitoring-cs/queue-calls` | `200` | `6.09 ms` | **`190`** | OK |
| `GET /api/monitoring-cs/ionbit-visits` | `200` | `10.29 ms` | **`0`** | Belum pernah di-sync (`status: never`) |
| `GET /api/monitoring-cs/cutoffs` | `200` | `2.57 ms` | **`0`** | Belum dikonfigurasi |
| `GET /api/monitoring-cs/analytics/combined` | `200` | **`2.260 ms`** | `602.729` tx | `jual: 540.945`, `beli: 61.784` *(disarankan cache di client)* |
| `GET /api/lms/status` | `200` | `12.62 ms` | `5` snapshot | `42.472` transaksi LMS |
| `GET /api/lms/leaderboard` | `200` | `133.75 ms` | **`1.588`** | OK |

---

## 5. Referensi Lengkap Endpoint Gateway

### 5.1 Health Check
- `GET /health` & `GET /healthz` *(tanpa autentikasi)* → `{ "status": "ok", "policiesVersion": 1 }`.

### 5.2 Karyawan (`/api/karyawan`)
- **Scope**: `karyawan` | **Jam operasional**: `08:00–21:00 WIB` | **Rate limit**: `300/mnt`.
- `GET /api/karyawan/employees` — query: `q`, `divisi`, `jabatan`, `kategori_jabatan`, `cabang_toko`, `perusahaan`, `provinsi`, `kota`, `kecamatan`, `status_aktif` (`0`|`1`), `include_sensitive=1` *(admin)*, `limit`, `offset`.
  - Field: `id`, `nip`, `nama_lengkap`, `divisi`, `jabatan`, `kategori_jabatan`, `cabang_toko`, `perusahaan`, `provinsi`, `kota`, `kecamatan`, `status_aktif`, `created_at`, `updated_at`, `profil_json`, `has_data_sensitif`.
- `GET /api/karyawan/employees/{id}` — detail 1 karyawan.
- `GET /api/karyawan/stats` — query: `group_by` (`divisi` | `jabatan` | `kategori_jabatan` | `cabang_toko` | `perusahaan` | `provinsi` | `kota` | `kecamatan` | `matrix`).
- Tulis *(sesuai cabang / admin)*: `POST /employees`, `PATCH|PUT /employees/{id}`, `DELETE /employees/{id}` *(soft-delete; `?permanen=1` khusus admin)*.

### 5.3 Outlet & Outlet Website (`/api/outlets`)
- **Scope**: `outlets` | **24 jam** | **API key read-only**.
- `GET /api/outlets` — query: `q`/`search`, `province`/`provinsi`, `city_id`/`area_id`, `source_type` (`linked`|`ionbit_only`|`moncs_only`|`non_store`|`manual`), `status_aktif` *(admin)*, `limit`/`offset`, `page`/`per_page`.
  - Field: `id`, `external_id`, `name`, `phone`, `address`, `lat`, `long`, `city`, `city_id`, `city_name`, `province`, `status_aktif`, `crm_created_at`, `moncs_branch_id`, `rei_branch_id`, `code`, `opening_hours`, `opening_note`, `maps_url`, `gold_price_per_gram`, `gold_price_updated_at`, `counter_count`, `moncs_synced_at`, `source_type`, `karyawan_count`, `created_at`, `updated_at`.
- `GET /api/outlets/{id}` — detail + `customer_services` + `transactions_summary` (`cs_divisi=all` opsional).
- `GET /api/outlets/stats` — ringkasan `bySource`, `byProvinsi`, `matchedCabangCount`, `unmatchedCabangCount`.
- **`GET /api/outlets/website`** — murni **143 toko fisik resmi** hasil crawl `rajaemasindonesia.co.id/#lokasi` (tidak tercampur kanal online/Ionbit).
  - Query: `q`/`search`, `linked` (`1`|`0`), `incomplete` (`1`), `limit` *(default `200`, maks `500`)*, `offset`, `page`, `per_page`.
  - Field: `nomor`, `nama_outlet`, `alamat`, `hp_whatsapp`, `wa_url`, `jam_operasional`, `catatan`, `maps_url`, `outlet_id`, `source_url`, `synced_at` + blok `stats`.

### 5.4 Customer Service & Staff Operasional (`/api/customer-services`)
- **Scope**: `customer_services` | **24 jam** | **API key read-only (`status_aktif = 1` saja)**.
- `GET /api/customer-services` — query: `q`/`search`, `role` (`cs`|`koordinator`|`vice_head`|`headstore`|`finance`|`checker`), `jabatan`, `cabang`/`outlet_name`, `outlet_id`/`outlet_external_id`, `email`, `has_outlet` (`1`|`0`), `status_aktif` *(admin)*, `limit`/`offset`, `page`/`per_page`.
  - Field: `id`, `external_id`, `moncs_staff_id`, `nip`, `name`, `email`, `outlet`, `outlet_external_id`, `outlet_name`, `jabatan`, `role`, `karyawan_id`, `crm_created_at`, `status_aktif`, `created_at`, `updated_at`.
- `GET /api/customer-services/{id}` — detail 1 staff.
- `GET /api/customer-services/stats` — `total`, `aktif`, `linkedOutlet`, `withoutOutlet`, `withoutEmail`, `linkedMoncs`, `byRole`, `byRoleAktif`.

### 5.5 Produk (`/api/products`)
- **Scope**: `products` | **24 jam** | **API key read-only**.
- `GET /api/products` — field: `id`, `external_id`, `name`, `sku`, `stocks`, `referral_rate`, `points_rate`, `category`, `category_id`, `category_name`, `outlet`, `outlet_external_id`, `outlet_name`, `description`, `crm_created_at`, `status_aktif`, `created_at`, `updated_at`.
- `GET /api/products/stats` — statistik produk.

### 5.6 Transaksi & Nasabah (`/api/transactions`, `/api/nasabah`)
- **Scope**: `transactions` | **24 jam**.
- `GET /api/transactions/records` — ledger append-only `gold_transactions` (`1.023.164` baris).
  - Field: `id`, `user_id`, `nama_user`, `provinsi`, `kota_kabupaten`, `kecamatan`, `jenis_aktivitas`, `gramasi`, `nominal`, `waktu_transaksi`, `harga_per_gram`.
- `GET /api/transactions/users` *(alias: `GET /api/nasabah`)* — nasabah master Ionbit (`420.467` baris; `no_telepon` masked).
  - Field: `id`, `nama_user`, `status_jual`, `status_beli`, `transaksi_lama`, `provinsi`, `kota_kabupaten`, `kecamatan`, `cabang_toko`, `created_at`, `updated_at`, `no_telepon`, `data_tambahan`, `pernah_transaksi`.

### 5.7 Transaksi Ionbit (`/api/transactions/ionbit`)
- **Scope**: `transactions` | **24 jam** | **Read-only (`GET` saja)**.
- `GET /api/transactions/ionbit` — hasil sync `GET /transactions?include_type_6=1` dari Ionbit (`customer.phone` masked kecuali admin `?include_sensitive=1`).
  - Query: `q`, `channel` (`app`|`tiktok_shop`|`shopee`|`marketplace`|`online`|`offline`), `outlet_id`, `transaction_type_id`, `reference_id`, `cs_id`, `customer_id`, `download` (`1`|`0`), `from`, `to` (`YYYY-MM-DD`), `limit`, `offset`.
  - Field: `id`, `transaction_code`, `date`, `created_at`, `updated_at`, `total_transaction`, `grand_total_transaction`, `bonus`, `qty`, `referral_code`, `customer_download_app`, `cs_rating`, `cs_comment`, `description`, `reason_customer_not_download_app`, `channel`, `outlet`, `customer`, `product`, `reference`, `transaction_type`, `customer_service`, `synced_at`.
- `GET /api/transactions/ionbit/{id}` — detail 1 transaksi.
- `GET /api/transactions/ionbit/stats` — agregat `total`, `total_nominal`, `grand_total_nominal`, `total_bonus`, `total_qty`, `download_count`, `avg_rating`, `total_ratings`, `byChannel`, `byType`, `byReference`.

### 5.8 Monitoring CS (`/api/monitoring-cs`)
- **Scope**: `monitoring_cs` *(alias `/api/monitoring_cs`)* | **24 jam** | **Read-only**.
- *(Catatan: cabang dari Monitoring CS **tidak** di `/api/monitoring-cs/branches` — gunakan **`GET /api/outlets`**.)*
- `GET /api/monitoring-cs/customers` — pelanggan Monitoring CS (PII masked; `nik_idx`, `name`, `phone`, `identity_verified`, `first_branch`, `last_branch`, `stats`, `review`, `transaction_user_id`).
- `GET /api/monitoring-cs/visits` & `GET /api/monitoring-cs/visits/{id_atau_nomor_nota}` & `GET /api/monitoring-cs/visits/stats`.
- `GET /api/monitoring-cs/google-reviews`.
- `GET /api/monitoring-cs/queue-calls` & `GET /api/monitoring-cs/queue-calls/stats`.
- `GET /api/monitoring-cs/ionbit-visits` & `GET /api/monitoring-cs/ionbit-visits/stats` *(saat ini `0` baris)*.
- `GET /api/monitoring-cs/cutoffs` — titik potong cabang Ionbit → Monitoring CS *(saat ini `0`)*.
- `GET /api/monitoring-cs/analytics/combined` — analitik gabungan jual/beli *(latensi `~2,3 dtk`, disarankan cache di client)*.

### 5.9 LMS (`/api/lms`)
- **Scope**: `lms` | **24 jam** | **Read-only**.
- `GET /api/lms/status` — status & daftar snapshot (`5` snapshot, `42.472` transaksi).
- `GET /api/lms/snapshots` & `GET /api/lms/snapshots/{kind}`.
- `GET /api/lms/dashboard/statistics` — ringkasan Google Review, Total Transaksi, dll.
- `GET /api/lms/statistics/app-download`, `/google-review`, `/combined`.
- `GET /api/lms/leaderboard` — `1.588` baris peringkat CS.
- `GET /api/lms/transactions` & `GET /api/lms/transactions/stats`.

---

## 6. Daftar Scope API Key Terdaftar (Tanpa Secret)

Terverifikasi dari `/api/keys` pada `2026-12-24` (nilai API key & secret tidak ditampilkan):

| Key ID | Scopes |
| ---: | --- |
| `10` | `karyawan`, `transactions`, `outlets`, `customer_services`, `monitoring_cs`, `products`, `lms` *(lengkap 7 scope)* |
| `9` | `transactions` |
| `8` | `karyawan`, `outlets`, `monitoring_cs`, `products`, `lms` |
| `7` | `monitoring_cs` |
| `6`, `5`, `4`, `2` | `karyawan` |
| `3`, `1` | `karyawan`, `transactions` |

---

## 7. Status Sinkronisasi & Temuan Penting Production

1. **Production masih di `6c81b40` (belum `512ae35`)**:
   - `karyawan` belum memiliki *soft-deactivate* otomatis (`total=1.896`, `aktif=1.896`, `nonaktif=0`) dan **belum** memiliki default `status_aktif=1` untuk API key (kirim `?status_aktif=1` sampai `512ae35` di-deploy).
   - **Guard kolom bergeser `api-staff` (`HTTP 502`) belum aktif di production** — jangan klik sync `api-staff` di production sebelum `512ae35` di-deploy & sumber `api-staff` dipastikan bersih.
2. **`/api/monitoring-cs/branches` menghasilkan `404`**: consumer harus memanggil **`GET /api/outlets`** untuk daftar cabang Monitoring CS & Ionbit, atau **`GET /api/outlets/website`** untuk 143 toko fisik resmi.
3. **`/api/transactions/ionbit` baru `10.092` baris** (`this_month`, cursor `hal. 36/460`, `app_rei: 44`, `tiktok_shop: 100`, `shopee: 145`) — `auto-sync` aktif.
4. **`/api/outlets/stats` menampilkan `matched: 10, unmatched: 152`**: karena nama cabang di `karyawan` (`REI ...`) belum cocok 1-to-1 dengan `outlets.name`.
5. **`/api/monitoring-cs/cutoffs` masih `0`** dan **`ionbit-visits` masih `0`**: isi `branch_cutoffs` per cabang yang sudah pindah ke Monitoring CS agar `analytics/combined` tidak *double-counting*.
6. **Keamanan**: password admin production sempat dibagikan lewat chat — segera **rotate password admin** dan kredensial yang pernah dibagikan lainnya.
