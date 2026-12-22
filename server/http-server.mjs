import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { fail } from './validation.mjs';
import { assets } from './web-assets.mjs';
import { createSiteProxyGuard } from './site-proxy.mjs';

// Response compression. Nothing in the server compressed its own output, so a first page
// load shipped the full 351.7 KB of assets (100.7 KB brotli) and every JSON response was
// sent in full even though it is Cache-Control: no-store and therefore re-sent each time.
const MIN_COMPRESSIBLE_JSON_BYTES = 1024;
// Above this the CPU cost of compressing on the event loop is not worth the bandwidth.
const MAX_DYNAMIC_COMPRESSION_BYTES = 2 * 1024 * 1024;

function acceptedEncodings(header) {
  const qualities = new Map();
  for (const part of String(header || '')
    .toLowerCase()
    .split(',')) {
    const [name, ...parameters] = part.trim().split(';');
    if (!name) continue;
    const quality = parameters.map((value) => value.trim()).find((value) => value.startsWith('q='));
    const value =
      quality === undefined
        ? 1
        : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality.slice(2))
          ? Number(quality.slice(2))
          : 0;
    qualities.set(name, value);
  }
  return qualities;
}

function chooseEncoding(header) {
  const accepted = acceptedEncodings(header);
  const quality = (name) => accepted.get(name) ?? accepted.get('*') ?? 0;
  const choices = ['br', 'gzip']
    .filter((name) => quality(name) > 0)
    .sort((a, b) => quality(b) - quality(a));
  if (
    choices.length &&
    !(accepted.has('identity') && accepted.get('identity') > quality(choices[0]))
  )
    return choices[0];
  if ((accepted.get('identity') ?? (accepted.get('*') === 0 ? 0 : 1)) === 0)
    fail(406, '没有可接受的响应编码');
  return '';
}

function compressBuffer(data, encoding) {
  if (encoding === 'br')
    return brotliCompressSync(data, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    });
  return gzipSync(data, { level: 9 });
}

// Every caller-supplied filename ends up in a Content-Disposition header. It is
// sanitised centrally rather than at each call site because a quote or backslash
// would otherwise terminate the quoted form (the avatar branch used to pass the raw
// upload name straight through), and non-ASCII bytes are folded to "_" for the plain
// form — the RFC 5987 filename* parameter still carries the exact UTF-8 name.
const safeFilename = (name) =>
  String(name ?? '')
    .replace(/[\r\n"\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_');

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
// Compressed variants are built lazily, once per revision, and carry their own ETag.
const assetCache = new Map();
function assetVariant(entry, encoding) {
  const cached = entry.variants.get(encoding);
  if (cached) return cached;
  const data = compressBuffer(entry.data, encoding);
  const variant = {
    data,
    etag: '"' + entry.mtimeMs.toString(16) + '-' + data.length.toString(16) + '-' + encoding + '"',
  };
  entry.variants.set(encoding, variant);
  return variant;
}
async function loadAsset(file) {
  const target = new URL('../web/' + file, import.meta.url),
    stats = await stat(target),
    cached = assetCache.get(file);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached;
  const data = await readFile(target),
    entry = {
      data,
      variants: new Map(),
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      etag: '"' + stats.mtimeMs.toString(16) + '-' + data.length.toString(16) + '"',
    };
  assetCache.set(file, entry);
  return entry;
}

export function createRequestHandler(
  dispatch,
  { observability, connectOrigins = [], publicOrigins = [], siteProxy } = {},
) {
  const verifySiteProxy = siteProxy ? createSiteProxyGuard(siteProxy) : null;
  // Accepted Origin values for same-origin writes. The Host header is the default source,
  // but a reverse proxy that rewrites Host makes every non-GET request fail the check, so
  // a deployment can name its public origins explicitly.
  const originInputs = [...new Set(publicOrigins.map((value) => String(value).trim()))].filter(
    Boolean,
  );
  const configuredOrigins = [];
  for (const origin of originInputs) {
    let parsed = null;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = null;
    }
    if (
      !parsed ||
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== origin.replace(/\/$/, '')
    )
      throw Error(
        `PUBLIC_ORIGINS must contain plain origins such as https://example.org (got: ${origin})`,
      );
    configuredOrigins.push(parsed.origin);
  }
  return async (req, res) => {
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
      if (verifySiteProxy && !assets[new URL(req.url, 'http://localhost').pathname])
        await verifySiteProxy(req);
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (
          req.headers.origin &&
          ![
            'http://' + req.headers.host,
            'https://' + req.headers.host,
            ...configuredOrigins,
          ].includes(req.headers.origin)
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
          entry = await loadAsset(file),
          encoding = chooseEncoding(req.headers['accept-encoding']),
          variant = encoding ? assetVariant(entry, encoding) : null,
          payload = variant ? variant.data : entry.data,
          etag = variant ? variant.etag : entry.etag;
        res.setHeader('Cache-Control', 'no-cache');
        // The same URL has several representations now, so caches must key on the encoding.
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('ETag', etag);
        if (encoding) res.setHeader('Content-Encoding', encoding);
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
            .some((tag) => tag.trim() === etag)
        ) {
          res.statusCode = 304;
          return res.end();
        }
        res.setHeader('Content-Length', payload.length);
        return res.end(req.method === 'HEAD' ? undefined : payload);
      }
      const result = await dispatch(req, res);
      if (result?.__handled) return;
      if (result?.__binary) {
        res.statusCode = 200;
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Length', result.__binary.length);
        res.setHeader(
          'Content-Disposition',
          `${result.inline ? 'inline' : 'attachment'}; filename="${safeFilename(result.filename)}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        return res.end(result.__binary);
      }
      if (result?.__file) {
        res.statusCode = 200;
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Length', result.size);
        res.setHeader(
          'Content-Disposition',
          `${result.inline ? 'inline' : 'attachment'}; filename="${safeFilename(result.filename)}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        try {
          await pipeline(createReadStream(result.__file), res);
        } finally {
          await result.__cleanup?.();
        }
        return;
      }
      const serialized = JSON.stringify(result);
      // These responses are always Cache-Control: no-store, so the bytes are re-sent on
      // every request; compressing them is pure win above a small floor. Already-encoded
      // or explicitly no-transform responses are left alone, as are tiny bodies.
      const body = Buffer.from(serialized);
      const jsonEncoding =
        body.length >= MIN_COMPRESSIBLE_JSON_BYTES &&
        body.length <= MAX_DYNAMIC_COMPRESSION_BYTES &&
        !res.getHeader('Content-Encoding') &&
        !String(res.getHeader('Cache-Control') || '').includes('no-transform')
          ? chooseEncoding(req.headers['accept-encoding'])
          : '';
      if (!jsonEncoding) {
        res.end(serialized);
        return;
      }
      const compressed = compressBuffer(body, jsonEncoding);
      res.setHeader('Content-Encoding', jsonEncoding);
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.length);
      res.end(compressed);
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
      res.end(
        JSON.stringify({
          error: e.status ? e.message : '服务暂不可用，请重试',
          ...(e.status && e.code ? { code: e.code } : {}),
          ...(e.status && e.details !== undefined ? { details: e.details } : {}),
        }),
      );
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
  };
}

export function createHttpServer(dispatch, options = {}) {
  const server = createServer(createRequestHandler(dispatch, options));
  server.requestTimeout = Math.max(120000, Number(options.requestTimeoutMs) || 10 * 60 * 1000);
  server.headersTimeout = 30000;

  return server;
}
