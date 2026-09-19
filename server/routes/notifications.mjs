import { fail } from '../validation.mjs';
import { now } from '../store.mjs';

export function createNotificationRoutes({ get, all, run }) {
  return async function notifications({ path, method, user }) {
    if (path === '/api/notifications/summary' && method === 'GET')
      return {
        unread: get(
          'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL',
          user.id,
        ).n,
      };
    if (path === '/api/notifications' && method === 'GET') {
      const items = all(
        'SELECT id,task_id AS taskId,type,title,content,read_at AS readAt,created_at AS createdAt FROM notifications WHERE user_id=? AND deleted_at IS NULL ORDER BY read_at IS NULL DESC,created_at DESC LIMIT 100',
        user.id,
      );
      return {
        items,
        unread: get(
          'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL',
          user.id,
        ).n,
      };
    }
    if (path === '/api/notifications/read-all' && method === 'POST') {
      run('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL', now(), user.id);
      return { ok: true };
    }
    if (path === '/api/notifications/delete-read' && method === 'POST') {
      const result = run(
        'UPDATE notifications SET deleted_at=? WHERE user_id=? AND read_at IS NOT NULL AND deleted_at IS NULL',
        now(),
        user.id,
      );
      return { ok: true, deleted: Number(result.changes) };
    }
    const itemMatch = path.match(/^\/api\/notifications\/([a-f0-9-]{36})\/read$/);
    if (itemMatch && method === 'POST') {
      const item = get(
        'SELECT id FROM notifications WHERE id=? AND user_id=? AND deleted_at IS NULL',
        itemMatch[1],
        user.id,
      );
      if (!item) fail(404, '通知不存在');
      run('UPDATE notifications SET read_at=? WHERE id=? AND read_at IS NULL', now(), item.id);
      return { ok: true };
    }
    const deleteMatch = path.match(/^\/api\/notifications\/([a-f0-9-]{36})\/delete$/);
    if (deleteMatch && method === 'POST') {
      const item = get(
        'SELECT id,read_at FROM notifications WHERE id=? AND user_id=? AND deleted_at IS NULL',
        deleteMatch[1],
        user.id,
      );
      if (!item) fail(404, '通知不存在');
      if (!item.read_at) fail(409, '未读通知不能删除，请先标为已读');
      // 保留行以记住 dedupe_key，避免已删除的截止提醒在下次加载任务列表时重新出现。
      run(
        'UPDATE notifications SET deleted_at=? WHERE id=? AND user_id=?',
        now(),
        item.id,
        user.id,
      );
      return { ok: true };
    }
  };
}
