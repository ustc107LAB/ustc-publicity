import { apiUrl } from './api-url.js';

export const nativeSites = () =>
  globalThis.document?.head?.querySelector('meta[name="publicity-runtime"]')?.content ===
  'qoder-native';
function base64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(binary);
}

// Preserve all five original 10 MiB files while each HTTP request stays small.
export async function stageNativeForm(data, { send, signal, onUploadProgress }) {
  if (!nativeSites() || !(data instanceof FormData)) return { data, headers: {}, staged: false };
  const fields = new FormData(),
    files = [];
  for (const [name, value] of data.entries()) {
    if (typeof value === 'string') fields.append(name, value);
    else files.push(value);
  }
  if (!files.length) return { data, headers: {}, staged: false };
  if (files.length > 5) throw Error('一次最多提交 5 个附件');
  const ids = [],
    total = files.reduce((sum, file) => sum + file.size, 0);
  let loaded = 0;
  // Expose cancellation before waiting for the first part to finish. A slow
  // connection may spend tens of seconds inside that first request.
  onUploadProgress?.(0, total);
  for (const file of files) {
    signal?.throwIfAborted();
    const upload = await send('/api/native/uploads', {
      name: file.name,
      type: file.type,
      size: file.size,
    });
    ids.push(upload.id);
    for (let offset = 0; offset < file.size; offset += upload.partBytes) {
      const bytes = new Uint8Array(
        await file.slice(offset, offset + upload.partBytes).arrayBuffer(),
      );
      await send('/api/native/uploads/' + upload.id, { offset, data: base64(bytes) });
      loaded += bytes.length;
      onUploadProgress?.(loaded, total);
    }
    await send('/api/native/uploads/' + upload.id + '/complete', {});
  }
  return { data: fields, headers: { 'X-Publicity-Upload-Ids': JSON.stringify(ids) }, staged: true };
}

export async function readNativeDownload(response, fetcher = fetch) {
  const manifest = await response.json(),
    info = manifest.nativeDownload;
  if (
    !info ||
    !Number.isInteger(info.parts) ||
    info.parts < 0 ||
    info.parts > 4096 ||
    !/^[a-f0-9-]{36}$/i.test(info.id)
  )
    throw Error('下载信息不完整，请重试');
  const parts = [];
  let size = 0;
  for (let index = 0; index < info.parts; index++) {
    const part = await fetcher(apiUrl('/api/native/downloads/' + info.id + '/' + index), {
      credentials: 'same-origin',
    });
    if (!part.ok) throw Error('下载中断，请重新下载');
    const bytes = await part.arrayBuffer();
    size += bytes.byteLength;
    if (size > info.size) throw Error('下载内容校验失败，请重试');
    parts.push(bytes);
  }
  if (size !== info.size) throw Error('下载不完整，请重新下载');
  // A normal, single ZIP/document is reconstructed; its original format stays intact.
  return { blob: new Blob(parts, { type: info.mime }), filename: info.filename };
}
