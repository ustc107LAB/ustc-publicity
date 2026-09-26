import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { fail } from '../validation.mjs';
import { isMinister } from '../permissions.mjs';
// Only these types may render inside the browser; DOCX would download regardless.
const previewableMimes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

async function imageDimensions(file, mime, size) {
  const handle = await open(file, 'r');
  const header = Buffer.alloc(Math.min(size, 1024 * 1024));
  try {
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  if (mime === 'image/png' && header.length >= 24 && header.toString('ascii', 12, 16) === 'IHDR')
    return [header.readUInt32BE(16), header.readUInt32BE(20)];
  if (mime === 'image/webp' && header.length >= 30 && header.toString('ascii', 8, 12) === 'WEBP') {
    const kind = header.toString('ascii', 12, 16);
    if (kind === 'VP8X') return [1 + header.readUIntLE(24, 3), 1 + header.readUIntLE(27, 3)];
    if (kind === 'VP8L' && header[20] === 0x2f)
      return [
        1 + (header[21] | ((header[22] & 0x3f) << 8)),
        1 + ((header[22] >> 6) | (header[23] << 2) | ((header[24] & 0x0f) << 10)),
      ];
    if (kind === 'VP8 ' && header[23] === 0x9d && header[24] === 0x01 && header[25] === 0x2a)
      return [header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff];
  }
  if (mime === 'image/jpeg' && header[0] === 0xff && header[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < header.length) {
      if (header[offset++] !== 0xff) continue;
      while (header[offset] === 0xff) offset++;
      const marker = header[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > header.length) break;
      const length = header.readUInt16BE(offset);
      if (length < 2 || offset + length > header.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        )
      )
        return [header.readUInt16BE(offset + 5), header.readUInt16BE(offset + 3)];
      offset += length;
    }
  }
  return null;
}

export function createDownloadRoutes({ get, uploadDir }) {
  const thumbnails = new Map();
  let cacheBytes = 0;
  async function thumbnail(file, attachment, metadata) {
    const key = `${attachment.id}:${metadata.size}:${metadata.mtimeMs}`;
    const cached = thumbnails.get(key);
    if (cached) {
      thumbnails.delete(key);
      thumbnails.set(key, cached);
      return cached;
    }
    const dimensions = await imageDimensions(file, attachment.mime, metadata.size);
    if (!dimensions || dimensions.some((value) => !value)) fail(415, '图片无法生成缩略图');
    if (dimensions[0] * dimensions[1] > 40000000) fail(413, '图片像素过大，无法生成缩略图');
    let source;
    try {
      source = await loadImage(file);
    } catch {
      fail(415, '图片无法生成缩略图');
    }
    if (source.width * source.height > 40000000) fail(413, '图片像素过大，无法生成缩略图');
    const scale = Math.min(1, 480 / Math.max(source.width, source.height));
    const canvas = createCanvas(
      Math.max(1, Math.round(source.width * scale)),
      Math.max(1, Math.round(source.height * scale)),
    );
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const result = await canvas.encode('jpeg', 78);
    if (result.length <= 512 * 1024) {
      thumbnails.set(key, result);
      cacheBytes += result.length;
      while (cacheBytes > 8 * 1024 * 1024) {
        const oldest = thumbnails.keys().next().value;
        cacheBytes -= thumbnails.get(oldest).length;
        thumbnails.delete(oldest);
      }
    }
    return result;
  }
  return async function downloads({ path, method, requestUrl, user }) {
    const avatarMatch = path.match(/^\/api\/avatars\/([A-Za-z0-9-]{1,64})$/);
    if (avatarMatch && method === 'GET') {
      const attachment = get(
        'SELECT a.* FROM users u JOIN attachments a ON a.id=u.avatar_attachment_id WHERE u.id=?',
        avatarMatch[1],
      );
      if (!attachment) fail(404, '头像不存在');
      const file = join(uploadDir, attachment.stored_name);
      try {
        await stat(file);
      } catch {
        fail(410, '头像文件已丢失');
      }
      return {
        __file: file,
        size: attachment.size,
        mime: attachment.mime,
        filename: attachment.original_name,
        inline: true,
      };
    }
    const attachmentMatch = path.match(/^\/api\/attachments\/([a-f0-9-]{36})$/);
    if (attachmentMatch && method === 'GET') {
      const attachment = get(
        `SELECT a.*,t.created_by AS task_owner,r.decision AS submission_decision,EXISTS(SELECT 1 FROM task_attachments ta WHERE ta.attachment_id=a.id) AS is_task_attachment,EXISTS(SELECT 1 FROM work_material_attachments wma WHERE wma.attachment_id=a.id) AS is_work_material,(SELECT m.user_id FROM assistant_message_attachments ma JOIN assistant_messages m ON m.id=ma.message_id WHERE ma.attachment_id=a.id LIMIT 1) AS chat_owner FROM attachments a LEFT JOIN submission_attachments sa ON sa.attachment_id=a.id LEFT JOIN submissions s ON s.id=sa.submission_id LEFT JOIN reviews r ON r.submission_id=s.id LEFT JOIN claims c ON c.id=s.claim_id LEFT JOIN slots sl ON sl.id=c.slot_id LEFT JOIN tasks t ON t.id=sl.task_id WHERE a.id=?`,
        attachmentMatch[1],
      );
      if (!attachment) fail(404, '附件不存在');
      const sharedPermitted =
        attachment.is_task_attachment === 1 ||
        attachment.is_work_material === 1 ||
        attachment.submission_decision === 'approved' ||
        isMinister(user) ||
        attachment.task_owner === user.id ||
        !!get(
          'SELECT 1 FROM submission_attachments sa JOIN submissions s ON s.id=sa.submission_id JOIN claims c ON c.id=s.claim_id WHERE sa.attachment_id=? AND c.user_id=?',
          attachment.id,
          user.id,
        );
      const permitted = attachment.chat_owner ? attachment.chat_owner === user.id : sharedPermitted;
      if (!permitted) fail(403, '无权查看此附件');
      const file = join(uploadDir, attachment.stored_name);
      let metadata;
      try {
        metadata = await stat(file);
      } catch {
        fail(410, '附件文件已丢失');
      }
      const safeName = attachment.original_name.replace(/[\r\n"\\]/g, '_');
      if (
        requestUrl?.searchParams.get('thumbnail') === '1' &&
        ['image/png', 'image/jpeg', 'image/webp'].includes(attachment.mime)
      )
        return {
          __binary: await thumbnail(file, attachment, metadata),
          mime: 'image/jpeg',
          filename: `thumbnail-${attachment.id}.jpg`,
          inline: true,
        };
      const preview =
        requestUrl?.searchParams.get('preview') === '1' && previewableMimes.has(attachment.mime);
      return {
        __file: file,
        size: attachment.size,
        mime: attachment.mime,
        filename: safeName,
        inline: preview,
      };
    }
  };
}
