import { now } from '../store.mjs';
import { notify } from '../notifications.mjs';

export function createTaskQueryRoutes({ all, run, domain }) {
  function enqueueDeadlineReminder(user) {
    const tasks = all(
      "SELECT DISTINCT t.id,t.title,t.deadline FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id WHERE c.user_id=? AND c.status IN ('active','revision','submitted') AND t.status='active' AND t.deadline>?",
      user.id,
      now(),
    );
    if (!tasks.length) return;
    // Reminders already written for this member; checking once keeps a page load from
    // attempting one insert per claimed task.
    const existing = new Set(
      all(
        "SELECT dedupe_key FROM notifications WHERE user_id=? AND dedupe_key LIKE 'deadline:%'",
        user.id,
      ).map((row) => row.dedupe_key),
    );
    for (const task of tasks) {
      const remainingHours = (Date.parse(task.deadline) - Date.now()) / 3600000;
      const threshold = remainingHours <= 24 ? 24 : remainingHours <= 48 ? 48 : 0;
      if (!threshold) continue;
      const dedupeKey = 'deadline:' + task.id + ':' + user.id + ':' + threshold;
      if (existing.has(dedupeKey)) continue;
      existing.add(dedupeKey);
      notify(run, {
        userId: user.id,
        taskId: task.id,
        type: 'deadline',
        title: '任务即将截止',
        content:
          '《' +
          task.title +
          '》将在约 ' +
          Math.max(1, Math.ceil(remainingHours)) +
          ' 小时后截止，请及时提交成果。',
        dedupeKey,
      });
    }
  }
  return async function taskQueries({ path, method, user }) {
    if (path === '/api/tasks' && method === 'GET') {
      enqueueDeadlineReminder(user);
      return domain.taskSummaries(user);
    }
    const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && method === 'GET') return domain.taskDetail(taskMatch[1], user);
  };
}
