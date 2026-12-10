// Sliding-window rate limiter kept in an in-memory Map.
// Uses the "sliding window counter" algorithm: the previous fixed window's count is
// weighted by how much of it still overlaps the sliding window. O(1) memory per key.

export class SlidingWindowLimiter {
  #buckets = new Map(); // key -> { windowStart, current, previous, windowMs }
  #sweeper;

  constructor({ sweepIntervalMs = 30_000 } = {}) {
    this.#sweeper = setInterval(() => this.#sweep(), sweepIntervalMs);
    this.#sweeper.unref();
  }

  /** Registers one hit. Returns { allowed, limit, remaining, retryAfterMs }. */
  hit(key, { windowMs, max }, now = Date.now()) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    let b = this.#buckets.get(key);
    if (!b || b.windowMs !== windowMs) {
      b = { windowStart, current: 0, previous: 0, windowMs };
      this.#buckets.set(key, b);
    } else if (b.windowStart !== windowStart) {
      b.previous = windowStart - b.windowStart === windowMs ? b.current : 0;
      b.current = 0;
      b.windowStart = windowStart;
    }
    const overlap = 1 - (now - windowStart) / windowMs;
    const estimated = b.previous * overlap + b.current;
    if (estimated + 1 > max) {
      // Time until enough of the previous window slides out (or the next window starts).
      const retryAfterMs = b.previous > 0
        ? Math.max(1, Math.ceil(((estimated + 1 - max) / b.previous) * windowMs))
        : windowStart + windowMs - now;
      return { allowed: false, limit: max, remaining: 0, retryAfterMs: Math.min(retryAfterMs, windowMs) };
    }
    b.current++;
    return { allowed: true, limit: max, remaining: Math.max(0, Math.floor(max - estimated - 1)), retryAfterMs: 0 };
  }

  #sweep(now = Date.now()) {
    for (const [k, b] of this.#buckets) if (now - b.windowStart > 2 * b.windowMs) this.#buckets.delete(k);
  }

  get size() { return this.#buckets.size; }
  stop() { clearInterval(this.#sweeper); }
}
