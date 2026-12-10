// Real-time metrics -> master process (IPC) -> Dashboard (SSE).
// Snapshots every second; individual request log lines are batched every 500 ms.
import { CLUSTERS } from '../shared/policies.js';

const send = (msg) => { if (process.connected) process.send(msg); };

function emptyStats() {
  return { requests: 0, s2xx: 0, s4xx: 0, s5xx: 0, timeouts: 0, rejected: 0, bytesIn: 0, bytesOut: 0, latencies: [] };
}

export class Telemetry {
  #window = Object.fromEntries(CLUSTERS.map((c) => [c, emptyStats()]));
  #totals = Object.fromEntries(CLUSTERS.map((c) => [c, { requests: 0, errors: 0, bytesIn: 0, bytesOut: 0 }]));
  #logBuffer = [];
  #active = 0;
  #startedAt = Date.now();
  #timers = [];

  start() {
    this.#timers.push(setInterval(() => this.#flushSnapshot(), 1000));
    this.#timers.push(setInterval(() => this.#flushLogs(), 500));
    for (const t of this.#timers) t.unref();
  }

  stop() { this.#timers.forEach(clearInterval); }

  requestStarted() { this.#active++; }

  /** Egress bytes are reported live (throttled streams), so bandwidth graphs are smooth. */
  bytesOut(cluster, n) {
    if (!this.#window[cluster]) return;
    this.#window[cluster].bytesOut += n;
    this.#totals[cluster].bytesOut += n;
  }

  requestFinished(entry) {
    this.#active = Math.max(0, this.#active - 1);
    const w = this.#window[entry.cluster];
    if (w) {
      const t = this.#totals[entry.cluster];
      w.requests++; t.requests++;
      const cls = Math.floor(entry.status / 100);
      if (cls === 2 || cls === 3) w.s2xx++;
      else if (cls === 4) w.s4xx++;
      else { w.s5xx++; }
      if (entry.status >= 400) t.errors++;
      if (entry.status === 504) w.timeouts++;
      if (entry.rejectedBy) w.rejected++;
      w.bytesIn += entry.bytesIn ?? 0; t.bytesIn += entry.bytesIn ?? 0;
      if (w.latencies.length < 5000) w.latencies.push(entry.latencyMs);
    }
    this.#logBuffer.push(entry);
    if (this.#logBuffer.length > 500) this.#logBuffer.splice(0, this.#logBuffer.length - 500);
  }

  #flushSnapshot() {
    const clusters = {};
    for (const c of CLUSTERS) {
      const w = this.#window[c];
      const lat = w.latencies.sort((a, b) => a - b);
      const pct = (p) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : 0);
      clusters[c] = {
        rps: w.requests,
        s2xx: w.s2xx, s4xx: w.s4xx, s5xx: w.s5xx, timeouts: w.timeouts, rejected: w.rejected,
        bytesInPerSec: w.bytesIn,
        bytesOutPerSec: w.bytesOut,
        latencyAvgMs: lat.length ? +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(2) : 0,
        latencyP95Ms: +pct(0.95).toFixed(2),
        latencyMaxMs: +(lat.at(-1) ?? 0).toFixed(2),
        totals: { ...this.#totals[c] },
      };
      this.#window[c] = emptyStats();
    }
    const mem = process.memoryUsage();
    send({
      type: 'telemetry',
      data: {
        ts: Date.now(), clusters, activeRequests: this.#active,
        gateway: { pid: process.pid, uptimeSec: Math.round((Date.now() - this.#startedAt) / 1000), rssMb: +(mem.rss / 1048576).toFixed(1) },
      },
    });
  }

  #flushLogs() {
    if (!this.#logBuffer.length) return;
    send({ type: 'requests', data: this.#logBuffer.splice(0, 200) });
  }
}
