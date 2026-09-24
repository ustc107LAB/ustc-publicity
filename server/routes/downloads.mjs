import { stat } from 'node:fs/promises';
import { join } from 'node:path';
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
export function createDownloadRoutes({ get, uploadDir }) {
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
      try {
        await stat(file);
      } catch {
        fail(410, '附件文件已丢失');
      }
      const safeName = attachment.original_name.replace(/[\r\n"\\]/g, '_');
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
