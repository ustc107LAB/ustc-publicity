import { S } from './state.js';
import { renderAuth } from './views/auth.js';
export async function api(path, method = 'GET', data) {
  const formData = typeof FormData !== 'undefined' && data instanceof FormData;
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: formData ? {} : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : formData ? data : JSON.stringify(data),
  });
  let b;
  try {
    b = await r.json();
  } catch {
    throw Error('服务返回异常，请重试');
  }
  if (!r.ok) {
    if (r.status === 401 && S.me) {
      S.me = null;
      renderAuth();
    }
    throw Error(b.error || '请求失败');
  }
  return b;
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
