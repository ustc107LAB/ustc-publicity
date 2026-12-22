import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { decryptAssistantApiKey } from './assistant-credentials.mjs';
import { fail } from './validation.mjs';

export const DEFAULT_REQUEST_TIMEOUT_MS = 90000;
// The upstream model is untrusted and unbounded: in server mode it can be the shared school
// endpoint or any public HTTPS endpoint an approved member supplies in their own settings.
// Every response is therefore read through these hard caps so one huge JSON body, one
// unterminated SSE line or an endless stream cannot exhaust this single-process server.
export const MAX_STREAM_LINE_BYTES = 1024 * 1024;
export const MAX_STREAM_ANSWER_CHARS = 200000;
export const MAX_STREAM_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

export function completionText(payload) {
  if (payload?.choices?.[0]?.finish_reason === 'length')
    fail(502, '回答达到模型长度上限，未完整生成，请调整回答长度后重试');
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) fail(502, '小宣暂时没有生成有效回答');
  if (content.length > MAX_STREAM_ANSWER_CHARS) fail(502, '模型返回回答过长，已中止本轮回答');
  return content.trim();
}

function completionDelta(payload) {
  const content = payload?.choices?.[0]?.delta?.content;
  return typeof content === 'string' ? content : '';
}

export function usageFrom(payload) {
  const usage = payload?.usage;
  if (!usage) return null;
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0)
    return null;
  return { prompt, completion };
}

// Reads a whole upstream body with a byte ceiling. `content-length` is only a hint — it can be
// absent or lie — so the bytes actually read are capped as well, and the reader is cancelled
// (which cancels the upstream request) as soon as the ceiling is crossed.
async function providerText(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    fail(502, '模型返回内容过大，已中止本轮回答');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value?.length || 0;
      if (bytes > maxBytes) fail(502, '模型返回内容过大，已中止本轮回答');
      chunks.push(decoder.decode(value || new Uint8Array(), { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* The provider may already have closed the body. */
    }
    reader.releaseLock();
  }
  return chunks.join('');
}

// Non-streaming replacement for `response.json()` with the same throw-on-bad-JSON contract.
export async function providerJson(response, maxBytes = MAX_JSON_BODY_BYTES) {
  return JSON.parse(await providerText(response, maxBytes));
}

export async function streamingCompletion(response, onDelta, onUsage = () => {}) {
  if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const payload = await providerJson(response);
    const usage = usageFrom(payload);
    if (usage) onUsage(usage);
    if (payload?.choices?.[0]?.finish_reason === 'length')
      fail(502, '回答达到模型长度上限，未完整生成，请调整回答长度后重试');
    const answer = completionText(payload);
    await onDelta(answer);
    return { answer, usage: usageFrom(payload) };
  }
  if (!response.body) fail(502, '模型服务没有返回可读取的内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let answer = '';
  let usage = null;
  let finished = false;
  let completionFinished = false;
  let streamBytes = 0;

  async function consume(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      finished = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw Error('模型流式返回格式无效');
    }
    if (payload?.error) throw Error('模型流式生成失败');
    const reported = usageFrom(payload);
    if (reported) {
      usage = reported;
      onUsage(reported);
    }
    const reason = payload?.choices?.[0]?.finish_reason;
    if (reason === 'length') fail(502, '回答达到模型长度上限，未完整生成，请调整回答长度后重试');
    if (reason) completionFinished = true;
    const delta = completionDelta(payload);
    if (delta) {
      answer += delta;
      if (answer.length > MAX_STREAM_ANSWER_CHARS)
        fail(502, '模型回答超过服务器长度上限，已中止本轮回答');
      // Awaiting here makes a slow client apply backpressure to the upstream read loop.
      await onDelta(delta);
    }
  }

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      streamBytes += value?.length || 0;
      if (streamBytes > MAX_STREAM_BODY_BYTES) fail(502, '模型返回内容过大，已中止本轮回答');
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        await consume(line);
        if (finished) break;
      }
      // Only the still-unterminated remainder is bounded here; completed lines were consumed.
      if (!finished && buffer.length > MAX_STREAM_LINE_BYTES)
        fail(502, '模型返回的单行内容过长，已中止本轮回答');
      if (done) {
        if (buffer.trim()) await consume(buffer.replace(/\r$/, ''));
        break;
      }
    }
    if (!finished && !completionFinished) fail(502, '模型回答中途结束，请再次尝试');
    if (!answer.trim()) fail(502, '小宣暂时没有生成有效回答');
    return { answer: answer.trim(), usage };
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* The provider may already have closed the stream. */
    }
    reader.releaseLock();
  }
}

