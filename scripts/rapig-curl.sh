#!/usr/bin/env bash
# Klien bash (butuh curl + openssl). Pemakaian:
#   export RAPIG_URL=https://rapig-core.contoh.com RAPIG_API_KEY=rek_... RAPIG_HMAC_SECRET=...
#   scripts/rapig-curl.sh GET  '/api/nasabah?kota=Bandung&limit=20'
#   scripts/rapig-curl.sh POST /api/nasabah '{"nama_user":"Budi","no_telepon":"081234567890","provinsi":"Jawa Barat","kota_kabupaten":"Bandung","kecamatan":"Coblong"}'
# PATH harus persis sama dengan yang dikirim (termasuk query string); body persis sama dengan yang ditandatangani.
set -euo pipefail
: "${RAPIG_URL:?}" "${RAPIG_API_KEY:?}" "${RAPIG_HMAC_SECRET:?}"
METHOD=$1; REQ_PATH=$2; BODY=${3:-}
TS=$(date +%s%3N)
NONCE=$(openssl rand -hex 16)
BODY_HASH=$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | awk '{print $NF}')
SIG=$(printf '%s\n%s\n%s\n%s\n%s' "$METHOD" "$REQ_PATH" "$TS" "$NONCE" "$BODY_HASH" \
  | openssl dgst -sha256 -hmac "$RAPIG_HMAC_SECRET" -hex | awk '{print $NF}')
curl -sS --compressed -X "$METHOD" "$RAPIG_URL$REQ_PATH" \
  -H "X-API-Key: $RAPIG_API_KEY" -H "X-Timestamp: $TS" -H "X-Nonce: $NONCE" -H "X-Signature: $SIG" \
  ${BODY:+-H 'Content-Type: application/json' --data-binary "$BODY"}
