// Portable between the Deno Function and Node backend. No database or user roles here.
import { clientAddressHeader } from './client-address.mjs';

export const signedHeaders = Object.freeze([
  'cookie',
  'content-type',
  'idempotency-key',
  'origin',
  'accept',
  'range',
  'if-none-match',
  'if-modified-since',
  'x-publicity-proxy-origin',
  clientAddressHeader,
]);
export const signatureHeader = 'x-publicity-proxy-signature';
export const timestampHeader = 'x-publicity-proxy-time';
export const nonceHeader = 'x-publicity-proxy-nonce';

export function publicOrigins(value, { allowLocal = false } = {}) {
  const entries = Array.isArray(value) ? value : String(value || '').split(',');
  const origins = entries.map((entry) => {
    const url = new URL(String(entry).trim());
    const local =
      allowLocal &&
      url.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (
      (!local && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw Error('SITE_PUBLIC_ORIGINS must contain HTTPS origins');
    return url.origin;
  });
  if (!origins.length) throw Error('SITE_PUBLIC_ORIGINS is required');
  return [...new Set(origins)];
}

export function requireSecret(secret) {
  if (
    typeof secret !== 'string' ||
    secret.trim() !== secret ||
    new TextEncoder().encode(secret).length < 32
  )
    throw Error('SITE_PROXY_SECRET must contain at least 32 bytes');
  return secret;
}

function message(method, path, headers) {
  return JSON.stringify([
    'publicity-proxy-v1',
    method,
    path,
    headers.get(timestampHeader),
    headers.get(nonceHeader),
    ...signedHeaders.map((name) => headers.get(name) || ''),
  ]);
}

export async function signature(secret, method, path, headers) {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(requireSecret(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, bytes.encode(message(method, path, headers)));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function apiPath(pathname) {
  let path = pathname;
  const prefix = '/functions/v1/app';
  if (path.startsWith(prefix + '/')) path = path.slice(prefix.length);
  // Qoder can rewrite Function ingress to /app-<deployment id>/api/...
  path = path.replace(/^\/app-[a-z0-9-]+(?=\/api\/|\/health$)/, '');
  if (path === '/api/health') return '/health';
  if (/[\\%]/.test(path) || path.includes('//') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path))
    return null;
  return path.startsWith('/api/') || path === '/health' ? path : null;
}