function ipv6Groups(value) {
  let text = String(value || '').toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const parts = text.split('::');
  if (parts.length > 2) return null;
  const parse = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.includes('.')) {
        if (index !== tokens.length - 1) return null;
        const octets = token.split('.').map(Number);
        if (
          octets.length !== 4 ||
          octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
        )
          return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };
  const head = parse(parts[0]);
  const tail = parts.length === 2 ? parse(parts[1]) : [];
  if (!head || !tail) return null;
  if (parts.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...Array(missing).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
}

function privateIPv4FromGroups(high, low) {
  return privateHostname(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
}

function privateIPv6(value) {
  const groups = ipv6Groups(value);
  if (!groups) return true;
  // :: (unspecified) and ::1 (loopback).
  if (groups.slice(0, 7).every((group) => group === 0)) return true;
  // IPv4-mapped ::ffff:0:0/96.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff)
    return privateIPv4FromGroups(groups[6], groups[7]);
  // Deprecated IPv4-compatible ::/96; :: and ::1 were handled above.
  if (groups.slice(0, 6).every((group) => group === 0))
    return privateIPv4FromGroups(groups[6], groups[7]);
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48 are not public unicast.
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true;
  // Unique local fc00::/7, link-local fe80::/10, deprecated site-local fec0::/10.
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8.
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // Discard-only 100::/64 and documentation 2001:db8::/32.
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // 6to4 2002::/16 embeds an IPv4 address in groups 1 and 2.
  if (groups[0] === 0x2002) return privateIPv4FromGroups(groups[1], groups[2]);
  return false;
}

function privateHostname(hostname) {
  const value = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local'))
    return true;
  const family = isIP(value);
  if (family === 4) {
    const [a, b, c] = value.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (family === 6) return privateIPv6(value);
  return false;
}

function privateAddress(address) {
  let value = String(address || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (isIP(value) === 6) {
    try {
      // URL canonicalization expands/collapses IPv6 forms such as 0:0:0:0:0:ffff:7f00:1.
      value = new URL(`https://[${value}]/`).hostname.slice(1, -1);
    } catch {
      return true;
    }
  }
  return privateHostname(value);
}

export function providerEndpoint(value, allowLocal = false) {
  let endpoint;
  try {
    const base = new URL(String(value || '').replace(/\/+$/, '') + '/');
    if (base.protocol !== 'https:' && !(allowLocal && base.protocol === 'http:'))
      throw Error('insecure endpoint');
    if (base.username || base.password || base.search || base.hash) throw Error('invalid endpoint');
    if (!allowLocal && privateAddress(base.hostname)) throw Error('private endpoint');
    endpoint = new URL('chat/completions', base);
  } catch {
    fail(400, '请求地址必须是可公开访问的 HTTPS API 根地址');
  }
  return endpoint;
}

export async function assertPublicProvider(endpoint, dnsLookup, allowedHosts = []) {
  const allowlist = new Set(
    allowedHosts.map((host) => String(host).trim().toLowerCase()).filter(Boolean),
  );
  if (allowlist.size && !allowlist.has(endpoint.hostname.toLowerCase()))
    fail(400, '请求地址不在服务器允许的模型域名列表中');
  if (privateAddress(endpoint.hostname)) fail(400, '请求地址不能指向本机或内网');
  let addresses;
  try {
    const literal = endpoint.hostname.replace(/^\[|\]$/g, '');
    addresses = isIP(literal)
      ? [{ address: literal, family: isIP(literal) }]
      : await dnsLookup(endpoint.hostname, { all: true, verbatim: true });
  } catch {
    fail(400, '请求地址的域名无法解析');
  }
  if (
    !addresses?.length ||
    addresses.some((entry) => !isIP(entry.address) || privateAddress(entry.address))
  )
    fail(400, '请求地址解析到了本机或内网，已拒绝连接');
  return addresses;
}

// Pin personal requests to the addresses just validated, while retaining the
// original hostname for certificate verification. Never follow provider redirects.
export async function fetchProvider(
  endpoint,
  options,
  { personal, fetchImpl, dnsLookup, allowedHosts = [] },
) {
  const addresses = personal ? await assertPublicProvider(endpoint, dnsLookup, allowedHosts) : null;
  if (!personal || fetchImpl !== globalThis.fetch)
    return fetchImpl(endpoint, { ...options, redirect: 'error' });
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      endpoint,
      {
        method: options.method,
        headers: { 'Accept-Encoding': 'gzip, deflate, br', ...options.headers },
        signal: options.signal,
        lookup(_hostname, lookupOptions, callback) {
          const checked = addresses.map(({ address }) => ({ address, family: isIP(address) }));
          if (lookupOptions?.all) callback(null, checked);
          else callback(null, checked[0].address, checked[0].family);
        },
      },
      (res) => {
        try {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value !== undefined)
              headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          if (res.statusCode >= 300 && res.statusCode < 400) {
            res.resume();
            reject(
              Object.assign(Error('模型地址发生重定向，请填写最终 HTTPS API 地址'), {
                status: 502,
              }),
            );
            return;
          }
          const encoding = String(headers.get('content-encoding') || '')
            .toLowerCase()
            .trim();
          const decode =
            encoding === 'gzip'
              ? createGunzip()
              : encoding === 'deflate'
                ? createInflate()
                : encoding === 'br'
                  ? createBrotliDecompress()
                  : null;
          if (encoding && encoding !== 'identity' && !decode)
            fail(502, '模型服务使用了不支持的响应压缩格式');
          const body = decode ? pipeline(res, decode, () => {}) : res;
          if (decode) {
            headers.delete('content-encoding');
            headers.delete('content-length');
          }
          const empty = [204, 205].includes(res.statusCode);
          if (empty) body.resume();
          resolve(
            new Response(empty ? null : Readable.toWeb(body), {
              status: res.statusCode,
              headers,
            }),
          );
        } catch (error) {
          res.destroy();
          reject(error);
        }
      },
    );
    req.once('error', reject);
    req.end(options.body);
  });
}

