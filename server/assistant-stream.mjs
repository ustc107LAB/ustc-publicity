// NDJSON progress writers. A slow client (typically a phone on campus Wi-Fi) must be able to
// slow the producer down: `res.write()` returning false means the socket buffer is full, and
// ignoring that lets the buffer grow without bound in this single-process server.
function drainOrClose(res, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      signal?.removeEventListener('abort', aborted);
      clearTimeout(timer);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    const aborted = () => {
      cleanup();
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(Error('客户端读取响应超时'), { status: 504 }));
    }, timeoutMs);
    res.on('drain', done);
    res.on('close', done);
    res.on('error', done);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

export async function writeNdjsonEvent(res, event, { signal, timeoutMs = 30000 } = {}) {
  signal?.throwIfAborted();
  if (res.writableEnded || res.destroyed) return false;
  if (res.write(JSON.stringify(event) + '\n') === false) await drainOrClose(res, signal, timeoutMs);
  return true;
}

// Flushes the NDJSON response headers immediately so a client (and any intermediate proxy)
// sees a live response before upload parsing, worker-based document parsing and material
// retrieval finish.
export function beginNdjsonStream(res) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.socket?.setNoDelay?.(true);
  res.flushHeaders?.();
  return true;
}
