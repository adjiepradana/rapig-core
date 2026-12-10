// Time controls: per-cluster operating-hour windows and upstream request timeouts.

const fmtCache = new Map();
function localHHMM(timeZone, date) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(timeZone, f);
  }
  return f.format(date); // "HH:MM"
}
const toMinutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/**
 * Is `now` inside the cluster's operating window (in the policy timezone)?
 * Supports windows that wrap past midnight (e.g. 22:00–06:00). End is exclusive.
 */
export function checkOperatingHours(clusterPolicy, timeZone, now = new Date()) {
  const oh = clusterPolicy.operatingHours;
  const local = localHHMM(timeZone, now);
  if (!oh?.enabled) return { allowed: true, local };
  const cur = toMinutes(local), start = toMinutes(oh.start), end = toMinutes(oh.end);
  const allowed = start <= end ? cur >= start && cur < end : cur >= start || cur < end;
  return { allowed, local, window: `${oh.start}-${oh.end}`, timeZone };
}

/**
 * Upstream deadline built on AbortSignal.timeout(). The deadline covers waiting for the
 * upstream *response headers*; once they arrive, call `settle()` so that a long, deliberately
 * throttled download is not cut off by the processing timeout. `cancel()` aborts manually
 * (e.g. client disconnected).
 */
export function upstreamDeadline(timeoutMs) {
  const controller = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  let timedOut = false;
  const onTimeout = () => { timedOut = true; controller.abort(timeoutSignal.reason); };
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  return {
    signal: controller.signal,
    get timedOut() { return timedOut; },
    settle: () => timeoutSignal.removeEventListener('abort', onTimeout),
    cancel: (reason) => { timeoutSignal.removeEventListener('abort', onTimeout); controller.abort(reason); },
  };
}
