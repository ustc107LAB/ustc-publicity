import * as fs from 'node:fs/promises';
import { context } from './context.mjs';

function objectKey(path) {
  const value = String(path);
  if (value.startsWith('/uploads/.pending/')) {
    if (!/^\/uploads\/\.pending\/[a-zA-Z0-9_.-]+$/.test(value)) throw Error('Invalid staging path');
    return (
      'pending/' + context().temporaryDirectory.split('/').at(-1) + '/' + value.split('/').at(-1)
    );
  }
  if (!value.startsWith('/uploads/')) return null;
  if (!/^\/uploads\/[a-zA-Z0-9_.-]+$/.test(value)) throw Error('Invalid storage path');
  return value.slice(1);
}
const temporary = (path) =>
  String(path).replace(/^\/uploads(?=\/|$)/, context().temporaryDirectory);
const missing = () => Object.assign(Error('File not found'), { code: 'ENOENT' });
export async function readFile(path, encoding) {
  const key = objectKey(path);
  if (!key) return fs.readFile(temporary(path), encoding);
  const object = await context().env.BUCKET.get(key);
  if (!object) throw missing();
  const bytes = Buffer.from(await object.arrayBuffer());
  return encoding
    ? bytes.toString(typeof encoding === 'string' ? encoding : encoding.encoding)
    : bytes;
}
export async function writeFile(path, bytes, options) {
  const key = objectKey(path);
  if (!key) return fs.writeFile(temporary(path), bytes, options);
  if (key.startsWith('pending/')) (context().pendingKeys ||= new Set()).add(key);
  await context().env.BUCKET.put(key, bytes);
}
export async function unlink(path) {
  const key = objectKey(path);
  if (!key) return fs.unlink(temporary(path));
  await context().env.BUCKET.delete(key);
  context().pendingKeys?.delete(key);
}
export async function rename(source, destination) {
  if (!objectKey(destination)) return fs.rename(temporary(source), temporary(destination));
  await writeFile(destination, await readFile(source));
  await unlink(source);
}
export async function stat(path) {
  const key = objectKey(path);
  if (!key) return fs.stat(temporary(path));
  const object = await context().env.BUCKET.head(key);
  if (!object) throw missing();
  return { size: object.size, mtimeMs: object.uploaded?.getTime() || 0, isFile: () => true };
}
export async function access(path) {
  if (String(path) === '/uploads') return;
  await stat(path);
}
export const mkdir = (path, options) =>
  String(path) === '/uploads/.pending' ? Promise.resolve() : fs.mkdir(temporary(path), options);
export async function open(path, flags, mode) {
  const key = objectKey(path);
  if (!key) return fs.open(temporary(path), flags, mode);
  if (key.startsWith('pending/') && flags === 'wx') {
    const state = context(),
      bucket = state.env.BUCKET;
    if (await bucket.head(key))
      throw Object.assign(Error('File already exists'), { code: 'EEXIST' });
    (state.pendingKeys ||= new Set()).add(key);
    state.pendingUploads ||= new Set();
    const partBytes = 5 * 1024 * 1024;
    let buffer = Buffer.allocUnsafe(partBytes),
      used = 0,
      upload,
      closed = false;
    const parts = [];
    async function flush() {
      if (!used) return;
      if (!upload) {
        upload = await bucket.createMultipartUpload(key);
        state.pendingUploads.add(upload);
      }
      parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, used)));
      used = 0;
    }
    return {
      async write(content, offset = 0, length = content.length - offset) {
        if (closed) throw Error('Staging file is closed');
        const end = offset + length;
        for (let cursor = offset; cursor < end; ) {
          const count = Math.min(end - cursor, partBytes - used);
          buffer.set(content.subarray(cursor, cursor + count), used);
          used += count;
          cursor += count;
          if (used === partBytes) await flush();
        }
        return { bytesWritten: length, buffer: content };
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          if (upload) {
            await flush();
            await upload.complete(parts);
            state.pendingUploads.delete(upload);
          } else await bucket.put(key, buffer.subarray(0, used));
        } finally {
          buffer = null;
        }
      },
    };
  }
  if (flags !== 'r') throw Error('R2 files are immutable');
  return {
    async read(buffer, offset = 0, length = buffer.length, position = 0) {
      const head = await context().env.BUCKET.head(key);
      if (!head) throw missing();
      const count = Math.max(0, Math.min(length, head.size - position));
      if (count) {
        const object = await context().env.BUCKET.get(key, {
          range: { offset: position, length: count },
        });
        if (!object) throw missing();
        buffer.set(new Uint8Array(await object.arrayBuffer()), offset);
      }
      return { bytesRead: count, buffer };
    },
    async close() {},
  };
}
export async function rm(path, options) {
  if (String(path) === '/uploads') {
    const state = context();
    await Promise.allSettled([...(state.pendingUploads || [])].map((upload) => upload.abort()));
    if (state.pendingKeys?.size) await state.env.BUCKET.delete([...state.pendingKeys]);
    state.pendingUploads?.clear();
    state.pendingKeys?.clear();
  }
  return fs.rm(temporary(path), options);
}
