import { now } from './store.mjs';
import { notify } from './notifications.mjs';

export function createDeadlineReminderService({ all, run, intervalMs = 15 * 60 * 1000 }) {
  function enqueue(userId = null) {
    const tasks = all(
      `SELECT DISTINCT c.user_id,t.id,t.title,t.deadline
       FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
       JOIN users u ON u.id=c.user_id
       WHERE (? IS NULL OR c.user_id=?) AND c.status IN ('active','revision')
        AND t.status='active' AND t.deadline>? AND u.status='approved'`,
      userId,
      userId,
      now(),
    );
    const stages = all(
      `SELECT c.user_id,t.id,t.title,s.id AS slot_id,s.name AS slot_name,s.stage_deadline AS deadline
       FROM claims c JOIN slots s ON s.id=c.slot_id JOIN tasks t ON t.id=s.task_id
       JOIN users u ON u.id=c.user_id
       WHERE (? IS NULL OR c.user_id=?) AND c.status IN ('active','revision')
        AND t.status='active' AND s.deleted_at IS NULL AND s.stage_deadline>?
        AND u.status='approved'`,
      userId,
      userId,
      now(),
    );
    if (!tasks.length && !stages.length) return 0;
    const users = [...new Set([...tasks, ...stages].map((task) => task.user_id))];
    const existing = new Set();
    for (const selectedUser of users)
      for (const row of all(
        "SELECT dedupe_key FROM notifications WHERE user_id=? AND (dedupe_key LIKE 'deadline:%' OR dedupe_key LIKE 'stage:%')",
        selectedUser,
      ))
        existing.add(row.dedupe_key);
    let created = 0;
    for (const task of tasks) {
      const remainingHours = (Date.parse(task.deadline) - Date.now()) / 3600000;
      const threshold = remainingHours <= 24 ? 24 : remainingHours <= 48 ? 48 : 0;
      if (!threshold) continue;
      const dedupeKey = 'deadline:' + task.id + ':' + task.user_id + ':' + threshold;
      if (existing.has(dedupeKey)) continue;
      existing.add(dedupeKey);
      notify(run, {
        userId: task.user_id,
        taskId: task.id,
        type: 'deadline',
        title: '任务即将截止',
        content: `《${task.title}》将在约 ${Math.max(1, Math.ceil(remainingHours))} 小时后截止，请及时提交成果。`,
        dedupeKey,
      });
      created += 1;
    }
    for (const stage of stages) {
      const remainingHours = (Date.parse(stage.deadline) - Date.now()) / 3600000;
      const threshold = remainingHours <= 24 ? 24 : remainingHours <= 48 ? 48 : 0;
      if (!threshold) continue;
      const dedupeKey = `stage:${stage.slot_id}:${stage.user_id}:${threshold}`;
      if (existing.has(dedupeKey)) continue;
      existing.add(dedupeKey);
      notify(run, {
        userId: stage.user_id,
        taskId: stage.id,
        type: 'deadline',
        title: '岗位阶段目标即将到期',
        content: `《${stage.title}》的「${stage.slot_name}」阶段目标将在约 ${Math.max(1, Math.ceil(remainingHours))} 小时后到期。`,
        dedupeKey,
      });
      created += 1;
    }
    return created;
  }

  enqueue();
  const timer = setInterval(
    () => {
      try {
        enqueue();
      } catch (error) {
        console.error(
          JSON.stringify({
            type: 'deadline_reminders',
            status: 'failed',
            error: error?.message || String(error),
          }),
        );
      }
    },
    Math.max(60000, Number(intervalMs) || 15 * 60 * 1000),
  );
  timer.unref?.();
  return { enqueue, close: () => clearInterval(timer) };
}
