import { Readable, Writable } from 'node:stream';
import { createRequestHandler } from './http-server.mjs';

// Adapt a platform Request directly to the existing business dispatcher. This
// transport never opens a TCP port or contacts an independent application server.
export function createFetchTransport(dispatch, options = {}) {
  const handle = createRequestHandler(dispatch, options);
  return {
    async fetch(request, connection = {}) {
      const url = new URL(request.url);
      const req = request.body ? Readable.fromWeb(request.body) : Readable.from([]);
      req.method = request.method;
      req.url = url.pathname + url.search;
      req.headers = Object.fromEntries(request.headers);
      req.headers.host = url.host;
      req.socket = {
        remoteAddress: connection.remoteAddr?.hostname || '',
        encrypted: url.protocol === 'https:',
        setNoDelay() {},
      };
      req.aborted = false;
      let resolveResponse;
      let controller;
      let backpressure;
      let closed = false;
      let res;
      let published = false;
      let finishDispatch;
      const dispatched = new Promise((resolve) => {
        finishDispatch = resolve;
      });
      let finishOutput;
      const outputFinished = new Promise((resolve) => {
        finishOutput = resolve;
      });
      const response = new Promise((resolve) => {
        resolveResponse = resolve;
      });
      const body = new ReadableStream({
        start(value) {
          controller = value;
        },
        pull() {
          const resume = backpressure;
          backpressure = null;
          resume?.();
        },
        cancel(reason) {
          closed = true;
          req.aborted = true;
          req.emit('aborted');
          req.destroy();
          const resume = backpressure;
          backpressure = null;
          resume?.(new DOMException('Response cancelled', 'AbortError'));
          res.destroy(reason instanceof Error ? reason : undefined);
        },
      });
      const headers = new Map();
      const sendHeaders = () => {
        if (published) return;
        const outgoing = new Headers();
        for (const [name, value] of headers)
          for (const item of Array.isArray(value) ? value : [value])
            outgoing.append(name, String(item));
        const empty = request.method === 'HEAD' || [204, 304].includes(res.statusCode);
        const result = new Response(empty ? null : body, {
          status: res.statusCode,
          headers: outgoing,
        });
        res.headersSent = true;
        published = true;
        resolveResponse(result);
      };
      res = new Writable({
        highWaterMark: 64 * 1024,
        write(chunk, encoding, callback) {
          void (async () => {
            try {
              await options.beforeWrite?.({ req, res, chunk });
              sendHeaders();
              if (closed || request.method === 'HEAD' || [204, 304].includes(res.statusCode)) {
                callback();
                return;
              }
              // Copy: callers may reuse their output Buffer after the write returns.
              controller.enqueue(new Uint8Array(chunk));
              if (controller.desiredSize <= 0) backpressure = callback;
              else callback();
            } catch (error) {
              callback(error);
            }
          })();
        },
        final(callback) {
          void (async () => {
            try {
              // NDJSON handlers finish usage accounting in their finally block
              // after end(). Binary pipelines await finish, so cannot wait here.
              if (String(res.getHeader('content-type')).includes('application/x-ndjson'))
                await dispatched;
              await options.beforeFinish?.({ req, res });
              sendHeaders();
              if (!closed) {
                closed = true;
                controller.close();
              }
              callback();
            } catch (error) {
              callback(error);
            }
          })();
        },
        destroy(error, callback) {
          if (!closed) {
            closed = true;
            if (!published) {
              res.statusCode = error?.status || 503;
              headers.clear();
              headers.set('content-type', 'application/json; charset=utf-8');
              headers.set('cache-control', 'no-store');
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ error: '数据保存未完成，请刷新后重试' })),
              );
              sendHeaders();
              controller.close();
            } else controller.error(error || new Error('Response stream closed'));
          }
          const resume = backpressure;
          backpressure = null;
          resume?.(error || new Error('Response stream closed'));
          callback(error);
        },
      });
      res.statusCode = 200;
      res.headersSent = false;
      res.socket = req.socket;
      res.setHeader = (name, value) => {
        if (res.headersSent) throw Error('Headers already sent');
        headers.set(name.toLowerCase(), value);
        return res;
      };
      res.getHeader = (name) => headers.get(name.toLowerCase());
      res.removeHeader = (name) => {
        if (res.headersSent) throw Error('Headers already sent');
        headers.delete(name.toLowerCase());
      };
      res.hasHeader = (name) => headers.has(name.toLowerCase());
      res.flushHeaders = () => {
        // Flush is synchronous in Node; publish only after the durability gate.
        // Following writes enter the same gate before their bytes become visible.
        res.headersSent = true;
        void Promise.resolve()
          .then(() => options.beforeHeaders?.({ req, res }))
          .then(sendHeaders)
          .catch((error) => res.destroy(error));
      };
      res.on('error', () => {});
      req.on('error', () => {});
      const abort = () => {
        req.aborted = true;
        req.emit('aborted');
        req.destroy();
        res.destroy(request.signal.reason instanceof Error ? request.signal.reason : undefined);
      };
      request.signal.addEventListener('abort', abort, { once: true });
      const requestTimer = request.body
        ? setTimeout(
            () => {
              const error = Object.assign(Error('上传读取超时，请重试'), { status: 408 });
              req.aborted = true;
              req.emit('aborted');
              req.destroy(error);
              res.destroy(error);
            },
            Math.max(120000, Number(options.requestTimeoutMs) || 10 * 60 * 1000),
          )
        : null;
      requestTimer?.unref?.();
      req.once('end', () => clearTimeout(requestTimer));
      res.once('close', () => {
        clearTimeout(requestTimer);
        request.signal.removeEventListener('abort', abort);
        finishOutput();
      });
      res.once('finish', finishOutput);
      void Promise.all([dispatched, outputFinished])
        .then(() => options.afterComplete?.({ req, res }))
        .catch((error) => console.error('Function cleanup failed:', error.message));
      if (request.signal.aborted) {
        abort();
        finishDispatch();
      } else
        void handle(req, res)
          .catch((error) => res.destroy(error))
          .finally(finishDispatch);
      return response;
    },
  };
}
