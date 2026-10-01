import { preserveExpiredSession } from './drafts.js';
import { S } from './state.js';
import { renderAuth } from './views/auth.js';
import { prepareSitesPreviews } from './sites-previews.js';
export async function api(path, method = 'GET', data, options = {}) {
  const { signal, onUploadProgress, idempotencyKey } = options;
  const formData = typeof FormData !== 'undefined' && data instanceof FormData;
  if (S.config.hosting === 'sites' && formData) await prepareSitesPreviews(path, data, signal);
  if (formData && typeof XMLHttpRequest !== 'undefined' && onUploadProgress)
    return xhrApi(path, method, data, options);
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(formData ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: data === undefined ? undefined : formData ? data : JSON.stringify(data),
    signal,
  });
  let b;
  try {
    b = await r.json();
  } catch {
    throw Error('服务返回异常，请重试');
  }
  if (!r.ok) {
    if (r.status === 401 && S.me) {
      preserveExpiredSession();
      S.me = null;
      renderAuth();
    }
    throw Error(b.error || '请求失败');
  }
  return b;
}

function xhrApi(path, method, data, { signal, onUploadProgress, idempotencyKey }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    if (idempotencyKey) xhr.setRequestHeader('Idempotency-Key', idempotencyKey);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onUploadProgress?.(event.loaded, event.total);
    });
    xhr.addEventListener('load', () => {
      let payload;
      try {
        payload = JSON.parse(xhr.responseText || '{}');
      } catch {
        reject(Error('服务返回异常，请重试'));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401 && S.me) {
          preserveExpiredSession();
          S.me = null;
          renderAuth();
        }
        reject(Error(payload.error || '请求失败'));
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
  const formData = typeof FormData !== 'undefined' && data instanceof FormData;
  if (S.config.hosting === 'sites' && formData) await prepareSitesPreviews(path, data, signal);
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: formData ? {} : { 'Content-Type': 'application/json' },
    body: formData ? data : JSON.stringify(data),
    signal,
  });
  if (!response.ok) {
    let message = '请求失败';
    try {
      message = (await response.json()).error || message;
    } catch {
      // A reverse proxy can replace an API error with plain text or HTML.
    }
    if (response.status === 401 && S.me) {
      preserveExpiredSession();
      S.me = null;
      renderAuth();
    }
    throw Error(message);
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
    if (event.type === 'error') throw Error(event.error || '小宣暂时无法回答');
    onEvent?.(event);
    if (event.type === 'done') result = event;
  }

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
  const response = await fetch(path, { credentials: 'same-origin' });
  if (!response.ok) {
    let message = '下载失败，请重试';
    try {
      message = (await response.json()).error || message;
    } catch {
      // A proxy might replace an API error with a non-JSON error page.
    }
    if (response.status === 401 && S.me) {
      preserveExpiredSession();
      S.me = null;
      renderAuth();
    }
    throw Error(message);
  }
  const url = URL.createObjectURL(await response.blob()),
    link = document.createElement('a');
  link.href = url;
  link.download = filenameFrom(response.headers.get('content-disposition'), fallbackFilename);
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
