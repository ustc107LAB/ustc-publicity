import { api } from './api.js';
import { apiUrl } from './api-url.js';

const browserImageMime = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
]);
const imageDataCache = new WeakMap();

function bytesDataUrl(buffer, mime) {
  const bytes = new Uint8Array(buffer);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32768)
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  return `data:${mime};base64,${btoa(chunks.join(''))}`;
}

async function imageDataUrl(file) {
  const extension = String(file?.name || '')
    .split('.')
    .at(-1)
    .toLowerCase();
  const mime = browserImageMime.get(extension);
  if (!mime || (file.type && file.type.toLowerCase() !== mime))
    throw Error('图片附件格式与模型请求不匹配');
  let cached = imageDataCache.get(file);
  if (!cached) {
    cached = file
      .arrayBuffer()
      .then((buffer) => bytesDataUrl(buffer, mime))
      .catch(() => {
        throw Error('图片附件无法读取');
      });
    imageDataCache.set(file, cached);
  }
  return cached;
}

async function embeddedImageDataUrl(requestId, index, signal) {
  if (!/^[a-f0-9-]{36}$/i.test(requestId || '')) throw Error('文档内图片附件请求无效');
  const response = await fetch(apiUrl(`/api/assistant/browser-image/${requestId}/${index}`), {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  const mime = String(response.headers.get('content-type') || '').split(';')[0];
  if (!response.ok || ![...browserImageMime.values()].includes(mime))
    throw Error('文档内图片附件无法读取');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 10 * 1024 * 1024) throw Error('文档内图片附件过大');
  return bytesDataUrl(bytes, mime);
}

export async function hydrateBrowserImages(payload, files, requestId, signal) {
  const messages = await Promise.all(
    payload.messages.map(async (message) => {
      if (!Array.isArray(message.content)) return message;
      const content = await Promise.all(
        message.content.map(async (part) => {
          if (part.type !== 'image_url') return part;
          const reference = part.image_url?.url || '';
          const upload = /^assistant-upload:([0-4])$/.exec(reference);
          const embedded = /^assistant-document:([0-7])$/.exec(reference);
          if (!upload && !embedded) return part;
          const file = upload ? files[Number(upload[1])] : null;
          if (upload && !file) throw Error('本机图片附件不存在，请重新添加后发送');
          return {
            ...part,
            image_url: {
              ...part.image_url,
              url: upload
                ? await imageDataUrl(file)
                : await embeddedImageDataUrl(requestId, embedded[1], signal),
            },
          };
        }),
      );
      return { ...message, content };
    }),
  );
  return { ...payload, messages };
}

// Credentials are fetched for one request and never persisted in browser storage.
export async function browserModel(signal) {
  return api('/api/assistant/browser-credentials', 'POST', {}, { signal });
}
export function clearBrowserModel(userId) {
  try {
    sessionStorage.removeItem('publicity.browser-model.' + userId);
  } catch {
    /* Legacy storage may be disabled. */
  }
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
  const timer = setTimeout(() => controller.abort(), 30000);
  const started = Date.now();
  try {
    const payload = {
      messages: [{ role: 'user', content: '请只回答：连接成功' }],
      max_tokens: 32,
      stream: true,
    };
    let response = await requestModel(config, payload, controller.signal);
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      response = await requestModel(config, payload, controller.signal);
    }
    if (!response.ok) throw Error(`模型返回 ${response.status}，请检查校园网、Key 权限和模型名称`);
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const result = await response.json();
      if (result?.error || !Array.isArray(result?.choices) || result.choices.length === 0)
        throw Error('模型响应格式无法识别');
    } else if (contentType.includes('text/event-stream')) {
      await response.body?.cancel();
    } else {
      throw Error('模型响应格式无法识别');
    }
    return { latencyMs: Date.now() - started };
  } catch (error) {
    if (error.name === 'AbortError')
      throw Error('本机连接检测 30 秒内未完成；设置已保存，可重试检测或直接提问');
    if (error instanceof TypeError)
      throw Error('浏览器无法直连，请确认校园网及 API 的跨域许可（CORS）；不会自动改用服务器');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Each relay POST is a full Function invocation that reloads the workspace, so
// per-token uploads exhaust the platform database rate limit during one answer.
const RELAY_FLUSH_MS = 1500;
const RELAY_FLUSH_CHARS = 8192;
const RELAY_SEND_ATTEMPTS = 3;
const RELAY_FAILURE_ATTEMPTS = 3;
const RELAY_RETRY_BASE_MS = 500;

function browserFailureReason(error) {
  const message = String(error?.message || '');
  if (message.includes('图片附件')) return 'image';
  if (message.includes('模型响应过大')) return 'too-large';
  return '';
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

function retryableRelayFailure(error) {
  if (!error || error.name === 'AbortError') return false;
  if (typeof error.status === 'number')
    return [408, 425, 429, 500, 502, 503, 504].includes(error.status);
  // Network failures from fetch surface as TypeError; ApiError carries a status.
  return error.name !== 'ApiError';
}

// The backend supplies permission-filtered context and tools. Only this browser adds its Key.
export async function relayBrowserModel(event, config, signal, files = []) {
  let sequence = 0;
  let reader;
  const path = '/api/assistant/browser-response/' + encodeURIComponent(event.requestId || '');
  // The sequence advances only after the platform acknowledges the fragment, so a
  // retry repeats the same delivery instead of desynchronising the relay.
  const post = (data, postSignal = signal) =>
    api(path, 'POST', { sequence, ...data }, { signal: postSignal });
  const send = async (data) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await post(data);
        sequence++;
        return;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt + 1 >= RELAY_SEND_ATTEMPTS || !retryableRelayFailure(error)) throw error;
        await waitForRetry(RELAY_RETRY_BASE_MS * (attempt + 1), signal);
      }
    }
  };
  try {
    if (!/^[a-f0-9-]{36}$/i.test(event.requestId) || !config) throw Error('本机配置不可用');
    const response = await requestModel(
      config,
      await hydrateBrowserImages(event.payload, files, event.requestId, signal),
      signal,
    );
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
    let pending = '';
    let lastFlush = Date.now();
    const flush = async () => {
      if (!pending) return;
      const text = pending;
      pending = '';
      lastFlush = Date.now();
      await send({ chunk: text });
    };
    while (true) {
      const { value, done } = await reader.read();
      bytes += value?.byteLength || 0;
      if (bytes > 2 * 1024 * 1024) throw Error('模型响应过大');
      pending += decoder.decode(value, { stream: !done });
      while (pending.length >= RELAY_FLUSH_CHARS) {
        let end = RELAY_FLUSH_CHARS;
        if (/[\uD800-\uDBFF]/.test(pending[end - 1])) end--;
        const text = pending.slice(0, end);
        pending = pending.slice(end);
        lastFlush = Date.now();
        await send({ chunk: text });
      }
      if (pending && Date.now() - lastFlush >= RELAY_FLUSH_MS) await flush();
      if (done) {
        await flush();
        await send({ done: true });
        break;
      }
    }
  } catch (error) {
    if (!signal?.aborted) {
      // Do not forward provider errors, URLs, or keys to the workspace. Report at
      // the unacknowledged sequence so the server stops waiting immediately, and
      // keep retrying the terminal sentinel until the platform records it.
      const reason = browserFailureReason(error);
      const failure = { failed: true, ...(reason ? { reason } : {}) };
      for (let attempt = 0; attempt < RELAY_FAILURE_ATTEMPTS && !signal?.aborted; attempt++) {
        try {
          await post(failure, new AbortController().signal);
          break;
        } catch (deliveryError) {
          if (attempt + 1 >= RELAY_FAILURE_ATTEMPTS || !retryableRelayFailure(deliveryError)) break;
          try {
            await waitForRetry(RELAY_RETRY_BASE_MS * (attempt + 1), signal);
          } catch {
            break;
          }
        }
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
