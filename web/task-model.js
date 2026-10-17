export const personalLabels = {
  active: '待提交',
  submitted: '待审核',
  revision: '需修改',
  approved: '已验收',
  withdrawn: '已退出 / 已取消',
};
export function personalClaimLabel(claim) {
  if (claim.status !== 'withdrawn') return personalLabels[claim.status];
  return claim.cancelled_by_task
    ? '任务已撤回'
    : claim.cancelled_by_manager
      ? '已被取消'
      : '已退出';
}
export function canRecruit(task) {
  return (
    task.taskStatus === 'active' &&
    !task.complete &&
    !task.overdue &&
    Date.parse(task.deadline) > Date.now() &&
    task.filled < task.capacity
  );
}
export function lifecycle(task) {
  return task.taskStatus === 'withdrawn' ? '已撤回' : task.complete ? '已完成' : '进行中';
}
export function personalClaims(task, filter) {
  if (filter === '历史参与') return task.historyMine || [];
  if (filter === '全部') return task.mine;
  if (filter === '未完成') return task.mine.filter((claim) => claim.status !== 'approved');
  const statuses = {
    进行中: 'active',
    待提交: 'active',
    待审核: 'submitted',
    需修改: 'revision',
    已完成: 'approved',
    已验收: 'approved',
  };
  return task.mine.filter((claim) => claim.status === statuses[filter]);
}
export function matchesTask(task, view, filter, query = '') {
  if (view === 'all' && task.taskStatus !== 'active') return false;
  if (view === 'mine' && !personalClaims(task, filter).length) return false;
  if (view === 'managed' && !task.canManage) return false;
  if (view === 'mine' && filter !== '全部') {
    if (!personalClaims(task, filter).length) return false;
  } else if (filter !== '全部') {
    if (filter === '待认领') {
      if (!canRecruit(task)) return false;
    } else if (filter === '待审核') {
      if (!(task.pending > 0 || task.reviewPending > 0 || task.status === '待审核')) return false;
    } else if (filter === '已逾期') {
      if (!task.overdue) return false;
    } else if (filter !== lifecycle(task)) return false;
  }
  return (
    !query ||
    [task.title, task.description, ...task.slots.map((slot) => slot.name)]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  );
}
