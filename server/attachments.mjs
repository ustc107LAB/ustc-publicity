import { createHash } from 'node:crypto';
import { writeFile, unlink, rename } from 'node:fs/promises';
import { join, extname, isAbsolute, relative, resolve } from 'node:path';
import { id } from './store.mjs';
import { fail } from './validation.mjs';
export const MB = 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * MB;
export const MAX_ATTACHMENT_COUNT = 5;
// Five 10 MiB files need about 66.7 MiB after Base64 encoding, plus JSON metadata.
export const MAX_JSON_UPLOAD_BYTES = 70 * MB;
export const MAX_MULTIPART_UPLOAD_BYTES = MAX_ATTACHMENT_COUNT * MAX_ATTACHMENT_BYTES + MB;
export const TASK_ATTACHMENT_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
]);
const attachmentRules = {
  '.pdf': {
    mime: 'application/pdf',
    magic: (buffer) => buffer.subarray(0, 5).toString('ascii') === '%PDF-',
  },
  '.docx': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    magic: (buffer) => buffer[0] === 0x50 && buffer[1] === 0x4b,
  },
  '.pptx': {
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    magic: (buffer) => buffer[0] === 0x50 && buffer[1] === 0x4b,
  },
  '.xlsx': {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    magic: (buffer) => buffer[0] === 0x50 && buffer[1] === 0x4b,
  },
  '.png': {
    mime: 'image/png',
    magic: (buffer) => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  '.jpg': {
    mime: 'image/jpeg',
    magic: (buffer) => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
  },
  '.jpeg': {
    mime: 'image/jpeg',
    magic: (buffer) => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
  },
  '.gif': {
    mime: 'image/gif',
    magic: (buffer) => ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii')),
  },
  '.webp': {
    mime: 'image/webp',
    magic: (buffer) =>
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP',
  },
};
function attachmentMetadata({ name: rawName, type: rawType, size, firstBytes }, allow) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || name.length > 180 || /[\\/\0]/.test(name)) fail(400, '附件文件名不合法');
  const extension = extname(name).toLowerCase();
  const rule = attachmentRules[extension];
  if (!rule) fail(400, '只支持 PDF、DOCX、PPTX、XLSX、PNG、JPG/JPEG、GIF、WEBP 附件');
  if (allow && !allow.has(extension)) fail(400, '此处不支持该附件格式');
  const mime =
    typeof rawType === 'string' && rawType.trim() ? rawType.trim().toLowerCase() : rule.mime;
  if (mime !== rule.mime) fail(400, `${extension.slice(1).toUpperCase()} 附件类型不匹配`);
  if (!Number.isInteger(size) || !size || size > MAX_ATTACHMENT_BYTES)
    fail(400, `单个附件不能超过 10 MB`);
  if (!Buffer.isBuffer(firstBytes) || !rule.magic(firstBytes))
    fail(400, `附件 ${name} 的文件内容与扩展名不匹配`);
  return { originalName: name, mime, extension, size };
}
export function validateUploadedAttachments(values, allow) {
  return attachmentList(values).map((value) => attachmentMetadata(value, allow));
}
function attachmentInput(value, allow) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '附件格式不正确');
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  // Buffers can only come from trusted in-process callers, never parsed HTTP JSON.
  if (Buffer.isBuffer(value.bytes))
    return {
      ...attachmentMetadata(
        { name, type: value.type, size: value.bytes.length, firstBytes: value.bytes },
        allow,
      ),
      buffer: value.bytes,
    };
  if (typeof value.data !== 'string' || !value.data) fail(400, `附件 ${name} 内容为空`);
  const match = value.data.match(/^data:[^,]*;base64,([A-Za-z0-9+/=\s]+)$/);
  const encoded = match ? match[1].replace(/\s/g, '') : value.data.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1)
    fail(400, `附件 ${name} 编码不正确`);
  const buffer = Buffer.from(encoded, 'base64');
  return {
    ...attachmentMetadata(
      { name, type: value.type, size: buffer.length, firstBytes: buffer },
      allow,
    ),
    buffer,
  };
}
function storedAttachment(input, user) {
  const attachmentId = id();
  return {
    id: attachmentId,
    storedName: attachmentId + input.extension,
    originalName: input.originalName,
    mime: input.mime,
    size: input.size,
    sha256: input.sha256,
    createdBy: user.id,
  };
}
function attachmentList(values) {
  if (values === undefined || values === null || values === '') return [];
  const list = Array.isArray(values) ? values : [values];
  if (list.length > MAX_ATTACHMENT_COUNT) fail(400, '一次最多提交 5 个附件');
  return list;
}
function isPendingUpload(tempPath, uploadDir) {
  if (typeof tempPath !== 'string') return false;
  const pendingRoot = resolve(uploadDir, '.pending');
  const candidate = relative(pendingRoot, resolve(tempPath));
  return Boolean(candidate) && !candidate.startsWith('..') && !isAbsolute(candidate);
}
async function removeQuietly(paths) {
  for (const path of paths) {
    try {
      await unlink(path);
    } catch {}
  }
}
async function writeAttachments(values, user, uploadDir, allow) {
  const list = attachmentList(values);
  const stored = [];
  try {
    for (const value of list) {
      const input = attachmentInput(value, allow);
      input.sha256 = createHash('sha256').update(input.buffer).digest('hex');
      const attachment = storedAttachment(input, user);
      await writeFile(join(uploadDir, attachment.storedName), input.buffer, {
        flag: 'wx',
        mode: 0o600,
      });
      stored.push(attachment);
    }
    return stored;
  } catch (error) {
    await removeQuietly(stored.map((item) => join(uploadDir, item.storedName)));
    if (error.status) throw error;
    fail(500, '附件保存失败，请重试');
  }
}

