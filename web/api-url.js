// The local server uses /api. The Qoder package supplies a same-origin Function prefix.
// Keeping this in one module also covers images, previews and browser-model documents.
export function apiUrl(path) {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /[\\\r\n]/.test(path)
  )
    throw Error('接口地址无效');
  const base =
    globalThis.document?.head?.querySelector('meta[name="publicity-api-base"]')?.content || '';
  if (base !== '' && base !== '/functions/v1/app') throw Error('协作台接口配置无效');
  return base + path;
}

export function resourceUrl(path) {
  return typeof path === 'string' && path.startsWith('/api/') ? apiUrl(path) : path;
}
