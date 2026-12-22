import { preserveExpiredSession } from './drafts.js';
import { S } from './state.js';
import { apiUrl } from './api-url.js';
import { nativeSites, stageNativeForm, readNativeDownload } from './native-transfers.js';

let sessionExpiredHandler = () => {};
export class ApiError extends Error {
  constructor(message, status, payload = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = payload.code;
    this.details = payload.details;
  }
}
export function setSessionExpiredHandler(handler) {
  sessionExpiredHandler = handler;
}
// The application decides how to render an expired session; transport owns no view.
async function dropExpiredSession(owner) {
  if (!S.me || S.me !== owner) return;
  preserveExpiredSession();
  S.me = null;
  await sessionExpiredHandler();
}

export async function api(path, method = 'GET', data, options = {}) {
  const owner = S.me;
  const { signal, onUploadProgress, idempotencyKey } = options;
  const formData = typeof FormData !== 'undefined' && data instanceof FormData;
  const prepared = await stageNativeForm(data, {
    signal,
    onUploadProgress,
    send: (path, input) => api(path, 'POST', input, { signal }),
  });
  data = prepared.data;
  if (formData && !prepared.staged && typeof XMLHttpRequest !== 'undefined' && onUploadProgress)
    return xhrApi(path, method, data, options);
  const r = await fetch(apiUrl(path), {
    method,
    credentials: 'same-origin',
    headers: {
      ...(formData ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      ...prepared.headers,
    },
    body: data === undefined ? undefined : formData ? data : JSON.stringify(data),
    signal,
  });
  let b;
  try {
    b = await r.json();
  } catch {
    throw new ApiError('服务返回异常，请重试', r.status);
  }
  if (!r.ok) {
    if (r.status === 401) await dropExpiredSession(owner);
    throw new ApiError(b.error || '请求失败', r.status, b);
  }
  return b;
}

function xhrApi(path, method, data, { signal, onUploadProgress, idempotencyKey }) {
  const owner = S.me;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, apiUrl(path));
    if (idempotencyKey) xhr.setRequestHeader('Idempotency-Key', idempotencyKey);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onUploadProgress?.(event.loaded, event.total);
    });
    xhr.addEventListener('load', async () => {
      let payload;
      try {
        payload = JSON.parse(xhr.responseText || '{}');
      } catch {
        reject(new ApiError('服务返回异常，请重试', xhr.status));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401) await dropExpiredSession(owner);
        reject(new ApiError(payload.error || '请求失败', xhr.status, payload));
        return;
      }
      resolve(payload);
    });
    xhr.addEventListener('error', () => reject(Error('网络连接异常，请重试')));
    xhr.addEventListener('abort', () => reject(new DOMException('请求已取消', 'AbortError')));
    if (signal) {
      if (signal.aborted) return reject(new DOMException('请求已取消', 'AbortError'));
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(data);
  });
}

export async function apiStream(path, data, onEvent, { signal } = {}) {
  const owner = S.me;
  const formData = typeof FormData !== 'undefined' && data instanceof FormData;
  const prepared = await stageNativeForm(data, {
    signal,
    send: (path, input) => api(path, 'POST', input, { signal }),
  });
  data = prepared.data;
  const response = await fetch(apiUrl(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { ...(formData ? {} : { 'Content-Type': 'application/json' }), ...prepared.headers },
    body: formData ? data : JSON.stringify(data),
    signal,
  });
  if (!response.ok) {
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      // A reverse proxy can replace an API error with plain text or HTML.
    }
    if (response.status === 401) await dropExpiredSession(owner);
    throw new ApiError(payload.error || '请求失败', response.status, payload);
  }
  if (!response.body) throw Error('当前浏览器无法读取流式回答');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result;

  function consume(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw Error('回答传输异常，请再次尝试');
    }
    if (event.type === 'error')
      throw new ApiError(event.error || '小宣暂时无法回答', event.status, event);
    onEvent?.(event);
    if (event.type === 'done') result = event;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, newline).replace(/\r$/, ''));
        buffer = buffer.slice(newline + 1);
      }
      if (done) {
        if (buffer.trim()) consume(buffer.replace(/\r$/, ''));
        break;
      }
    }
    if (!result) throw Error('回答未完整传输，请再次尝试');
    return result;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function filenameFrom(contentDisposition, fallback) {
  const encoded = contentDisposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // Fall through to the ASCII filename when an intermediary has damaged the header.
    }
  }
  return contentDisposition?.match(/filename="?([^";]+)"?/i)?.[1] || fallback;
}

export async function download(path, fallbackFilename) {
  const owner = S.me;
  const response = await fetch(apiUrl(path), {
    credentials: 'same-origin',
    headers: nativeSites() ? { 'X-Publicity-Download': 'chunks' } : {},
  });
  if (!response.ok) {
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      // A proxy might replace an API error with a non-JSON error page.
    }
    if (response.status === 401) await dropExpiredSession(owner);
    throw new ApiError(payload.error || '下载失败，请重试', response.status, payload);
  }
  const native =
    nativeSites() && response.headers.get('content-type')?.includes('application/json')
      ? await readNativeDownload(response)
      : null;
  const url = URL.createObjectURL(native ? native.blob : await response.blob()),
    link = document.createElement('a');
  link.href = url;
  link.download =
    native?.filename || filenameFrom(response.headers.get('content-disposition'), fallbackFilename);
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
