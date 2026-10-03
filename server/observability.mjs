import { randomUUID } from 'node:crypto';

const REQUEST_ID = /^[A-Za-z0-9._-]{8,80}$/;

export function createObservability({ logRequests = false, slowRequestMs = 1000 } = {}) {
  const startedAt = Date.now();
  const counters = {
    requests: 0,
    errors: 0,
    inflight: 0,
    completed: 0,
    aborted: 0,
    totalDurationMs: 0,
    slowRequests: 0,
    statuses: new Map(),
  };

  function begin(req, res) {
    const supplied = String(req.headers['x-request-id'] || '').trim();
    const requestId = REQUEST_ID.test(supplied) ? supplied : randomUUID();
    const started = Date.now();
    counters.requests += 1;
    counters.inflight += 1;
    res.setHeader('X-Request-Id', requestId);
    // 'finish' only fires when the response is fully written. A client that goes
    // away mid-stream (assistant "stop generating", a large download, a backup)
    // used to leave `inflight` inflated for the lifetime of the process and to
    // skew averageDurationMs; 'close' always fires, exactly once.
    let settled = false;
    const settle = (finished) => {
      if (settled) return;
      settled = true;
      const durationMs = Date.now() - started;
      counters.inflight = Math.max(0, counters.inflight - 1);
      if (!finished) {
        counters.aborted += 1;
      } else {
        counters.completed += 1;
        counters.totalDurationMs += durationMs;
        counters.statuses.set(res.statusCode, (counters.statuses.get(res.statusCode) || 0) + 1);
        if (res.statusCode >= 500) counters.errors += 1;
        if (durationMs >= slowRequestMs) counters.slowRequests += 1;
      }
      if (logRequests || !finished || res.statusCode >= 500 || durationMs >= slowRequestMs)
        console.log(
          JSON.stringify({
            type: 'http_request',
            requestId,
            method: req.method,
            path: new URL(req.url, 'http://localhost').pathname,
            status: finished ? res.statusCode : 0,
            durationMs,
            aborted: !finished,
          }),
        );
    };
    res.once('finish', () => settle(true));
    res.once('close', () => settle(false));
    return requestId;
  }

  function snapshot() {
    return {
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requests: counters.requests,
      completed: counters.completed,
      aborted: counters.aborted,
      inflight: counters.inflight,
      errors: counters.errors,
      slowRequests: counters.slowRequests,
      averageDurationMs: counters.completed
        ? Math.round(counters.totalDurationMs / counters.completed)
        : 0,
      statuses: Object.fromEntries(
        [...counters.statuses.entries()].sort(([left], [right]) => left - right),
      ),
    };
  }

  return { begin, snapshot };
}
