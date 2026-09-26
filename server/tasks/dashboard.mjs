import { canManageTask, isTaskManager } from '../permissions.mjs';

export function taskDashboard(all, user) {
  // Aggregate in SQLite instead of building every task, slot and claim summary
  // just to render four counters and a short priority list.
  const tasks = all(`
    WITH slot_counts AS (
      SELECT s.task_id,s.id,s.capacity,
        SUM(CASE WHEN c.status!='withdrawn' THEN 1 ELSE 0 END) AS filled,
        SUM(CASE WHEN c.status='approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN c.status='submitted' THEN 1 ELSE 0 END) AS submitted
      FROM slots s LEFT JOIN claims c ON c.slot_id=s.id
      WHERE s.deleted_at IS NULL GROUP BY s.id
    ), task_counts AS (
      SELECT task_id,COUNT(*) AS slotCount,SUM(capacity) AS capacity,
        SUM(filled) AS filled,SUM(submitted) AS submitted,
        SUM(CASE WHEN approved<capacity THEN 1 ELSE 0 END) AS incompleteSlots
      FROM slot_counts GROUP BY task_id
    )
    SELECT t.id,t.title,t.deadline,t.status,t.created_by,
      COALESCE(tc.slotCount,0) AS slotCount,COALESCE(tc.capacity,0) AS capacity,
      COALESCE(tc.filled,0) AS filled,COALESCE(tc.submitted,0) AS submitted,
      COALESCE(tc.incompleteSlots,0) AS incompleteSlots
    FROM tasks t LEFT JOIN task_counts tc ON tc.task_id=t.id
  `);
  const ownClaims = all(
    `SELECT s.task_id AS taskId,c.id,c.status,
      (SELECT x.hours FROM submissions x WHERE x.claim_id=c.id ORDER BY x.version DESC LIMIT 1) AS actualHours
     FROM claims c JOIN slots s ON s.id=c.slot_id
     WHERE c.user_id=? AND c.status!='withdrawn' AND s.deleted_at IS NULL`,
    user.id,
  );
  const ownByTask = new Map();
  for (const claim of ownClaims) {
    if (!ownByTask.has(claim.taskId)) ownByTask.set(claim.taskId, []);
    ownByTask.get(claim.taskId).push(claim);
  }
  const manager = isTaskManager(user);
  const recruit = (task) =>
    task.status === 'active' &&
    !complete(task) &&
    Date.parse(task.deadline) > Date.now() &&
    task.filled < task.capacity;
  const focus = [];
  let available = 0;
  let completed = 0;
  let pending = 0;
  for (const task of tasks) {
    const mine = ownByTask.get(task.id) || [];
    const manageable = canManageTask(user, task);
    const reviewPending = manageable ? task.submitted : 0;
    if (complete(task)) completed++;
    if (recruit(task)) available++;
    pending += manager
      ? reviewPending
      : mine.filter((claim) => claim.status === 'submitted').length;
    if (task.status !== 'active' || complete(task)) continue;
    const brief = { id: task.id, title: task.title, deadline: task.deadline };
    if (manager && reviewPending)
      focus.push({
        task: brief,
        reason: `${reviewPending} 份成果待审核`,
        action: '前往审核',
        review: true,
        priority: 2,
      });
    for (const claim of mine)
      if (['active', 'revision'].includes(claim.status)) {
        const hours = (Date.parse(task.deadline) - Date.now()) / 3600000;
        focus.push({
          task: brief,
          claim: { id: claim.id, status: claim.status },
          reason:
            claim.status === 'revision'
              ? '成果需修改后重新提交'
              : hours <= 0
                ? '任务已逾期，请尽快提交'
                : hours <= 48
                  ? `约 ${Math.max(1, Math.ceil(hours))} 小时后截止`
                  : '已有认领，等待提交成果',
          action: claim.status === 'revision' ? '修改并重交' : '提交成果',
          priority: claim.status === 'revision' ? 0 : hours <= 48 ? 1 : 4,
        });
      }
    if (manager && manageable && recruit(task))
      focus.push({
        task: brief,
        reason: `仍缺 ${task.capacity - task.filled} 个名额`,
        action: '安排岗位',
        priority: 3,
      });
  }
  focus.sort(
    (a, b) => a.priority - b.priority || Date.parse(a.task.deadline) - Date.parse(b.task.deadline),
  );
  return {
    available,
    inHand: ownClaims.filter((claim) => claim.status !== 'approved').length,
    pending,
    mineHours: ownClaims.reduce((total, claim) => total + (claim.actualHours || 0), 0),
    completed,
    focus: focus.slice(0, 30),
    focusTruncated: focus.length > 30,
  };
}

function complete(task) {
  return task.slotCount > 0 && task.incompleteSlots === 0;
}
