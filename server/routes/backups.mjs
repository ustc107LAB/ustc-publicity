import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zip } from '../archive.mjs';
import { fail } from '../validation.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const attachmentListSql =
  'SELECT id,stored_name,original_name,mime,size,sha256 FROM attachments ORDER BY created_at,id';

export function createBackupRoutes({ db, get, all, requireMinister, uploadDir }) {
  return async function backups({ path, method, user }) {
    if (path !== '/api/admin/backups/latest' || method !== 'GET') return;
    requireMinister(user);
    // 先异步读取附件内容：读取期间其他请求可能删除附件。删除操作总是先删数据库行
    // 再删文件，所以读不到文件且数据库行已不存在时，最后的快照也不会引用它，可以安全跳过。
    const contents = new Map();
    for (const attachment of all(attachmentListSql)) {
      let content;
      try {
        content = await readFile(join(uploadDir, attachment.stored_name));
      } catch {
        if (!get('SELECT 1 FROM attachments WHERE id=?', attachment.id)) continue;
        fail(410, '无法创建完整备份：附件 ' + attachment.original_name + ' 已丢失');
      }
      if (content.length !== attachment.size || digest(content) !== attachment.sha256)
        fail(409, '无法创建完整备份：附件 ' + attachment.original_name + ' 校验失败');
      contents.set(attachment.id, content);
    }
    // 以下不再 await：重新核对附件清单后立即序列化数据库，两者与其他请求互斥，
    // 保证快照引用的每个附件都已读到内容。
    const attachments = all(attachmentListSql);
    for (const attachment of attachments)
      if (!contents.has(attachment.id)) fail(409, '备份期间附件发生变化，请重试');
    const database = Buffer.from(db.serialize());
    const entries = [['database.sqlite', database]];
    const manifest = {
      format: 'ustc-publicity-backup-v1',
      createdAt: new Date().toISOString(),
      database: { file: 'database.sqlite', sha256: digest(database), bytes: database.length },
      attachments: [],
    };
    for (const attachment of attachments) {
      const content = contents.get(attachment.id);
      const file = 'uploads/' + attachment.stored_name;
      entries.push([file, content]);
      manifest.attachments.push({
        file,
        originalName: attachment.original_name,
        mime: attachment.mime,
        bytes: content.length,
        sha256: attachment.sha256,
      });
    }
    entries.unshift(['manifest.json', JSON.stringify(manifest, null, 2)]);
    return {
      __binary: zip(entries),
      mime: 'application/zip',
      filename: 'ustc-publicity-backup-' + stamp() + '.zip',
    };
  };
}