// One retry is attempted for transient provider errors (429/5xx). The wait honours a numeric
// Retry-After (seconds) or an HTTP-date, is clamped, carries jitter, and stays bounded.
export const RETRY_BASE_DELAY_MS = 800;
export const RETRY_MAX_DELAY_MS = 8000;

export function retryDelayMs(retryAfter, attempt = 0, random = Math.random) {
  const header = String(retryAfter ?? '').trim();
  let wait = 0;
  if (/^\d+$/.test(header)) wait = Number(header) * 1000;
  else if (header) {
    const at = Date.parse(header);
    if (Number.isFinite(at)) wait = at - Date.now();
  }
  if (!Number.isFinite(wait) || wait <= 0) wait = RETRY_BASE_DELAY_MS * 2 ** Math.min(attempt, 3);
  wait = Math.min(Math.max(wait, 0), RETRY_MAX_DELAY_MS);
  return Math.min(RETRY_MAX_DELAY_MS, Math.round(wait + random() * RETRY_BASE_DELAY_MS));
}

export function estimatedPromptUnits(messages) {
  return messages.reduce((total, message) => {
    if (!Array.isArray(message.content)) return total + String(message.content || '').length;
    return (
      total +
      message.content.reduce(
        (sum, part) => sum + (part.type === 'text' ? String(part.text || '').length : 20000),
        0,
      )
    );
  }, 0);
}

export function estimatedTokens(messages, answer = '') {
  const promptChars = estimatedPromptUnits(messages);
  return {
    prompt: Math.max(1, Math.ceil(promptChars / 2.5)),
    completion: Math.max(1, Math.ceil(String(answer).length / 2.5)),
  };
}

export function createProviderResolver({ get, apiKey, baseUrl, model, credentialKey }) {
  const sharedProviderEnabled = Boolean(apiKey?.trim());
  function providerFor(userId) {
    const personal = get('SELECT * FROM assistant_provider_settings WHERE user_id=?', userId);
    if (personal) {
      let personalApiKey;
      try {
        personalApiKey = decryptAssistantApiKey(personal.api_key_ciphertext, credentialKey);
      } catch {
        fail(503, '个人 API Key 无法解密，请在模型设置中重新保存');
      }
      return {
        apiKey: personalApiKey,
        endpoint: providerEndpoint(personal.base_url),
        model: personal.model,
        personal: true,
        source: 'personal',
      };
    }
    if (!sharedProviderEnabled) fail(503, '请先在小宣的模型设置中填写 API Key、请求地址和模型名称');
    return {
      apiKey: apiKey.trim(),
      endpoint: providerEndpoint(baseUrl, true),
      model,
      personal: false,
      source: 'shared',
    };
  }
  return { providerFor, sharedProviderEnabled };
}
