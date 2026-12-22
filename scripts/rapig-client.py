"""Klien Python untuk rapig-core: tanpa dependensi (Python 3.8+), dengan retry dan pagination.

    export RAPIG_URL=https://rapig-core.contoh.com RAPIG_API_KEY=rek_... RAPIG_HMAC_SECRET=...
    python3 scripts/rapig-client.py

Simpan API key dan HMAC secret di server aplikasi Anda (env / secret manager), jangan di browser atau aplikasi mobile.
"""
import hashlib, hmac, json, os, secrets, time, urllib.error, urllib.parse, urllib.request

BASE = os.environ.get("RAPIG_URL", "http://127.0.0.1:8080").rstrip("/")
API_KEY = os.environ.get("RAPIG_API_KEY", "")
HMAC_SECRET = os.environ.get("RAPIG_HMAC_SECRET", "")


class RapigError(Exception):
    def __init__(self, status, code, message, retry_after=None):
        super().__init__(f"{status} {code}: {message}")
        self.status, self.code, self.retry_after = status, code, retry_after


def _once(method, path, body):
    raw = json.dumps(body, separators=(",", ":")).encode() if body is not None else b""
    ts = str(int(time.time() * 1000))
    nonce = secrets.token_urlsafe(16)  # nonce BARU di setiap percobaan, termasuk saat retry
    canonical = "\n".join([method, path, ts, nonce, hashlib.sha256(raw).hexdigest()])
    headers = {
        "X-API-Key": API_KEY, "X-Timestamp": ts, "X-Nonce": nonce,
        "X-Signature": hmac.new(HMAC_SECRET.encode(), canonical.encode(), hashlib.sha256).hexdigest(),
        "Accept-Encoding": "identity",
    }
    if raw:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=raw or None, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return json.load(res)
    except urllib.error.HTTPError as e:
        try:
            err = json.load(e).get("error", {})
        except Exception:
            err = {}
        raise RapigError(e.code, err.get("code", "HTTP_ERROR"), err.get("message", e.reason), e.headers.get("Retry-After")) from None


def rapig(method, path, body=None, retries=3):
    """Memanggil gateway. Mengulang HANYA untuk 429/502/503/504 dan galat jaringan.

    Untuk POST yang menulis data (mis. /api/transactions/records) gunakan retries=0, lalu periksa dulu
    apakah datanya sudah tercatat sebelum mengirim ulang: ledger tidak punya kunci idempotensi.
    """
    for attempt in range(retries + 1):
        try:
            return _once(method, path, body)
        except RapigError as e:
            if e.status not in (429, 502, 503, 504) or attempt == retries:
                raise
            wait = float(e.retry_after) if e.retry_after else 0.5 * 2 ** attempt
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == retries:
                raise
            wait = 0.5 * 2 ** attempt
        time.sleep(wait)


def paginate(path, page_size=200, **filters):
    """Mengiterasi semua baris dari endpoint daftar (data/total/limit/offset)."""
    offset = 0
    while True:
        query = urllib.parse.urlencode({**filters, "limit": page_size, "offset": offset})
        page = rapig("GET", f"{path}?{query}")
        yield from page["data"]
        offset += len(page["data"])
        if not page["data"] or offset >= page["total"]:
            return


if __name__ == "__main__":
    print(rapig("GET", "/api/nasabah/cluster?group_by=kota"))
    for row in paginate("/api/nasabah", page_size=2):
        print(row["id"], row["nama_user"], row["no_telepon"])
