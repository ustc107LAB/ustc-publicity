import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, unlink, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './validation.mjs';
import { createConcurrencyLimit } from './concurrency-limit.mjs';

export async function cleanupPendingUploads(uploadDir, staleBefore = Date.now() - 24 * 3600000) {
  const directory = join(uploadDir, '.pending');
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/^upload-[a-f0-9-]{36}\.part$/i.test(entry.name)) continue;
    const file = join(directory, entry.name);
    try {
      const metadata = await lstat(file);
      if (metadata.isFile() && metadata.mtimeMs < staleBefore) {
        await unlink(file);
        removed++;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

// A maximum-size base64 JSON upload (currently 70 MiB) needs several hundred MB of
// transient heap: the chunk list, the concatenated Buffer, the UTF-8 string, the parsed
// base64 strings and the decoded attachment Buffers all coexist. This server is a single
// process, so concurrent uploads can multiply that footprint. Large declared bodies
// reserve before reading; bodies without an accurate length reserve when actual bytes
// cross the threshold. The bounded waiters then stop reading and apply backpressure.
export const LARGE_BODY_THRESHOLD_BYTES = 8 * 1024 * 1024;
const largeBodies = createConcurrencyLimit(1, { maxWaiting: 4 });
const bodyScopes = new WeakMap();

// Hold a large JSON body's slot through attachment decoding and persistence, not
// just JSON.parse. Nested callers (including Work's internal request) share a scope.
export async function withBodyBudget(req, operation) {
  if (bodyScopes.has(req)) return operation();
  const scope = { release: null };
  bodyScopes.set(req, scope);
  try {
    return await operation();
  } finally {
    scope.release?.();
    bodyScopes.delete(req);
  }
}

export async function body(req, maxBytes = 32768) {
  const scope = bodyScopes.get(req);
  let release = null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once?.('aborted', abort);
  const reserve = async () => {
    if (release || scope?.release) return;
    const done = await largeBodies.acquire({ signal: controller.signal });
    if (scope) scope.release = done;
    else release = done;
  };
  try {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) fail(413, '提交内容过大');
    if (declared > LARGE_BODY_THRESHOLD_BYTES) await reserve();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) fail(413, '提交内容过大');
      if (size > LARGE_BODY_THRESHOLD_BYTES) await reserve();
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      const data = JSON.parse(raw || '{}');
      if (!data || Array.isArray(data) || typeof data !== 'object') throw 0;
      return data;
    } catch {
      fail(400, '请求格式有误');
    }
  } finally {
    req.off?.('aborted', abort);
    release?.();
  }
}

export const isMultipart = (req) =>
  /^multipart\/form-data\s*;/i.test(String(req.headers['content-type'] || ''));

function boundaryFrom(req) {
  const contentType = String(req.headers['content-type'] || '');
  const match = contentType.match(/(?:^|;)\s*boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i);
  const boundary = match?.[1] || match?.[2] || '';
  if (!boundary || /[\r\n]/.test(boundary)) fail(400, '上传边界格式不正确');
  return boundary;
}

function headersFrom(raw) {
  if (raw.length > 16384) fail(400, '上传请求头过大');
  const headers = Object.create(null);
  for (const line of raw.toString('utf8').split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator <= 0) fail(400, '上传分段头格式不正确');
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (!key || Object.hasOwn(headers, key)) fail(400, '上传分段头格式不正确');
    headers[key] = value;
  }
  return headers;
}

