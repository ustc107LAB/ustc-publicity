import { randomUUID } from 'node:crypto';

const REQUEST_ID = /^[A-Za-z0-9._-]{8,80}$/;

export function createObservability({ logRequests = false, slowRequestMs = 1000 } = {}) {
  const startedAt = Date.now();
  const counters = {
    requests: 0,
    errors: 0,
    inflight: 0,
    completed: 0,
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
    res.once('finish', () => {
      const durationMs = Date.now() - started;
      counters.inflight = Math.max(0, counters.inflight - 1);
      counters.completed += 1;
      counters.totalDurationMs += durationMs;
      counters.statuses.set(res.statusCode, (counters.statuses.get(res.statusCode) || 0) + 1);
      if (res.statusCode >= 500) counters.errors += 1;
      if (durationMs >= slowRequestMs) counters.slowRequests += 1;
      if (logRequests || res.statusCode >= 500 || durationMs >= slowRequestMs)
        console.log(
          JSON.stringify({
            type: 'http_request',
            requestId,
            method: req.method,
            path: new URL(req.url, 'http://localhost').pathname,
            status: res.statusCode,
            durationMs,
          }),
        );
    });
    return requestId;
  }

  function snapshot() {
    return {
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requests: counters.requests,
      completed: counters.completed,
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
