// Local Qoder ingress emulator: uses the actual Function handler and protected backend.
// No credentials, production database or external model endpoint are used.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createApp } from '../server/app.mjs';
import { createSiteHandler } from '../functions/handler.mjs';

export const testProxySecret = 'local-qoder-proxy-fixture-secret-at-least-32-characters';

export async function createSiteTestWorkspace(options = {}) {
  let handler;
  let backendBase;
  const requests = [];
  const proxy = createServer(async (req, res) => {
    try {
      const base = `http://127.0.0.1:${proxy.address().port}`;
      const url = new URL(req.url, base);
      let response;
      if (url.pathname.startsWith('/functions/v1/app/')) {
        requests.push({ method: req.method, path: url.pathname });
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        const request = new Request(url, {
          method: req.method,
          headers,
          ...(!['GET', 'HEAD'].includes(req.method)
            ? { body: Readable.toWeb(req), duplex: 'half' }
            : {}),
        });
        req.on('aborted', () => request.body?.cancel().catch(() => {}));
        response = await handler(request, { remoteAddr: { hostname: req.socket.remoteAddress } });
      } else {
        response = await fetch(new URL(req.url, backendBase), {
          headers: { 'accept-encoding': 'identity' },
        });
        if (url.pathname === '/') {
          const html = (await response.text()).replace(
            '<head>',
            '<head>\n    <meta name="publicity-api-base" content="/functions/v1/app" />',
          );
          response = new Response(html, { status: response.status, headers: response.headers });
        }
      }
      res.statusCode = response.status;
      for (const [name, value] of response.headers)
        if (
          ![
            'set-cookie',
            'content-length',
            'content-encoding',
            'transfer-encoding',
            'connection',
          ].includes(name)
        )
          res.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      if (!response.body || req.method === 'HEAD') return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  let app;
  try {
    app = createApp({
      ...options,
      publicOrigins: [base],
      siteProxy: { secret: testProxySecret, origins: [base], allowLocal: true },
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    backendBase = `http://127.0.0.1:${app.server.address().port}`;
    handler = createSiteHandler({
      backendUrl: backendBase,
      secret: testProxySecret,
      origins: [base],
      allowLocal: true,
    });
  } catch (error) {
    await new Promise((resolve) => proxy.close(resolve));
    app?.close();
    app?.db.close();
    throw error;
  }
  return {
    app,
    base,
    backendBase,
    proxy,
    requests,
    closeProxy: () =>
      new Promise((resolve) => {
        proxy.closeAllConnections();
        proxy.close(resolve);
      }),
    async close() {
      await this.closeProxy();
      app.close();
      await new Promise((resolve) => {
        app.server.closeAllConnections();
        app.server.close(resolve);
      });
      app.db.close();
    },
  };
}
