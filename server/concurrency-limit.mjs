// A tiny counting semaphore.
//
// Two kinds of work in this server are memory-hungry in a way the event loop cannot see:
// document parsing in Worker threads (128–256 MB each) and image decoding for thumbnails
// (a 40 MP RGBA frame is hundreds of MB). Neither is visible to a request-level in-flight
// cap, so both need an explicit process-wide budget instead of unbounded fan-out.
export function createConcurrencyLimit(limit, { maxWaiting = 32 } = {}) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  let active = 0;
  const waiting = [];

  function release() {
    // Hand the slot straight to the next waiter; `active` already counts it.
    const next = waiting.shift();
    if (next) {
      next.cleanup();
      next.resolve();
    } else active = Math.max(0, active - 1);
  }

  // Resolves once a slot is held. The returned function frees the slot exactly once; call
  // it from a `finally` block so a failure can never leak a slot.
  async function acquire({ signal, timeoutMs = 30000 } = {}) {
    signal?.throwIfAborted();
    if (active < max) active += 1;
    else {
      if (waiting.length >= maxWaiting)
        throw Object.assign(Error('服务器正在处理较多大文件，请稍后重试'), { status: 503 });
      await new Promise((resolve, reject) => {
        const remove = (error) => {
          const index = waiting.indexOf(item);
          if (index < 0) return;
          waiting.splice(index, 1);
          item.cleanup();
          reject(error);
        };
        const abort = () => remove(signal.reason || new DOMException('Aborted', 'AbortError'));
        const timer = setTimeout(
          () => remove(Object.assign(Error('大文件处理排队超时，请稍后重试'), { status: 503 })),
          timeoutMs,
        );
        const item = {
          resolve,
          cleanup() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
          },
        };
        waiting.push(item);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  return {
    acquire,
    async run(task, options) {
      const done = await acquire(options);
      try {
        return await task();
      } finally {
        done();
      }
    },
    snapshot: () => ({ active, waiting: waiting.length, limit: max }),
  };
}
