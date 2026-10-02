import { fail } from '../validation.mjs';
import { now } from '../store.mjs';
import { body } from '../http-body.mjs';

export function createNotificationRoutes({ get, all, run }) {
  return async function notifications({ req, path, method, user, requestUrl }) {
    if (path === '/api/notifications/preferences' && method === 'GET') {
      return (
        get(
          'SELECT deadline_mode AS deadlineMode,daily_digest AS dailyDigest,quiet_start AS quietStart,quiet_end AS quietEnd FROM notification_preferences WHERE user_id=?',
          user.id,
        ) || { deadlineMode: 'all', dailyDigest: 0, quietStart: '', quietEnd: '' }
      );
    }
    if (path === '/api/notifications/preferences' && method === 'PUT') {
      const input = await body(req, 1024);
      const quietStart = input.quietStart ?? '';
      const quietEnd = input.quietEnd ?? '';
      if (
        !['all', 'day', 'off'].includes(input.deadlineMode) ||
        typeof input.dailyDigest !== 'boolean' ||
        typeof quietStart !== 'string' ||
        typeof quietEnd !== 'string' ||
        Boolean(quietStart) !== Boolean(quietEnd) ||
        (quietStart &&
          (!/^([01]\d|2[0-3]):[0-5]\d$/.test(quietStart) ||
            !/^([01]\d|2[0-3]):[0-5]\d$/.test(quietEnd) ||
            quietStart === quietEnd))
      )
        fail(400, '提醒设置无效');
      run(
        `INSERT INTO notification_preferences (user_id,deadline_mode,daily_digest,quiet_start,quiet_end,updated_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
        deadline_mode=excluded.deadline_mode,daily_digest=excluded.daily_digest,
        quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,updated_at=excluded.updated_at`,
        user.id,
        input.deadlineMode,
        Number(input.dailyDigest),
        quietStart,
        quietEnd,
        now(),
      );
      return {
        deadlineMode: input.deadlineMode,
        dailyDigest: Number(input.dailyDigest),
        quietStart,
        quietEnd,
      };
    }
    if (path === '/api/notifications/summary' && method === 'GET')
      return {
        unread: get(
          'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL',
          user.id,
        ).n,
      };
    if (path === '/api/notifications' && method === 'GET') {
      const params = requestUrl?.searchParams || new URLSearchParams();
      const limit = Number(params.get('limit') || 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, '通知页大小须为 1–100');
      const clauses = ['user_id=?', 'deleted_at IS NULL'];
      const values = [user.id];
      if (params.get('unread') === '1') clauses.push('read_at IS NULL');
      const type = params.get('type') || '';
      const groups = {
        review: "type LIKE 'review-%'",
        deadline: "type LIKE '%deadline%'",
        assignment: "type='assignment'",
        change: "type IN ('task-updated','task-withdrawn','claim-cancelled')",
        collaboration: "type IN ('task-blocked','handoff-ready','task-comment','task-handover')",
        digest: "type='daily-digest'",
        handover: "type LIKE 'handover-%'",
      };
      if (type) {
        if (!groups[type]) fail(400, '通知类型无效');
        clauses.push(groups[type]);
      }
      const cursor = params.get('cursor');
      if (cursor) {
        const [date, cursorId, extra] = cursor.split('|');
        if (
          extra ||
          !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(date || '') ||
          !/^[a-f0-9-]{36}$/.test(cursorId || '')
        )
          fail(400, '通知游标无效');
        clauses.push('(created_at<? OR (created_at=? AND id<?))');
        values.push(date, date, cursorId);
      }
      const rows = all(
        `SELECT id,task_id AS taskId,claim_id AS claimId,submission_id AS submissionId,type,title,content,read_at AS readAt,created_at AS createdAt FROM notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ?`,
        ...values,
        limit + 1,
      );
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor: rows.length > limit && last ? `${last.createdAt}|${last.id}` : null,
        unread: get(
          'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL',
          user.id,
        ).n,
        readCount: get(
          'SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NOT NULL AND deleted_at IS NULL',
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
