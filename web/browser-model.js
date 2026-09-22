import { api } from './api.js';

const prefix = 'publicity.browser-model.';
const cache = new Map();
export function browserModel(userId) {
  if (!userId) return null;
  if (cache.has(userId)) return cache.get(userId);
  try {
    const value = JSON.parse(sessionStorage.getItem(prefix + userId) || 'null');
    if (value) cache.set(userId, value);
    return value;
  } catch {
    return null;
  }
}
export function clearBrowserModel(userId) {
  cache.delete(userId);
  try {
    sessionStorage.removeItem(prefix + userId);
  } catch {
    /* Memory-only sessions are supported. */
  }
}
export function saveBrowserModel(userId, input, allowedOrigins) {
  const previous = browserModel(userId);
  const baseUrl = String(input.baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const model = String(input.model || '').trim();
  if (!model || model.length > 120) throw Error('请填写有效的模型名称');
  const apiKey =
    String(input.apiKey || '').trim() || (previous?.baseUrl === baseUrl ? previous.apiKey : '');
  if (!apiKey || apiKey.length > 1000)
    throw Error('请填写本机使用的个人 API Key；切换请求地址时需要重新填写');
  const endpoint = endpointFor(baseUrl);
  if (!allowedOrigins?.includes(endpoint.origin))
    throw Error('该模型地址尚未获准本机直连，请联系部长将其加入浏览器连接白名单');
  const config = { baseUrl, model, apiKey };
  cache.set(userId, config);
  try {
    sessionStorage.setItem(prefix + userId, JSON.stringify(config));
  } catch {
    /* Keep in memory if storage is disabled. */
  }
  return config;
}
export function withBrowserModel(settings, userId) {
  const local = browserModel(userId);
  return local
    ? {
        ...settings,
        source: 'browser',
        model: local.model,
        baseUrl: local.baseUrl,
        usage: settings.personalUsage || {
          totalTokens: 0,
          requests: 0,
          scope: 'personal',
          dailyTokenLimit: null,
        },
      }
    : settings;
}
function endpointFor(baseUrl) {
  let url;
  try {
    const base = new URL(baseUrl.replace(/\/+$/, '') + '/');
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      base.origin === globalThis.location?.origin
    )
      throw Error();
    url = new URL('chat/completions', base);
  } catch {
    throw Error('本机请求地址必须是模型服务的 HTTPS API 根地址，不能是协作台地址');
  }
  return url;
}
async function requestModel(config, payload, signal) {
  return fetch(endpointFor(config.baseUrl), {
    method: 'POST',
    mode: 'cors',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ ...payload, model: config.model }),
    signal,
  });
}
export async function testBrowserModel(config) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const started = Date.now();
  try {
    const response = await requestModel(
      config,
      {
        model: config.model,
        messages: [{ role: 'user', content: '请只回答：连接成功' }],
        max_tokens: 12,
        stream: false,
      },
      controller.signal,
    );
    if (!response.ok) throw Error(`模型返回 ${response.status}，请检查校园网、Key 权限和模型名称`);
    const payload = await response.json();
    if (!payload?.choices?.[0]?.message?.content) throw Error('模型没有返回有效回答');
    return { latencyMs: Date.now() - started };
  } catch (error) {
    if (error.name === 'AbortError') throw Error('本机连接测试超时，请确认电脑已连接校园网');
    if (error instanceof TypeError)
      throw Error('浏览器无法直连，请确认校园网及 API 的跨域许可（CORS）；不会自动改用服务器');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// The backend supplies permission-filtered context and tools. Only this browser adds its Key.
export async function relayBrowserModel(event, config, signal) {
  let sequence = 0;
  let reader;
  const send = (data) =>
    api(
      '/api/assistant/browser-response/' + encodeURIComponent(event.requestId),
      'POST',
      { sequence: sequence++, ...data },
      { signal },
    );
  try {
    if (!/^[a-f0-9-]{36}$/i.test(event.requestId) || !config) throw Error('本机配置不可用');
    const response = await requestModel(config, event.payload, signal);
    if (!response.ok) {
      await send({
        status: response.status,
        contentType: 'application/json',
        chunk: '{"error":"Model provider rejected the request"}',
        done: true,
      });
      await response.body?.cancel();
      return;
    }
    const type = String(response.headers.get('content-type') || '');
    await send({
      status: response.status,
      contentType: type.includes('text/event-stream')
        ? 'text/event-stream'
        : type.includes('application/json')
          ? 'application/json'
          : 'text/plain',
    });
    if (!response.body) throw Error('模型没有返回内容');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      bytes += value?.byteLength || 0;
      if (bytes > 2 * 1024 * 1024) throw Error('模型响应过大');
      const text = decoder.decode(value, { stream: !done });
      for (let offset = 0; offset < text.length; ) {
        let end = Math.min(offset + 8192, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        await send({ chunk: text.slice(offset, end) });
        offset = end;
      }
      if (done) {
        await send({ done: true });
        break;
      }
    }
  } catch (error) {
    if (!signal.aborted) {
      // Do not forward provider errors, URLs, or keys to the workspace.
      try {
        await send({ failed: true });
      } catch {
        /* The parent request may already be closed. */
      }
    }
  } finally {
    try {
      await reader?.cancel();
    } catch {
      /* Already closed. */
    }
  }
}