function parameters(value) {
  const result = Object.create(null);
  for (const match of value.matchAll(/;\s*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=(?:"([^"]*)"|([^;\s]*))/g))
    result[match[1].toLowerCase()] = match[2] ?? match[3];
  return result;
}

async function writeAll(handle, content) {
  for (let offset = 0; offset < content.length; ) {
    const { bytesWritten } = await handle.write(content, offset);
    if (!bytesWritten) throw Error('附件写入失败');
    offset += bytesWritten;
  }
}

// Parses supported browser upload forms without buffering file contents in memory.
// Files first enter a private staging folder; attachment persistence promotes or removes them.
export async function multipart(
  req,
  {
    uploadDir,
    maxBytes,
    maxFiles = 5,
    maxFileBytes = 10 * 1024 * 1024,
    maxFields = 20,
    fileField = 'attachments',
    maxFieldBytes = 32768,
  },
) {
  const boundary = boundaryFrom(req);
  const opening = Buffer.from(`--${boundary}\r\n`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const headerEnd = Buffer.from('\r\n\r\n');
  const stagingDir = join(uploadDir, '.pending');
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const fields = Object.create(null);
  const files = [];
  let buffer = Buffer.alloc(0);
  let state = 'opening';
  let current = null;
  let totalBytes = 0;
  let fieldCount = 0;

  const cleanup = async () => {
    if (current?.handle) await current.handle.close().catch(() => {});
    await Promise.all(files.map((file) => unlink(file.tempPath).catch(() => {})));
  };
  const writePart = async (content) => {
    if (!content.length) return;
    if (current.file) {
      current.file.size += content.length;
      if (current.file.size > current.maxFileBytes) fail(413, '单个附件不能超过 10 MB');
      if (current.file.firstBytes.length < 12)
        current.file.firstBytes = Buffer.concat([
          current.file.firstBytes,
          content.subarray(0, 12 - current.file.firstBytes.length),
        ]);
      current.file.hash.update(content);
      await writeAll(current.handle, content);
      return;
    }
    current.chunks.push(content);
    current.size += content.length;
    if (current.size > maxFieldBytes) fail(413, '上传表单字段过大');
  };
  const closePart = async () => {
    if (current.file) {
      await current.handle.close();
      current.file.sha256 = current.file.hash.digest('hex');
    } else {
      const value = Buffer.concat(current.chunks, current.size).toString('utf8');
      fields[current.name] = Object.hasOwn(fields, current.name)
        ? Array.isArray(fields[current.name])
          ? [...fields[current.name], value]
          : [fields[current.name], value]
        : value;
    }
    current = null;
  };
  const beginPart = async (rawHeaders) => {
    const headers = headersFrom(rawHeaders);
    const disposition = headers['content-disposition'];
    if (!disposition?.toLowerCase().startsWith('form-data')) fail(400, '上传分段格式不正确');
    const values = parameters(disposition);
    const name = values.name;
    if (!name || !/^[A-Za-z][A-Za-z0-9]*$/.test(name)) fail(400, '上传字段名不合法');
    if (!Object.hasOwn(values, 'filename')) {
      if (++fieldCount > maxFields) fail(400, '上传表单字段过多');
      return { name, chunks: [], size: 0 };
    }
    if (name !== fileField) fail(400, '不支持的附件字段');
    if (files.length >= maxFiles) fail(400, '一次最多提交 5 个附件');
    const tempPath = join(stagingDir, `upload-${randomUUID()}.part`);
    const file = {
      name: values.filename,
      type: (() => {
        const value = String(headers['content-type'] || '')
          .trim()
          .toLowerCase();
        return value === 'application/octet-stream' ? '' : value;
      })(),
      tempPath,
      size: 0,
      firstBytes: Buffer.alloc(0),
      hash: createHash('sha256'),
    };
    files.push(file);
    return { file, handle: await open(tempPath, 'wx', 0o600), maxFileBytes };
  };
  const consume = async () => {
    while (true) {
      if (state === 'opening') {
        if (buffer.length < opening.length) return;
        if (!buffer.subarray(0, opening.length).equals(opening)) fail(400, '上传请求格式不正确');
        buffer = buffer.subarray(opening.length);
        state = 'headers';
        continue;
      }
      if (state === 'headers') {
        const end = buffer.indexOf(headerEnd);
        if (end < 0) {
          if (buffer.length > 16384) fail(400, '上传分段头过大');
          return;
        }
        current = await beginPart(buffer.subarray(0, end));
        buffer = buffer.subarray(end + headerEnd.length);
        state = 'data';
        continue;
      }
      if (state === 'data') {
        const next = buffer.indexOf(delimiter);
        if (next < 0) {
          const writable = buffer.length - (delimiter.length - 1);
          if (writable <= 0) return;
          await writePart(buffer.subarray(0, writable));
          buffer = buffer.subarray(writable);
          continue;
        }
        await writePart(buffer.subarray(0, next));
        buffer = buffer.subarray(next + delimiter.length);
        await closePart();
        state = 'boundary-end';
        continue;
      }
      if (state === 'boundary-end') {
        if (buffer.length < 2) return;
        if (buffer.subarray(0, 2).equals(Buffer.from('--'))) {
          buffer = buffer.subarray(2);
          state = 'finished';
          return;
        }
        if (buffer.subarray(0, 2).equals(Buffer.from('\r\n'))) {
          buffer = buffer.subarray(2);
          state = 'headers';
          continue;
        }
        fail(400, '上传边界格式不正确');
      }
      return;
    }
  };

  try {
    for await (const chunk of req) {
      const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += content.length;
      if (totalBytes > maxBytes) fail(413, '提交内容过大');
      buffer = buffer.length ? Buffer.concat([buffer, content]) : content;
      await consume();
    }
    await consume();
    if (state !== 'finished') fail(400, '上传请求不完整');
    return { fields, files };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
