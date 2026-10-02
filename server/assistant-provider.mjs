import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { decryptAssistantApiKey } from './assistant-credentials.mjs';
import { fail } from './validation.mjs';

export const DEFAULT_REQUEST_TIMEOUT_MS = 90000;

export function completionText(payload) {
  if (payload?.choices?.[0]?.finish_reason === 'length')
    fail(502, '回答达到模型长度上限，未完整生成，请调整回答长度后重试');
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) fail(502, '小宣暂时没有生成有效回答');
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

export async function streamingCompletion(response, onDelta, onUsage = () => {}) {
  if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const payload = await response.json();
    const usage = usageFrom(payload);
    if (usage) onUsage(usage);
    if (payload?.choices?.[0]?.finish_reason === 'length')
      fail(502, '回答达到模型长度上限，未完整生成，请调整回答长度后重试');
    const answer = completionText(payload);
    onDelta(answer);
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

  function consume(line) {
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
      onDelta(delta);
    }
  }

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        consume(line);
        if (finished) break;
      }
      if (done) {
        if (buffer.trim()) consume(buffer.replace(/\r$/, ''));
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

function privateHostname(hostname) {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local'))
    return true;
  if (isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (isIP(value) === 6)
    return value === '::1' || value === '::' || /^f[cd]/.test(value) || /^fe[89ab]/.test(value);
  return false;
}

function privateAddress(address) {
  let value = String(address || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (isIP(value) === 6) value = new URL(`https://[${value}]/`).hostname.slice(1, -1);
  // URL normalizes mapped IPv4 literals to two hexadecimal IPv6 groups.
  const mapped = value.match(/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
  if (mapped) {
    const high = parseInt(mapped[1], 16),
      low = parseInt(mapped[2], 16);
    value = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return privateHostname(value.replace(/^::ffff:/, ''));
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