async function promoteUploads(values, user, uploadDir, allow) {
  const list = attachmentList(values);
  const stored = [];
  try {
    for (const value of list) {
      if (
        !value ||
        typeof value !== 'object' ||
        !isPendingUpload(value.tempPath, uploadDir) ||
        !/^[a-f0-9]{64}$/.test(value.sha256 || '')
      )
        fail(400, '上传附件格式不正确');
      const input = attachmentMetadata(value, allow);
      input.sha256 = value.sha256;
      const attachment = storedAttachment(input, user);
      await rename(value.tempPath, join(uploadDir, attachment.storedName));
      stored.push(attachment);
    }
    return stored;
  } catch (error) {
    await removeQuietly(stored.map((item) => join(uploadDir, item.storedName)));
    await removeQuietly(
      list
        .filter((item) => isPendingUpload(item?.tempPath, uploadDir))
        .map((item) => item.tempPath),
    );
    if (error.status) throw error;
    fail(500, '附件保存失败，请重试');
  }
}

export function createAttachmentService({ run, uploadDir }) {
  const persisted = new WeakSet();
  const removeFiles = async (attachments) => {
    await removeQuietly(
      attachments
        .map((attachment) => attachment.storedName || attachment.stored_name)
        .filter(Boolean)
        .map((storedName) => join(uploadDir, storedName)),
    );
  };
  const persist = (attachments) => {
    attachments.forEach((attachment) => {
      run(
        'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
        attachment.id,
        attachment.storedName,
        attachment.originalName,
        attachment.mime,
        attachment.size,
        attachment.sha256,
        new Date().toISOString(),
        attachment.createdBy,
      );
      persisted.add(attachment);
    });
  };
  const withStoredAttachments = async (values, user, write, allow) => {
    const attachments = await writeAttachments(values, user, uploadDir, allow);
    try {
      const result = await write(attachments);
      await removeFiles(attachments.filter((attachment) => !persisted.has(attachment)));
      return result;
    } catch (error) {
      await removeFiles(attachments);
      throw error;
    }
  };
  const removeIncomingUploads = async (values) => {
    await removeQuietly(
      attachmentList(values)
        .filter((value) => isPendingUpload(value?.tempPath, uploadDir))
        .map((value) => value.tempPath),
    );
  };
  const withUploadedAttachments = async (values, user, write, allow) => {
    const attachments = await promoteUploads(values, user, uploadDir, allow);
    try {
      const result = await write(attachments);
      await removeFiles(attachments.filter((attachment) => !persisted.has(attachment)));
      return result;
    } catch (error) {
      await removeFiles(attachments);
      throw error;
    }
  };
  return {
    // Explicit staging: the caller must persist these in its transaction or remove
    // them on failure. Normal callbacks automatically recycle unused/replayed files.
    stageStoredAttachments: (values, user, allow) =>
      writeAttachments(values, user, uploadDir, allow),
    persist,
    removeFiles,
    removeIncomingUploads,
    withStoredAttachments,
    withUploadedAttachments,
  };
}
