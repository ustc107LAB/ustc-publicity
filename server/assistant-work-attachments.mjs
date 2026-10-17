import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './validation.mjs';

const UUID = /^[a-f0-9-]{36}$/i;

export function createWorkAttachments({ get, all, uploadDir }) {
  function savedAttachmentOptions(userId, conversationId) {
    return all(
      `SELECT a.id,a.original_name AS name,a.mime FROM assistant_message_attachments ma
       JOIN assistant_messages m ON m.id=ma.message_id
       JOIN attachments a ON a.id=ma.attachment_id
       WHERE m.user_id=? AND m.conversation_id=?
       ORDER BY m.rowid DESC,ma.position LIMIT 30`,
      userId,
      conversationId,
    ).map((file) => ({ ref: `saved:${file.id}`, name: file.name, mime: file.mime, id: file.id }));
  }

  async function attachmentInputs(userId, conversationId, attachmentIds) {
    if (!attachmentIds?.length) return [];
    if (attachmentIds.length > 5 || new Set(attachmentIds).size !== attachmentIds.length)
      fail(400, '附件选择无效');
    const files = [];
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !UUID.test(attachmentId)) fail(400, '附件编号无效');
      const file = get(
        `SELECT a.* FROM assistant_message_attachments ma
         JOIN assistant_messages m ON m.id=ma.message_id
         JOIN attachments a ON a.id=ma.attachment_id
         WHERE a.id=? AND m.user_id=? AND m.conversation_id=?`,
        attachmentId,
        userId,
        conversationId,
      );
      if (!file) fail(409, '附件已不存在，请重新生成操作方案');
      let bytes;
      try {
        bytes = await readFile(join(uploadDir, file.stored_name));
      } catch {
        fail(409, '附件文件已不存在，请重新上传');
      }
      if (
        bytes.length !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      )
        fail(409, '附件文件已变化，请重新上传');
      files.push({ name: file.original_name, type: file.mime, bytes });
    }
    return files;
  }

  async function documentImageInputs(document, uploaded, documentImages, userId, conversationId) {
    return Promise.all(
      document.images.map(async (image) => {
        if (image.documentImageIndex !== undefined) {
          const source = documentImages[image.documentImageIndex];
          if (!source) fail(400, '本轮文档配图已不可用，请重新上传文档');
          return {
            name: image.name,
            caption: image.caption,
            afterSection: image.afterSection,
            bytes: source.bytes,
          };
        }
        const saved = image.id ? await attachmentInputs(userId, conversationId, [image.id]) : null;
        const bytes = saved
          ? saved[0].bytes
          : await readFile(uploaded[Number(image.ref.slice(7))].tempPath);
        return {
          name: image.name,
          caption: image.caption,
          afterSection: image.afterSection,
          bytes,
        };
      }),
    );
  }

  return { savedAttachmentOptions, attachmentInputs, documentImageInputs };
}
