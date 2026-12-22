// This property can only be set by the Node ingress after verifying the signature.
export const verifiedClientAddress = Symbol('verified-publicity-client-address');
export const clientAddressHeader = 'x-publicity-proxy-client-address';

function ipv4(value) {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255))
    return null;
  return parts.reduce((number, part) => number * 256 + Number(part), 0);
}

function normalize(value) {
  let address = String(value || '').trim();
  address = address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
  if (ipv4(address) !== null) return address.split('.').map(Number).join('.');
  if (!address.includes(':') || !/^[a-f\d:.]+$/i.test(address)) return '';
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return '';
  }
}

// Trust only explicitly named Function ingress proxies, never caller headers alone.
export function createSiteClientAddressResolver(trustedProxies = []) {
  const entries = Array.isArray(trustedProxies)
    ? trustedProxies
    : String(trustedProxies || '').split(',');
  const rules = entries
    .map((entry) => String(entry).trim())
    .filter(Boolean)
    .map((entry) => {
      const [host, prefix, extra] = entry.split('/');
      const address = normalize(host);
      if (
        !address ||
        extra !== undefined ||
        (prefix !== undefined &&
          (ipv4(address) === null || !/^\d{1,2}$/.test(prefix) || Number(prefix) > 32))
      )
        throw Error('SITE_TRUSTED_PROXY_ADDRESSES must contain IP addresses or IPv4 CIDRs');
      return { address, prefix: prefix === undefined ? undefined : Number(prefix) };
    });
  const trusted = (address) =>
    rules.some((rule) => {
      if (rule.prefix === undefined) return address === rule.address;
      const candidate = ipv4(address);
      if (candidate === null) return false;
      const mask = rule.prefix === 0 ? 0 : (0xffffffff << (32 - rule.prefix)) >>> 0;
      return (candidate & mask) >>> 0 === (ipv4(rule.address) & mask) >>> 0;
    });
  return (request, remoteAddress) => {
    const peer = normalize(remoteAddress);
    if (!peer || !trusted(peer)) return peer;
    const header = request.headers.get('x-forwarded-for') || '';
    if (header.length > 2048) return peer;
    const chain = header.split(',').map(normalize);
    if (chain.some((address) => !address)) return peer;
    for (let index = chain.length - 1; index >= 0; index--)
      if (!trusted(chain[index])) return chain[index];
    return chain[0] || peer;
  };
}
