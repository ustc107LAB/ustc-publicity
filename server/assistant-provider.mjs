import { isIP } from 'node:net';
import { decryptAssistantApiKey } from './assistant-credentials.mjs';
import { fail } from './validation.mjs';

export const DEFAULT_REQUEST_TIMEOUT_MS = 90000;

export function completionText(payload) {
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
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null;
  return { prompt, completion };
}

export async function streamingCompletion(response, onDelta) {
  if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const payload = await response.json();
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
    if (reported) usage = reported;
    const delta = completionDelta(payload);
    if (delta) {
      answer += delta;
      onDelta(delta);
    }
  }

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
  if (!answer.trim()) fail(502, '小宣暂时没有生成有效回答');
  return { answer: answer.trim(), usage };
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
  return privateHostname(
    String(address || '')
      .toLowerCase()
      .replace(/^::ffff:/, ''),
  );
}

export function providerEndpoint(value, allowLocal = false) {
  let endpoint;
  try {
    const base = new URL(String(value || '').replace(/\/+$/, '') + '/');
    if (base.protocol !== 'https:' && !(allowLocal && base.protocol === 'http:'))
      throw Error('insecure endpoint');
    if (base.username || base.password || base.search || base.hash) throw Error('invalid endpoint');
    if (!allowLocal && privateHostname(base.hostname)) throw Error('private endpoint');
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
  if (privateHostname(endpoint.hostname)) fail(400, '请求地址不能指向本机或内网');
  let addresses;
  try {
    addresses = await dnsLookup(endpoint.hostname, { all: true, verbatim: true });
  } catch {
    fail(400, '请求地址的域名无法解析');
  }
  if (!addresses?.length || addresses.some((entry) => privateAddress(entry.address)))
    fail(400, '请求地址解析到了本机或内网，已拒绝连接');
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
