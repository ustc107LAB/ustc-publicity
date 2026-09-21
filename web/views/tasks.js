import { S } from '../state.js';
import { $, esc, fmt, labels, badge, isTaskManager } from '../ui.js';

function deadlineHint(task) {
  if (task.overdue) return '已逾期';
  const remainingHours = Math.ceil((Date.parse(task.deadline) - Date.now()) / 3600000);
  if (remainingHours <= 24) return `剩余 ${Math.max(1, remainingHours)} 小时`;
  if (remainingHours <= 24 * 14) return `剩余 ${Math.ceil(remainingHours / 24)} 天`;
  return fmt(task.deadline) + ' 截止';
}

function taskCard(t) {
  const progress = t.capacity ? Math.round((t.filled / t.capacity) * 100) : 0,
    available = t.status === '待认领',
    vacancies = Math.max(0, t.capacity - t.filled);
  return `<article class="card task-card${available ? ' task-card-available' : ''}"><div class="task-card-top">${badge(t.status)}<span class="card-deadline ${t.overdue ? 'late-text' : ''}"><i></i>${deadlineHint(t)}</span></div><div class="task-card-copy"><h3>${esc(t.title)}</h3><p class="card-description">${esc(t.description)}</p></div>${available ? `<div class="availability-callout"><span>可立即认领</span><strong>还剩 ${vacancies} 个名额</strong></div>` : ''}<div class="tags task-tags">${t.slots.map((s) => `<span class="tag">${esc(s.name)} <b>${s.filled}/${s.capacity}</b></span>`).join('')}</div><div class="task-progress"><div class="row progress-label"><span>岗位认领进度</span><strong>${progress}%</strong></div><progress value="${t.filled}" max="${t.capacity}" aria-label="已认领 ${t.filled} 共 ${t.capacity} 人次"></progress><span class="small">已认领 ${t.filled} / ${t.capacity} 人次</span></div>${S.view === 'mine' ? `<div class="mine-summary"><span>我的进度：${t.mine.map((c) => labels[c.status]).join(' / ')}</span><span>已填报工作时长：<strong>${t.mineHours || 0} 小时</strong></span></div>` : ''}<footer class="task-bottom"><span class="deadline ${t.overdue ? 'late-text' : ''}">${fmt(t.deadline)} 截止</span><button class="${available ? 'available-action' : ''}" data-action="task" data-id="${t.id}">${available ? '查看并认领' : '查看任务详情'}</button></footer></article>`;
}

function createdTime(task) {
  const value = Date.parse(task.created_at || '');
  return Number.isFinite(value) ? value : 0;
}

function renderCards() {
  const tasks = S.tasks
    .filter(
      (t) =>
        (S.view !== 'all' || t.taskStatus === 'active') &&
        (S.view !== 'mine' || t.mine.length) &&
        (S.view !== 'review' || t.reviewPending > 0) &&
        (S.filter === '全部' || t.status === S.filter) &&
        (!S.query ||
          [t.title, t.description, ...t.slots.map((slot) => slot.name)]
            .join(' ')
            .toLowerCase()
            .includes(S.query.toLowerCase())),
    )
    .sort(
      (left, right) =>
        createdTime(right) - createdTime(left) ||
        Date.parse(left.deadline) - Date.parse(right.deadline),
    );
  $('#cards').innerHTML = tasks.length
    ? tasks.map(taskCard).join('')
    : '<div class="empty">暂无符合条件的任务<br>可以调整筛选条件，或稍后再来看看。</div>';
  $('#result-count').textContent = tasks.length + ' 个任务';
}
function renderList() {
  const mine = S.view === 'mine',
    review = S.view === 'review';
  const available = S.tasks.filter(
      (t) => t.taskStatus === 'active' && t.filled < t.capacity && !t.overdue && !t.complete,
    ).length,
    inHand = S.tasks.reduce((n, t) => n + t.mine.filter((c) => c.status !== 'approved').length, 0),
    pending = S.tasks.reduce(
      (n, t) =>
        n +
        (isTaskManager(S.me)
          ? t.reviewPending
          : t.mine.filter((c) => c.status === 'submitted').length),
      0,
    ),
    complete = S.tasks.filter((t) => t.complete).length,
    mineHours = S.tasks.reduce((total, t) => total + (t.mineHours || 0), 0),
    eyebrow = mine ? 'MY WORKSPACE' : review ? 'REVIEW QUEUE' : 'TASK BOARD',
    focus = S.tasks
      .map((task) => {
        const mineStatuses = task.mine.map((claim) => claim.status);
        const remainingHours = (Date.parse(task.deadline) - Date.now()) / 3600000;
        const reason =
          isTaskManager(S.me) && task.reviewPending
            ? `${task.reviewPending} 份成果待审核`
            : mineStatuses.includes('revision')
              ? '成果需修改后重新提交'
              : mineStatuses.includes('active') && remainingHours <= 0
                ? '任务已逾期，请尽快提交'
                : mineStatuses.includes('active') && remainingHours <= 48
                  ? `约 ${Math.max(1, Math.ceil(remainingHours))} 小时后截止`
                  : '';
        return reason ? { task, reason } : null;
      })
      .filter(Boolean)
      .sort((left, right) => Date.parse(left.task.deadline) - Date.parse(right.task.deadline))
      .slice(0, 5);
  $('#main').innerHTML =
    `<div class="page-heading row wrap"><div><div class="eyebrow">${eyebrow}</div><h1>${mine ? '我的工作' : review ? '待审核成果' : '任务大厅'}</h1><p class="muted">${mine ? '你的认领、提交与完成记录，都在这里。' : review ? '查看任务中的最新成果，确认完成或提出修改意见。' : '找到适合你的工作，让每一次协作有条不紊。'}</p></div>${isTaskManager(S.me) ? '<button class="primary" data-action="create">＋ 发布任务</button>' : ''}</div>${S.config.demo ? '<div class="notice">本机体验版 · 可切换部长、副部长和干事身份。</div>' : ''}${focus.length ? `<section class="focus-board"><div><span class="section-kicker">NEXT ACTIONS</span><h2>优先处理</h2></div><div class="focus-items">${focus.map(({ task, reason }) => `<button data-action="task" data-id="${task.id}"><span>${esc(task.title)}</span><strong>${esc(reason)}</strong></button>`).join('')}</div></section>` : ''}<div class="metrics">${[
      [available, '待认领任务', '还有空缺岗位'],
      [inHand, '我的在手工作', '按岗位计算'],
      [pending, '待审核成果', isTaskManager(S.me) ? '等待你的反馈' : '等待部长或副部长反馈'],
      [
        mine ? mineHours : complete,
        mine ? '我的已填报时长' : '已完成任务',
        mine ? '按最新提交的累计工时' : '全部岗位已验收',
      ],
    ]
      .map(
        ([n, title, caption]) =>
          `<div class="metric"><div class="muted">${title}</div><div class="value">${n}</div><div class="caption">${caption}</div></div>`,
      )
      .join(
        '',
      )}</div><div class="toolbar"><div class="filters" aria-label="任务状态">${['全部', '待认领', '进行中', '待审核', '已完成'].map((f) => `<button class="filter ${f === S.filter ? 'active' : ''}" data-action="filter" data-filter="${f}">${f}</button>`).join('')}</div><input id="search" class="search" aria-label="搜索任务" placeholder="搜索任务、说明或岗位…" value="${esc(S.query)}"></div><div class="row section-title"><h2>任务列表</h2><span class="small" id="result-count"></span></div><div id="cards" class="task-grid"></div>`;
  renderCards();
}

export { renderCards, renderList };
