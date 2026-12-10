// Bandwidth controls built on node:stream.
//  - TokenBucketThrottle: stream.Transform releasing at most `bytesPerSec`. The bucket only
//    holds ~100 ms worth of tokens, so the rate is enforced precisely even on short downloads
//    and after the upstream pauses (no 1-second bursts).
//  - readBodyLimited: ingress guard — counts bytes on req 'data' and aborts with 413 past maxBytes.
import { Transform } from 'node:stream';

const MIN_SLICE = 512;       // avoid flooding the socket with tiny writes
const MAX_SLICE = 64 * 1024;
const BURST_MS = 100;

export class TokenBucketThrottle extends Transform {
  #rate = 0; #slice = MIN_SLICE; #tokens = 0; #last; #timer = null;

  /** @param {number} bytesPerSec 0 = unlimited. @param {(n:number)=>void} [onBytes] meter callback */
  constructor(bytesPerSec, { onBytes } = {}) {
    super();
    this.onBytes = onBytes;
    this.setRate(bytesPerSec);
    this.#tokens = this.#slice; // the first slice leaves immediately (good TTFB), the rest is paced
    this.#last = performance.now();
  }

  /** Can be changed live (policy hot-reload); applies to in-flight streams. */
  setRate(bytesPerSec) {
    this.#rate = Math.max(0, Number(bytesPerSec) || 0);
    // bucket capacity == slice size == ~100 ms of traffic (clamped)
    this.#slice = Math.min(MAX_SLICE, Math.max(MIN_SLICE, Math.floor((this.#rate * BURST_MS) / 1000)));
    if (this.#tokens > this.#slice) this.#tokens = this.#slice;
  }

  get rate() { return this.#rate; }

  #refill() {
    const now = performance.now();
    this.#tokens = Math.min(this.#slice, this.#tokens + ((now - this.#last) / 1000) * this.#rate);
    this.#last = now;
  }

  _transform(chunk, _enc, callback) { this.#pump(chunk, 0, callback); }

  #pump(chunk, offset, callback) {
    this.#timer = null;
    if (this.destroyed) return;
    while (offset < chunk.length) {
      const remaining = chunk.length - offset;
      if (this.#rate === 0) { // unlimited
        this.push(offset ? chunk.subarray(offset) : chunk);
        this.onBytes?.(remaining);
        return callback();
      }
      this.#refill();
      const want = Math.min(remaining, this.#slice);
      if (this.#tokens < want) {
        const waitMs = Math.max(1, Math.ceil(((want - this.#tokens) / this.#rate) * 1000));
        this.#timer = setTimeout(() => this.#pump(chunk, offset, callback), waitMs);
        return;
      }
      this.#tokens -= want;
      this.push(chunk.subarray(offset, offset + want));
      this.onBytes?.(want);
      offset += want;
    }
    callback();
  }

  _destroy(err, cb) {
    if (this.#timer) clearTimeout(this.#timer);
    cb(err);
  }
}

export class PayloadTooLargeError extends Error {
  constructor(limit) { super(`payload exceeds ${limit} bytes`); this.limit = limit; }
}

/**
 * Reads the whole request body (needed anyway for HMAC verification) while enforcing
 * maxUploadBytes. Rejects early on Content-Length, and again while streaming in case the
 * header lies or is absent (chunked). Optionally throttles ingress with a token bucket.
 */
export function readBodyLimited(req, { maxBytes, bytesPerSec = 0 }) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) return reject(new PayloadTooLargeError(maxBytes));
    const source = bytesPerSec > 0 ? req.pipe(new TokenBucketThrottle(bytesPerSec)) : req;
    const chunks = [];
    let size = 0;
    let done = false;
    source.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        req.unpipe?.();
        req.pause();
        return reject(new PayloadTooLargeError(maxBytes));
      }
      chunks.push(chunk);
    });
    source.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks, size)); } });
    source.on('error', (e) => { if (!done) { done = true; reject(e); } });
    req.on('aborted', () => { if (!done) { done = true; reject(Object.assign(new Error('client aborted'), { code: 'ECONNRESET' })); } });
  });
}
