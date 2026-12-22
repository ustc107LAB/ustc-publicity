import {
  apiPath,
  nonceHeader,
  publicOrigins,
  requireSecret,
  signature,
  signatureHeader,
  signedHeaders,
  timestampHeader,
} from './protocol.mjs';
import { clientAddressHeader, createSiteClientAddressResolver } from './client-address.mjs';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']);
const error = (message, status) =>
  Response.json(
    { error: message },
    {
      status,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    },
  );

function appCookies(value) {
  return String(value || '')
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => /^publicity(?:_demo)?_session=[a-f0-9]{64}$/.test(entry))
    .join('; ');
}

// One Function forwards every original API contract, including files and NDJSON.
// All account permissions and atomic writes remain in the complete Node backend.
export function createSiteHandler({
  backendUrl,
  secret,
  origins,
  fetch: transport = globalThis.fetch,
  allowLocal = false,
  timeoutMs = 10 * 60 * 1000,
  trustedProxyAddresses = [],
}) {
  requireSecret(secret);
  const allowedOrigins = publicOrigins(origins, { allowLocal });
  const clientAddress = createSiteClientAddressResolver(trustedProxyAddresses);
  const backend = new URL(backendUrl);
  const local =
    allowLocal &&
    backend.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(backend.hostname);
  if (
    (!local && backend.protocol !== 'https:') ||
    backend.username ||
    backend.password ||
    backend.pathname !== '/' ||
    backend.search ||
    backend.hash
  )
    throw Error('SITE_BACKEND_URL must be an HTTPS origin');

  return async (request, connection = {}) => {
    const url = new URL(request.url);
    const path = apiPath(url.pathname);
    if (!path) return error('接口不存在', 404);
    if (!methods.has(request.method)) return error('不支持此请求方法', 405);
    const origin = request.headers.get('origin');
    if (
      (origin && !allowedOrigins.includes(origin)) ||
      (!['GET', 'HEAD'].includes(request.method) && !origin)
    )
      return error('不允许跨站提交', 403);
    const headers = new Headers();
    for (const name of signedHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set('accept', request.headers.get('accept') || '*/*');
    headers.set('cookie', appCookies(request.headers.get('cookie')));
    headers.set('x-publicity-proxy-origin', origin || allowedOrigins[0]);
    headers.set(clientAddressHeader, clientAddress(request, connection.remoteAddr?.hostname));
    headers.set('accept-encoding', 'identity');
    headers.set(timestampHeader, String(Date.now()));
    headers.set(nonceHeader, crypto.randomUUID());
    const targetPath = path + url.search;
    headers.set(signatureHeader, await signature(secret, request.method, targetPath, headers));
    // Forward no platform cookies, credentials, caller-supplied signatures or forwarding headers.
    const abort = new AbortController();
    const cancel = () => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', cancel, { once: true });
    if (request.signal.aborted) cancel();
    const timer = setTimeout(() => abort.abort(new Error('backend_timeout')), timeoutMs);
    let upstream;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
    };
    try {
      upstream = await transport(new URL(targetPath, backend), {
        method: request.method,
        headers,
        redirect: 'manual',
        signal: abort.signal,
        ...(!['GET', 'HEAD'].includes(request.method) && request.body
          ? { body: request.body, duplex: 'half' }
          : {}),
      });
      // Never follow redirects with the backend signature or account cookie.
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        await upstream.body?.cancel();
        finish();
        return error('后端地址发生重定向，请检查配置', 502);
      }
      const responseHeaders = new Headers();
      for (const name of [
        'content-type',
        'content-disposition',
        'cache-control',
        'x-content-type-options',
        'referrer-policy',
        'content-security-policy',
        'x-accel-buffering',
        'x-request-id',
        'etag',
        'last-modified',
        'accept-ranges',
        'content-range',
      ]) {
        const value = upstream.headers.get(name);
        if (value !== null) responseHeaders.set(name, value);
      }
      // fetch returns decoded bytes. Do not forward compressed Content-Length/Encoding.
      const cookies =
        upstream.headers.getSetCookie?.() || [upstream.headers.get('set-cookie')].filter(Boolean);
      for (let cookie of cookies) {
        if (!/^publicity(?:_demo)?_session=/.test(cookie)) continue;
        cookie = cookie.replace(/;\s*Domain=[^;]*/gi, '');
        if (!allowLocal && !/;\s*Secure(?:;|$)/i.test(cookie)) cookie += '; Secure';
        responseHeaders.append('set-cookie', cookie);
      }
      if (!upstream.body || request.method === 'HEAD' || [204, 304].includes(upstream.status)) {
        await upstream.body?.cancel();
        finish();
        return new Response(null, { status: upstream.status, headers: responseHeaders });
      }
      const reader = upstream.body.getReader();
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) {
              finish();
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(value);
          } catch (cause) {
            finish();
            reader.releaseLock();
            controller.error(cause);
          }
        },
        async cancel(reason) {
          abort.abort(reason);
          finish();
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
          }
        },
      });
      return new Response(body, { status: upstream.status, headers: responseHeaders });
    } catch {
      finish();
      return error(
        abort.signal.aborted ? '后端请求已取消或超时，请重试' : '暂时无法连接协作台后端，请重试',
        abort.signal.aborted ? 504 : 502,
      );
    }
  };
}

export function handlerFromEnvironment(env, options = {}) {
  try {
    return createSiteHandler({
      backendUrl: env('SITE_BACKEND_URL'),
      secret: env('SITE_PROXY_SECRET'),
      origins: env('SITE_PUBLIC_ORIGINS'),
      trustedProxyAddresses: env('SITE_TRUSTED_PROXY_ADDRESSES'),
      ...options,
    });
  } catch {
    // A missing backend is an explicit deployment error, never a fake healthy response.
    return async () => error('协作台后端尚未配置，请设置后端地址、站点地址和代理密钥', 503);
  }
}
