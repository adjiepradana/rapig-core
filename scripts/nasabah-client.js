// Copy this into the consuming app. Zero dependencies, Node 18+.
//   RAPIG_API_KEY=rek_... RAPIG_HMAC_SECRET=... node scripts/nasabah-client.js
// Create the key in the dashboard (menu Akses, scope "transactions"). Keep both on a server, never in a browser.
import { createHmac, createHash, randomBytes } from 'node:crypto';

const BASE = process.env.RAPIG_URL || 'http://127.0.0.1:8080';

export async function rapig(method, path, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString('base64url');
  const canonical = [method, path, timestamp, nonce, createHash('sha256').update(raw).digest('hex')].join('\n');
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'x-api-key': process.env.RAPIG_API_KEY,
      'x-timestamp': timestamp,
      'x-nonce': nonce,
      'x-signature': createHmac('sha256', process.env.RAPIG_HMAC_SECRET).update(canonical).digest('hex'),
      ...(raw ? { 'content-type': 'application/json' } : {}),
    },
    body: raw || undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${json.error?.code}: ${json.error?.message}`);
  return json;
}

if (process.argv[1]?.endsWith('nasabah-client.js')) {
  console.log(await rapig('GET', '/api/nasabah/cluster?group_by=kecamatan'));
  console.log(await rapig('GET', '/api/nasabah?transaksi=tidak&limit=5'));
}
