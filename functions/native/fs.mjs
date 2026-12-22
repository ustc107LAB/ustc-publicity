import { posix as path } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { nativeContext } from './context.mjs';

export const constants = { R_OK: 4, W_OK: 2, COPYFILE_EXCL: 1 };
const normalize = (value) =>
  path.resolve(
    '/',
    (value instanceof URL ? decodeURIComponent(value.pathname) : String(value))
      .replaceAll('\\', '/')
      .replace(/^[A-Za-z]:/, ''),
  );
const failure = (code, file) => Object.assign(Error(`${code}: ${file}`), { code, path: file });
const current = () => {
  const context = nativeContext();
  context.files ??= new Map();
  context.directories ??= new Set(['/']);
  return context;
};
const item = (file) => current().files.get(normalize(file));
export function initializeFiles(files = {}) {
  const context = current();
  for (const [name, metadata] of Object.entries(files)) {
    const file = normalize(name);
    mkdirSync(path.dirname(file), { recursive: true });
    context.files.set(file, { ...metadata });
  }
}
export function fileManifest(uploadDir = '/workspace/uploads') {
  const prefix = normalize(uploadDir) + '/';
  return Object.fromEntries(
    [...current().files]
      .filter(([file]) => file.startsWith(prefix) && !file.startsWith(prefix + '.pending/'))
      .map(([file, metadata]) => {
        if (metadata.bytes) throw Error('Unflushed platform file: ' + file);
        return [file, { size: metadata.size, chunks: metadata.chunks, mtimeMs: metadata.mtimeMs }];
      }),
  );
}
export function mkdirSync(directory, options = {}) {
  const file = normalize(directory),
    context = current();
  if (context.files.has(file)) throw failure('ENOTDIR', file);
  if (options.recursive && file !== '/') mkdirSync(path.dirname(file), options);
  context.directories.add(file);
  return file;
}
export async function mkdir(directory, options) {
  return mkdirSync(directory, options);
}
export function existsSync(file) {
  const value = normalize(file);
  return current().files.has(value) || current().directories.has(value);
}
export function statSync(file) {
  const value = normalize(file),
    metadata = item(value),
    directory = current().directories.has(value);
  if (!metadata && !directory) throw failure('ENOENT', value);
  return {
    size: metadata?.size || 0,
    mtimeMs: metadata?.mtimeMs || 0,
    isFile: () => Boolean(metadata),
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  };
}
export async function stat(file) {
  return statSync(file);
}
export const lstat = stat;
export async function access(file) {
  statSync(file);
}
export function readFileSync(file, encoding) {
  // Composition metadata is included by the build; no host file is read.
  if (path.basename(normalize(file)) === 'package.json') {
    const value = Buffer.from(JSON.stringify({ version: '0.1.0' }));
    return encoding ? value.toString(encoding) : value;
  }
  const metadata = item(file);
  if (!metadata) throw failure('ENOENT', normalize(file));
  if (!metadata.bytes) throw failure('EAGAIN', 'Use asynchronous platform file reading');
  return encoding ? metadata.bytes.toString(encoding) : Buffer.from(metadata.bytes);
}
export async function* fileChunks(file, scope = null) {
  // Response streams may continue after the request's AsyncLocalStorage scope
  // ends (the platform's Deno runtime does not carry it across the pipeline).
  // Bind the workspace explicitly when the stream is created.
  const context = scope || current();
  const metadata = context.files.get(normalize(file));
  if (!metadata) throw failure('ENOENT', normalize(file));
  if (metadata.bytes) {
    yield metadata.bytes;
    return;
  }
  for (const chunk of metadata.chunks) yield await context.blobs.get(chunk);
}
export async function readFile(file, options) {
  const buffers = [];
  for await (const chunk of fileChunks(file)) buffers.push(chunk);
  const bytes = Buffer.concat(buffers);
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}
export function createReadStream(file) {
  return Readable.from(fileChunks(file, current()));
}
export function writeFileSync(file, bytes, options = {}) {
  const value = normalize(file);
  if (options.flag === 'wx' && existsSync(value)) throw failure('EEXIST', value);
  mkdirSync(path.dirname(value), { recursive: true });
  const buffer = Buffer.from(bytes);
  current().files.set(value, {
    bytes: buffer,
    size: buffer.length,
    chunks: [],
    mtimeMs: Date.now(),
  });
}
export async function open(file, flags = 'r') {
  const value = normalize(file),
    context = current();
  if (flags === 'r') {
    const metadata = item(value);
    if (!metadata) throw failure('ENOENT', value);
    let cursor = 0;
    return {
      async read(buffer, offset = 0, length = buffer.length - offset, position = cursor) {
        const end = Math.min(metadata.size, position + length);
        let sourceOffset = 0,
          count = 0;
        const chunks = metadata.bytes
          ? [{ bytes: metadata.bytes, size: metadata.bytes.length }]
          : metadata.chunks;
        for (const chunk of chunks) {
          const chunkEnd = sourceOffset + chunk.size;
          if (chunkEnd > position && sourceOffset < end) {
            const bytes = chunk.bytes || (await context.blobs.get(chunk));
            const from = Math.max(0, position - sourceOffset),
              to = Math.min(bytes.length, end - sourceOffset);
            bytes.copy(buffer, offset + count, from, to);
            count += to - from;
          }
          sourceOffset = chunkEnd;
          if (sourceOffset >= end) break;
        }
        cursor = position + count;
        return { bytesRead: count, buffer };
      },
      async close() {},
    };
  }
  if (flags.includes('x') && existsSync(value)) throw failure('EEXIST', value);
  if (!/[wa]/.test(flags)) throw Error('Only platform streaming writes use open()');
  mkdirSync(path.dirname(value), { recursive: true });
  const chunks = [];
  let buffered = [],
    bufferedBytes = 0,
    size = 0,
    closed = false;
  const previous = context.files.get(value);
  const metadata = { size, chunks, mtimeMs: Date.now() };
  context.files.set(value, metadata);
  // A failed write must not leave a partial file in the cleanup manifest, or
  // its already-uploaded chunks would be treated as referenced forever.
  const abandon = () => {
    closed = true;
    if (context.files.get(value) === metadata) {
      if (previous) context.files.set(value, previous);
      else context.files.delete(value);
    }
  };
  const flush = async () => {
    if (!bufferedBytes) return;
    const bytes = Buffer.concat(buffered, bufferedBytes);
    chunks.push(await context.blobs.put(bytes));
    buffered = [];
    bufferedBytes = 0;
  };
  return {
    async write(bytes, offset = 0, length = bytes.length - offset, position = null) {
      if (closed) throw failure('EBADF', value);
      try {
        if (position !== null && position !== size)
          throw Error('Platform files require sequential writes');
        const source = Buffer.from(bytes.buffer, bytes.byteOffset + offset, length);
        for (let cursor = 0; cursor < source.length; ) {
          const next = Math.min(source.length - cursor, context.blobs.chunkBytes - bufferedBytes);
          buffered.push(Buffer.from(source.subarray(cursor, cursor + next)));
          bufferedBytes += next;
          size += next;
          cursor += next;
          if (bufferedBytes === context.blobs.chunkBytes) await flush();
        }
        metadata.size = size;
        return { bytesWritten: length, buffer: bytes };
      } catch (error) {
        abandon();
        throw error;
      }
    },
    async close() {
      if (closed) return;
      try {
        await flush();
      } catch (error) {
        abandon();
        throw error;
      }
      metadata.size = size;
      closed = true;
    },
  };
}
export async function writeFile(file, bytes, options = {}) {
  const handle = await open(file, options.flag || 'w');
  try {
    await handle.write(Buffer.from(bytes));
  } finally {
    await handle.close();
  }
}
export function createWriteStream(file, options = {}) {
  const handle = open(file, options.flags || 'w');
  return new Writable({
    write(chunk, _encoding, callback) {
      void handle.then((file) => file.write(chunk)).then(() => callback(), callback);
    },
    final(callback) {
      void handle.then((file) => file.close()).then(() => callback(), callback);
    },
  });
}
export function readdirSync(directory, options = {}) {
  const file = normalize(directory),
    context = current();
  if (!context.directories.has(file)) throw failure('ENOENT', file);
  const prefix = file === '/' ? '/' : file + '/';
  const names = new Set(
    [...context.directories, ...context.files.keys()]
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) => entry.slice(prefix.length).split('/')[0])
      .filter(Boolean),
  );
  return [...names].sort().map((name) =>
    options.withFileTypes
      ? {
          name,
          isFile: () => context.files.has(path.join(file, name)),
          isDirectory: () => context.directories.has(path.join(file, name)),
          isSymbolicLink: () => false,
        }
      : name,
  );
}
export async function readdir(directory, options) {
  return readdirSync(directory, options);
}
export function renameSync(source, destination) {
  const from = normalize(source),
    to = normalize(destination),
    context = current();
  if (!context.files.has(from)) throw failure('ENOENT', from);
  mkdirSync(path.dirname(to), { recursive: true });
  context.files.set(to, context.files.get(from));
  context.files.delete(from);
}
export async function rename(source, destination) {
  return renameSync(source, destination);
}
export async function unlink(file) {
  if (!current().files.delete(normalize(file))) throw failure('ENOENT', normalize(file));
}
export function rmSync(file, options = {}) {
  const name = normalize(file),
    context = current();
  if (context.files.delete(name)) return;
  if (!context.directories.has(name)) {
    if (!options.force) throw failure('ENOENT', name);
    return;
  }
  if (!options.recursive && readdirSync(name).length) throw failure('ENOTEMPTY', name);
  for (const entry of [...context.files.keys()])
    if (entry.startsWith(name + '/')) context.files.delete(entry);
  for (const entry of [...context.directories])
    if (entry === name || entry.startsWith(name + '/')) context.directories.delete(entry);
}
export async function rm(file, options) {
  return rmSync(file, options);
}
export function mkdtempSync(prefix) {
  const directory = normalize(prefix + randomUUID());
  mkdirSync(directory, { recursive: true });
  return directory;
}
export default {
  constants,
  mkdirSync,
  mkdir,
  existsSync,
  statSync,
  stat,
  lstat,
  access,
  readFileSync,
  readFile,
  createReadStream,
  writeFileSync,
  writeFile,
  createWriteStream,
  open,
  readdirSync,
  readdir,
  renameSync,
  rename,
  unlink,
  rmSync,
  rm,
  mkdtempSync,
};
