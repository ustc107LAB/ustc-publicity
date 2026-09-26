export function taskDashboard(domain, user) {
  const tasks = domain.taskSummaries(user);
  const manager = ['minister', 'vice_minister'].includes(user.access_role);
  const recruit = (task) =>
    task.taskStatus === 'active' &&
    !task.complete &&
    !task.overdue &&
    Date.parse(task.deadline) > Date.now() &&
    task.filled < task.capacity;
  const focus = [];
  for (const task of tasks) {
    if (task.taskStatus !== 'active' || task.complete) continue;
    const brief = { id: task.id, title: task.title, deadline: task.deadline };
    if (manager && task.reviewPending)
      focus.push({
        task: brief,
        reason: `${task.reviewPending} 份成果待审核`,
        action: '前往审核',
        review: true,
        priority: 2,
      });
    for (const claim of task.mine)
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
    if (manager && task.canManage && recruit(task))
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
    available: tasks.filter(recruit).length,
    inHand: tasks.reduce(
      (count, task) => count + task.mine.filter((claim) => claim.status !== 'approved').length,
      0,
    ),
    pending: tasks.reduce(
      (count, task) =>
        count +
        (manager
          ? task.reviewPending || 0
          : task.mine.filter((claim) => claim.status === 'submitted').length),
      0,
    ),
    mineHours: tasks.reduce((total, task) => total + (task.mineHours || 0), 0),
    completed: tasks.filter((task) => task.complete).length,
    focus: focus.slice(0, 30),
    focusTruncated: focus.length > 30,
  };
}
