import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fail } from './validation.mjs';
import { assets } from './web-assets.mjs';

function acceptsMultipart(path, method) {
  return (
    (method === 'POST' && /^\/api\/claims\/[^/]+\/submit$/.test(path)) ||
    (method === 'POST' && path === '/api/tasks') ||
    (method === 'PUT' && /^\/api\/tasks\/[a-f0-9-]{36}$/.test(path)) ||
    (method === 'POST' && path === '/api/materials') ||
    (method === 'POST' && path === '/api/assistant/chat') ||
    (method === 'POST' && path === '/api/assistant/work/plan') ||
    (method === 'PUT' && /^\/api\/materials\/[a-f0-9-]{36}$/.test(path)) ||
    (method === 'PUT' && path === '/api/profile')
  );
}

// Whitelisted assets are public and only change with the source tree; cache the bytes
// per revision and validate with ETag so repeat page loads get 304 without a body.
const assetCache = new Map();
async function loadAsset(file) {
  const target = new URL('../web/' + file, import.meta.url),
    stats = await stat(target),
    cached = assetCache.get(file);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached;
  const data = await readFile(target),
    entry = {
      data,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      etag: '"' + stats.mtimeMs.toString(16) + '-' + data.length.toString(16) + '"',
    };
  assetCache.set(file, entry);
  return entry;
}

export function createHttpServer(
  dispatch,
  { observability, requestTimeoutMs = 10 * 60 * 1000, connectOrigins = [] } = {},
) {
  const server = createServer(async (req, res) => {
    const requestId = observability?.begin(req, res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ${connectOrigins.join(' ')}; base-uri 'none'; frame-ancestors 'self'; form-action 'self'`,
    );
    // The web client uses same-origin cookies; no CORS grant is issued.
    try {
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (
          req.headers.origin &&
          !['http://' + req.headers.host, 'https://' + req.headers.host].includes(
            req.headers.origin,
          )
        )
          fail(403, '不允许跨站提交');
        const contentType = String(req.headers['content-type'] || '');
        if (
          !contentType.startsWith('application/json') &&
          !(
            acceptsMultipart(new URL(req.url, 'http://localhost').pathname, req.method) &&
            /^multipart\/form-data\s*;/i.test(contentType)
          )
        )
          fail(415, '请使用 JSON 或支持的 multipart 上传提交');
      }
      const pathname = new URL(req.url, 'http://localhost').pathname;

      if (assets[pathname] && ['GET', 'HEAD'].includes(req.method)) {
        const file = assets[pathname],
          entry = await loadAsset(file);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('ETag', entry.etag);
        res.setHeader(
          'Content-Type',
          file.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : file.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : file.endsWith('.svg')
                ? 'image/svg+xml'
                : 'text/javascript; charset=utf-8',
        );
        if (
          String(req.headers['if-none-match'] || '')
            .split(',')
            .some((tag) => tag.trim() === entry.etag)
        ) {
          res.statusCode = 304;
          return res.end();
        }
        res.setHeader('Content-Length', entry.data.length);
        return res.end(req.method === 'HEAD' ? undefined : entry.data);
      }
      const result = await dispatch(req, res);
      if (result?.__handled) return;
      if (result?.__binary) {
        res.statusCode = 200;
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Length', result.__binary.length);
        res.setHeader(
          'Content-Disposition',
          `${result.inline ? 'inline' : 'attachment'}; filename="${result.filename.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        return res.end(result.__binary);
      }
      if (result?.__file) {
        res.statusCode = 200;
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Length', result.size);
        res.setHeader(
          'Content-Disposition',
          `${result.inline ? 'inline' : 'attachment'}; filename="${result.filename.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        try {
          await pipeline(createReadStream(result.__file), res);
        } finally {
          await result.__cleanup?.();
        }
        return;
      }
      res.end(JSON.stringify(result));
    } catch (e) {
      if (res.headersSent) {
        console.error(
          JSON.stringify({
            type: 'stream_error',
            requestId,
            error: e?.message || String(e),
          }),
        );
        return res.destroy();
      }
      res.statusCode = e.status || 500;
      res.end(JSON.stringify({ error: e.status ? e.message : '服务暂不可用，请重试' }));
      if (!e.status)
        console.error(
          JSON.stringify({
            type: 'request_error',
            requestId,
            error: e?.message || String(e),
            stack: e?.stack,
          }),
        );
    }
  });
  server.requestTimeout = Math.max(120000, Number(requestTimeoutMs) || 10 * 60 * 1000);
  server.headersTimeout = 30000;

  return server;
}
