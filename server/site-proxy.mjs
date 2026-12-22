import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { clientAddressHeader, verifiedClientAddress } from '../functions/client-address.mjs';
import { fail } from './validation.mjs';
import {
  nonceHeader,
  publicOrigins,
  requireSecret,
  signature,
  signatureHeader,
  timestampHeader,
} from '../functions/protocol.mjs';

// Only explicitly configured backends enable this ingress guard. Local mode is unchanged.
export function createSiteProxyGuard({ secret, origins, allowLocal = false }) {
  requireSecret(secret);
  const allowedOrigins = publicOrigins(origins, { allowLocal });
  const nonces = new Map();
  return async (req) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    const timestamp = headers.get(timestampHeader);
    const nonce = headers.get(nonceHeader);
    const supplied = headers.get(signatureHeader);
    const origin = headers.get('x-publicity-proxy-origin');
    if (
      !/^\d{13}$/.test(timestamp || '') ||
      Math.abs(Date.now() - Number(timestamp)) > 60000 ||
      !/^[a-f0-9-]{36}$/.test(nonce || '') ||
      !/^[a-f0-9]{64}$/.test(supplied || '') ||
      !allowedOrigins.includes(origin)
    )
      fail(403, '站点代理验证失败');
    const expected = await signature(secret, req.method, req.url, headers);
    if (!timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex')))
      fail(403, '站点代理验证失败');
    for (const [key, expires] of nonces) {
      if (expires > Date.now()) break;
      nonces.delete(key);
    }
    if (nonces.has(nonce)) fail(403, '站点代理请求已使用');
    if (nonces.size >= 50000) fail(503, '站点代理繁忙，请稍后重试');
    nonces.set(nonce, Date.now() + 120000);
    const browserOrigin = headers.get('origin');
    if (
      (browserOrigin && browserOrigin !== origin) ||
      (!['GET', 'HEAD'].includes(req.method) && !browserOrigin)
    )
      fail(403, '不允许跨站提交');
    const client = headers.get(clientAddressHeader);
    if (client && !isIP(client)) fail(403, '站点代理来源地址无效');
    if (client) req[verifiedClientAddress] = client;
  };
}
