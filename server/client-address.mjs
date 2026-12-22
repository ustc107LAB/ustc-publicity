// Reverse-proxy address resolution.
import { verifiedClientAddress } from '../functions/client-address.mjs';
//
// X-Forwarded-For was previously believed verbatim whenever TRUST_PROXY=true, which
// let anyone mint a fresh "ip:" throttle bucket per request simply by changing the
// header, so password spraying was effectively unthrottled. The header is only
// trusted now when the TCP peer is a configured proxy, and the client is the
// right-most hop that is not itself a proxy: a caller can prepend anything, but
// every proxy appends the address it actually saw, so the right-most untrusted entry
// is the one that cannot be forged.
//
// The documented deployment is an HTTPS reverse proxy on the same host, so loopback
// is trusted by default. Any other topology must list its proxies explicitly.
const DEFAULT_TRUSTED_PROXIES = ['127.0.0.0/8', '::1'];

function normalize(address) {
  const value = String(address || '').trim();
  // A dual-stack listener reports IPv4 peers as ::ffff:127.0.0.1.
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1] : value;
}

function ipv4ToInt(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function matchesRule(entry, address) {
  const rule = String(entry || '').trim();
  if (!rule) return false;
  const slash = rule.indexOf('/');
  if (slash === -1) return normalize(rule) === address;
  const base = ipv4ToInt(normalize(rule.slice(0, slash)));
  const candidate = ipv4ToInt(address);
  const prefix = Number(rule.slice(slash + 1));
  if (base === null || candidate === null) return false;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (base & mask) >>> 0 === (candidate & mask) >>> 0;
}

export function createClientAddressResolver({
  trustProxy = false,
  trustedProxies = [],
  warn = (message) => console.warn(message),
} = {}) {
  const configured = [...trustedProxies].map((value) => String(value ?? '').trim()).filter(Boolean);
  const allowed = configured.length ? configured : DEFAULT_TRUSTED_PROXIES;
  if (trustProxy && !configured.length)
    warn(
      JSON.stringify({
        type: 'trust_proxy_defaults',
        message:
          'TRUST_PROXY is on but TRUSTED_PROXY_ADDRESSES is empty; X-Forwarded-For is only honoured from loopback. Set TRUSTED_PROXY_ADDRESSES when the proxy is on another host.',
      }),
    );

  const isTrusted = (address) =>
    Boolean(address) && allowed.some((rule) => matchesRule(rule, address));

  function resolve(req) {
    if (req[verifiedClientAddress]) return req[verifiedClientAddress];
    const peer = normalize(req.socket?.remoteAddress);
    if (!trustProxy || !isTrusted(peer)) return peer || '';
    const chain = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((value) => normalize(value))
      .filter(Boolean);
    for (let index = chain.length - 1; index >= 0; index -= 1)
      if (!isTrusted(chain[index])) return chain[index];
    return chain[0] || peer || '';
  }

  return { resolve, isTrusted, trustedProxies: allowed };
}
