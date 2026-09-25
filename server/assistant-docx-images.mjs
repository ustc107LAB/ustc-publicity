import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Unzip, UnzipInflate } from 'fflate';

const MAX_ZIP_ENTRIES = 2000;
const MAX_UNPACKED_BYTES = 24 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 8;
const neededPart = (name) =>
  name === 'word/document.xml' ||
  name === 'word/_rels/document.xml.rels' ||
  name.startsWith('word/media/');

function unzipParts(input) {
  return new Promise((resolve, reject) => {
    const parts = new Map();
    let entries = 0;
    let unpacked = 0;
    let pending = 0;
    let complete = false;
    let settled = false;
    const rejectOnce = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const finish = () => {
      if (!settled && complete && pending === 0) {
        settled = true;
        resolve(parts);
      }
    };
    const unzipper = new Unzip((file) => {
      if (settled) return;
      if (++entries > MAX_ZIP_ENTRIES) return rejectOnce(Error('DOCX 文件包含过多条目'));
      if (!neededPart(file.name)) return;
      const chunks = [];
      pending++;
      file.ondata = (error, chunk, final) => {
        if (settled) return;
        if (error) return rejectOnce(error);
        if (chunk?.length) {
          unpacked += chunk.length;
          if (unpacked > MAX_UNPACKED_BYTES)
            return rejectOnce(Error('DOCX 图片解压后超过大小限制'));
          chunks.push(Buffer.from(chunk));
        }
        if (final) {
          parts.set(file.name, Buffer.concat(chunks));
          pending--;
          finish();
        }
      };
      try {
        file.start();
      } catch (error) {
        rejectOnce(error);
      }
    });
    unzipper.register(UnzipInflate);
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    try {
      for (let offset = 0; offset < bytes.length && !settled; offset += 65536) {
        const end = Math.min(offset + 65536, bytes.length);
        unzipper.push(bytes.subarray(offset, end), end === bytes.length);
      }
      complete = true;
      finish();
    } catch (error) {
      rejectOnce(error);
    }
  });
}

function attributes(tag) {
  const result = new Map();
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/g))
    result.set(match[1], match[3].replace(/&amp;/g, '&'));
  return result;
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  return null;
}

export async function extractDocxImages(path) {
  const parts = await unzipParts(await readFile(path));
  const document = parts.get('word/document.xml')?.toString('utf8') || '';
  const relationships = parts.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
  if (!document || !relationships) return { images: [], omitted: 0 };
  const targets = new Map();
  for (const [tag] of relationships.matchAll(/<Relationship\b[^>]*>/g)) {
    const fields = attributes(tag);
    if (!fields.get('Type')?.endsWith('/image') || fields.get('TargetMode') === 'External')
      continue;
    const target = fields.get('Target') || '';
    const name = posix.normalize(posix.join('word', target));
    if (name.startsWith('word/media/') && !name.includes('..')) targets.set(fields.get('Id'), name);
  }
  const images = [];
  const seen = new Set();
  let totalBytes = 0;
  let omitted = 0;
  for (const [tag] of document.matchAll(/<(?:a:blip|v:imagedata)\b[^>]*>/g)) {
    const fields = attributes(tag);
    const name = targets.get(fields.get('r:embed') || fields.get('r:id'));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const bytes = parts.get(name);
    if (!bytes) continue;
    const mime = imageType(bytes);
    if (
      !mime ||
      bytes.length > MAX_IMAGE_BYTES ||
      images.length >= MAX_IMAGES ||
      totalBytes + bytes.length > MAX_IMAGE_TOTAL_BYTES
    ) {
      omitted++;
      continue;
    }
    totalBytes += bytes.length;
    images.push({ bytes, mime });
  }
  return { images, omitted };
}

export function extractDocxImagesInWorker(path) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./assistant-docx-image-worker.mjs', import.meta.url), {
      workerData: { path },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      worker.terminate().catch(() => {});
      callback(value);
    };
    const timeout = setTimeout(() => finish(reject, Error('DOCX 图片解析超时')), 35000);
    worker.once('message', (message) => {
      if (!message?.ok) return finish(reject, Error(message?.error || 'DOCX 图片无法提取'));
      finish(resolve, {
        images: (message.images || []).map((image) => ({
          ...image,
          bytes: Buffer.from(image.bytes),
        })),
        omitted: message.omitted || 0,
      });
    });
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      if (!settled) finish(reject, Error(`DOCX 图片解析中断 (${code})`));
    });
  });
}
