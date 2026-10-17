import { fail } from '../validation.mjs';
import { taskPage } from '../tasks/list-page.mjs';
import { taskDashboard } from '../tasks/dashboard.mjs';
import { xlsxWorkbook } from '../xlsx.mjs';

export function createTaskQueryRoutes({ domain, all, deadlineReminders }) {
  return async function taskQueries({ path, method, user, requestUrl }) {
    if (path === '/api/reviews' && method === 'GET') return domain.reviewQueue(user);
    if (path === '/api/tasks/dashboard' && method === 'GET') return taskDashboard(all, user);
    if (path === '/api/tasks/page' && method === 'GET') {
      const page = taskPage(all, user, requestUrl.searchParams);
      return {
        items: domain.taskSummaries(user, page.ids, {
          includeHistory: requestUrl.searchParams.get('filter') === '历史参与',
        }),
        total: page.total,
        nextCursor: page.nextCursor,
      };
    }
    if (path === '/api/tasks' && method === 'GET') {
      // Compensate a stale scan only; the background timer owns the normal case.
      deadlineReminders.enqueueIfStale(user.id);
      return domain.taskSummaries(user);
    }
    if ((path === '/api/tasks/month' || path === '/api/tasks/month/export') && method === 'GET') {
      const start = requestUrl.searchParams.get('start') || '';
      const first = new Date(start + 'T00:00:00Z');
      if (
        !/^20\d{2}-(0[1-9]|1[0-2])-01$/.test(start) ||
        !Number.isFinite(first.getTime()) ||
        first.toISOString().slice(0, 10) !== start
      )
        fail(400, '请提供有效的月份首日');
      const next = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
      const from = new Date(first.getTime() - 8 * 3600000).toISOString();
      const until = new Date(next.getTime() - 8 * 3600000).toISOString();
      const deadlines = all(
        `SELECT t.id AS taskId,t.title,t.deadline AS dueAt,
          EXISTS(SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id
            WHERE s.task_id=t.id AND c.user_id=? AND c.status!='withdrawn') AS mine,
          (t.created_by=?) AS owned
         FROM tasks t WHERE t.status='active' AND t.deadline>=? AND t.deadline<?
           AND (t.created_by=? OR EXISTS(SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id
             WHERE s.task_id=t.id AND c.user_id=? AND c.status!='withdrawn'))
         ORDER BY t.deadline,t.id LIMIT 501`,
        user.id,
        user.id,
        from,
        until,
        user.id,
        user.id,
      );
      const stages = all(
        `SELECT t.id AS taskId,t.title,s.id AS slotId,s.name AS slotName,s.stage_deadline AS dueAt,
          EXISTS(SELECT 1 FROM claims c WHERE c.slot_id=s.id AND c.user_id=? AND c.status!='withdrawn') AS mine,
          (t.created_by=?) AS owned
         FROM slots s JOIN tasks t ON t.id=s.task_id
         WHERE t.status='active' AND s.deleted_at IS NULL AND s.stage_deadline>=? AND s.stage_deadline<?
           AND (t.created_by=? OR EXISTS(SELECT 1 FROM claims c
             WHERE c.slot_id=s.id AND c.user_id=? AND c.status!='withdrawn'))
         ORDER BY s.stage_deadline,s.id LIMIT 501`,
        user.id,
        user.id,
        from,
        until,
        user.id,
        user.id,
      );
      const result = {
        start,
        events: [
          ...deadlines.slice(0, 500).map((event) => ({ ...event, kind: 'task' })),
          ...stages.slice(0, 500).map((event) => ({ ...event, kind: 'stage' })),
        ].sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.taskId.localeCompare(b.taskId)),
        truncated: deadlines.length > 500 || stages.length > 500,
      };
      if (path.endsWith('/export')) {
        const rows = [
          ['日期（北京时间）', '时间（北京时间）', '事项', '任务', '岗位', '我的关系'],
          ...result.events.map((event) => {
            const china = new Date(Date.parse(event.dueAt) + 8 * 3600000).toISOString();
            const [year, month, day] = china.slice(0, 10).split('-');
            return [
              `${year}年${month}月${day}日`,
              china.slice(11, 16),
              event.kind === 'stage' ? '岗位节点' : '任务截止',
              event.title,
              event.slotName || '',
              [event.mine ? '我的岗位' : '', event.owned ? '我负责' : '']
                .filter(Boolean)
                .join('、'),
            ];
          }),
        ];
        return {
          __binary: xlsxWorkbook([rows], ['月度安排']),
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          filename: `宣传部-我的工作-${start.slice(0, 7)}.xlsx`,
        };
      }
      return result;
    }
    if (path === '/api/tasks/week' && method === 'GET') {
      const start = requestUrl.searchParams.get('start') || '';
      const monday = new Date(start + 'T00:00:00Z');
      if (
        !/^20\d{2}-\d{2}-\d{2}$/.test(start) ||
        !Number.isFinite(monday.getTime()) ||
        monday.toISOString().slice(0, 10) !== start ||
        monday.getUTCDay() !== 1
      )
        fail(400, '请提供有效的周一日期');
      const from = new Date(monday.getTime() - 8 * 3600000).toISOString();
      const until = new Date(monday.getTime() + 7 * 86400000 - 8 * 3600000).toISOString();
      const deadlines = all(
        `SELECT t.id AS taskId,t.title,t.deadline AS dueAt,
          EXISTS(SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id WHERE s.task_id=t.id AND c.user_id=? AND c.status!='withdrawn') AS mine,
          (t.created_by=?) AS owned
         FROM tasks t WHERE t.status='active' AND t.deadline>=? AND t.deadline<?
           AND (t.created_by=? OR EXISTS(SELECT 1 FROM claims c JOIN slots s ON s.id=c.slot_id
             WHERE s.task_id=t.id AND c.user_id=? AND c.status!='withdrawn'))
         ORDER BY t.deadline,t.id LIMIT 501`,
        user.id,
        user.id,
        from,
        until,
        user.id,
        user.id,
      );
      const stages = all(
        `SELECT t.id AS taskId,t.title,s.id AS slotId,s.name AS slotName,s.stage_deadline AS dueAt,
          EXISTS(SELECT 1 FROM claims c WHERE c.slot_id=s.id AND c.user_id=? AND c.status!='withdrawn') AS mine,
          (t.created_by=?) AS owned
         FROM slots s JOIN tasks t ON t.id=s.task_id
         WHERE t.status='active' AND s.deleted_at IS NULL AND s.stage_deadline>=? AND s.stage_deadline<?
           AND (t.created_by=? OR EXISTS(SELECT 1 FROM claims c
             WHERE c.slot_id=s.id AND c.user_id=? AND c.status!='withdrawn'))
         ORDER BY s.stage_deadline,s.id LIMIT 501`,
        user.id,
        user.id,
        from,
        until,
        user.id,
        user.id,
      );
      return {
        start,
        events: [
          ...deadlines.slice(0, 500).map((event) => ({ ...event, kind: 'task' })),
          ...stages.slice(0, 500).map((event) => ({ ...event, kind: 'stage' })),
        ].sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.taskId.localeCompare(b.taskId)),
        truncated: deadlines.length > 500 || stages.length > 500,
      };
    }
    const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && method === 'GET') return domain.taskDetail(taskMatch[1], user);
  };
}
