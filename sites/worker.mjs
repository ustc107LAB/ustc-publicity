import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createSitesApp } from './app.mjs';
import { requestContext } from './context.mjs';
import { readFile, rm } from './io.mjs';
import { assets } from '../server/web-assets.mjs';
import { createObservability } from '../server/observability.mjs';
import { migrationRequest } from './migration.mjs';
import { maintenanceRequest } from './maintenance.mjs';

const metrics = createObservability();
const multipartRoutes = (path, method) =>
  (method === 'PUT' &&
    (path === '/api/profile' || /^\/api\/(tasks|materials)\/[a-f0-9-]{36}$/.test(path))) ||
  (method === 'POST' &&
    (['/api/tasks', '/api/materials', '/api/assistant/chat', '/api/assistant/work/plan'].includes(
      path,
    ) ||
      /^\/api\/claims\/[^/]+\/submit$/.test(path)));

async function serve(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/sites/import/') || url.pathname === '/api/sites/maintenance') {
    try {
      return (await migrationRequest(request, env)) || (await maintenanceRequest(request, env));
    } catch (error) {
      return Response.json(
        { error: error.status ? error.message : '处理失败，请检查服务日志后重试' },
        { status: error.status || 500, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  }
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://api.llm.ustc.edu.cn; worker-src 'self' blob:; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
  });
  if (
    (assets[url.pathname] ||
      [
        '/sites-previews.js',
        '/vendor/pdf.mjs',
        '/vendor/pdf.worker.mjs',
        '/fonts/NotoSansSC.ttf',
      ].includes(url.pathname)) &&
    ['GET', 'HEAD'].includes(request.method)
  ) {
    const response = await env.ASSETS.fetch(
      new Request(new URL('/' + (assets[url.pathname] || url.pathname.slice(1)), url), request),
    );
    const result = new Response(response.body, response);
    for (const [name, value] of headers)
      if (name !== 'content-type') result.headers.set(name, value);
    return result;
  }
  if (!['GET', 'HEAD'].includes(request.method)) {
    if (request.headers.get('origin') && request.headers.get('origin') !== url.origin)
      return Response.json({ error: '不允许跨站提交' }, { status: 403, headers });
    const type = request.headers.get('content-type') || '';
    if (
      !type.startsWith('application/json') &&
      !(url.pathname === '/api/sites/previews' && type === 'image/jpeg') &&
      !(multipartRoutes(url.pathname, request.method) && /^multipart\/form-data\s*;/i.test(type))
    )
      return Response.json(
        { error: '请使用 JSON 或支持的 multipart 上传提交' },
        { status: 415, headers },
      );
  }
  if (!env.DB || !env.BUCKET)
    return Response.json(
      { error: '网站存储尚未配置，请完成 Sites 数据库和附件存储绑定' },
      { status: 503, headers },
    );
  const req = request.body ? Readable.fromWeb(request.body) : Readable.from([]);
  req.url = url.pathname + url.search;
  req.method = request.method;
  req.headers = Object.fromEntries(request.headers);
  req.headers.host = url.host;
  req.headers['x-forwarded-for'] = request.headers.get('cf-connecting-ip') || 'unknown';
  req.socket = { remoteAddress: req.headers['x-forwarded-for'] };
  const res = new EventEmitter();
  res.statusCode = 200;
  res.setHeader = (name, value) => headers.set(name, String(value));
  res.getHeader = (name) => headers.get(name);
  res.writableEnded = false;
  res.destroyed = false;
  res.headersSent = false;
  let resolveResponse;
  const response = new Promise((resolve) => {
    resolveResponse = resolve;
  });
  let controller;
  const stream = new ReadableStream({
    start(value) {
      controller = value;
    },
    pull() {
      res.emit('drain');
    },
    cancel() {
      res.destroyed = true;
      res.emit('close');
      req.destroy();
    },
  });
  const flush = () => {
    if (res.headersSent) return;
    res.headersSent = true;
    resolveResponse(new Response(stream, { status: res.statusCode, headers }));
  };
  res.flushHeaders = flush;
  res.write = (bytes) => {
    flush();
    if (!res.destroyed)
      controller.enqueue(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
    return !res.destroyed && controller.desiredSize > 0;
  };
  res.end = (bytes) => {
    if (res.writableEnded || res.destroyed) return;
    if (bytes !== undefined) res.write(bytes);
    else flush();
    res.writableEnded = true;
    controller.close();
    res.emit('finish');
  };
  res.destroy = () => {
    if (res.destroyed) return;
    res.destroyed = true;
    flush();
    controller.error(Error('响应中断'));
    res.emit('close');
  };
  metrics.begin(req, res);
  const execute = (async () => {
    try {
      const app = await createSitesApp(env, metrics);
      const result = await app.dispatch(req, res);
      if (result?.__handled) return;
      if (result?.__stream) {
        res.setHeader('Content-Type', result.mime);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="backup.zip"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        const reader = result.__stream.getReader();
        try {
          while (!res.destroyed) {
            const item = await reader.read();
            if (item.done) break;
            if (!res.write(item.value) && !res.destroyed)
              await new Promise((resolve) => {
                const resume = () => {
                  res.off('drain', resume);
                  res.off('close', resume);
                  resolve();
                };
                res.once('drain', resume);
                res.once('close', resume);
              });
          }
        } finally {
          if (res.destroyed) await reader.cancel();
          reader.releaseLock();
        }
        res.end();
        return;
      }
      if (result?.__file || result?.__binary) {
        const bytes = result.__binary || (await readFile(result.__file));
        res.setHeader('Content-Type', result.mime);
        res.setHeader(
          'Content-Disposition',
          `${result.inline ? 'inline' : 'attachment'}; filename="download"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
        res.setHeader('Content-Length', bytes.length);
        res.end(bytes);
        await result.__cleanup?.();
      } else res.end(JSON.stringify(result));
    } catch (error) {
      if (res.headersSent) {
        if (!res.destroyed && !res.writableEnded)
          res.end(
            JSON.stringify({
              type: 'error',
              error: error.status ? error.message : '服务暂不可用，请重试',
            }) + '\n',
          );
      } else {
        res.statusCode = error.status || 500;
        res.end(JSON.stringify({ error: error.status ? error.message : '服务暂不可用，请重试' }));
      }
      if (!error.status) console.error('Sites request error', error.message, error.stack);
    } finally {
      await rm('/uploads', { recursive: true, force: true }).catch(() => {});
    }
  })();
  ctx.waitUntil(execute);
  return response;
}

export default {
  fetch(request, env, ctx) {
    return requestContext.run(
      { env, ctx, temporaryDirectory: '/tmp/publicity-' + randomUUID() },
      () => serve(request, env, ctx),
    );
  },
};
