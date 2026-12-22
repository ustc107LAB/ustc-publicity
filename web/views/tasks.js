import { S } from '../state.js';
import { $, esc, fmt, badge, isTaskManager, isMinister } from '../ui.js';
import {
  canRecruit,
  lifecycle,
  matchesTask,
  personalClaimLabel,
  personalClaims,
} from '../task-model.js';
import { mineTabs } from './month.js';

function deadlineHint(task) {
  if (task.taskStatus === 'withdrawn' || task.status === '已撤回') return '已撤回';
  if (task.complete) return '已结项';
  if (task.overdue) return '已逾期';
  const hours = Math.ceil((Date.parse(task.deadline) - Date.now()) / 3600000);
  if (!Number.isFinite(hours) || hours <= 0) return '已逾期';
  return hours <= 24 ? `剩余 ${Math.max(1, hours)} 小时` : `${fmt(task.deadline)} 截止`;
}
function personalSummary(task, claims, history) {
  const progress = [...new Set(claims.map(personalClaimLabel))].join(' / ');
  const detail = history
    ? claims
        .map(
          (claim) =>
            `${esc(claim.slot_name || '岗位')} · ${personalClaimLabel(claim)} · ${fmt(claim.updated_at || claim.created_at)}`,
        )
        .join('<br>')
    : `已填报工作时长：<strong>${task.mineHours || 0} 小时</strong>`;
  return `<div class="mine-summary"><span>我的进度：${progress}</span><span>${detail}</span></div>`;
}
function taskCard(t) {
  const mine = S.view === 'mine',
    history = mine && S.filter === '历史参与',
    available = !history && canRecruit(t);
  const eligible = personalClaims(t, S.filter);
  const next =
    eligible.find((c) => c.status === 'revision') ||
    eligible.find((c) => c.status === 'active') ||
    eligible[0];
  const action = history
    ? '查看任务详情'
    : mine && next
      ? next.status === 'revision'
        ? '修改并重交'
        : next.status === 'active'
          ? '提交我的成果'
          : '查看我的成果'
      : available
        ? '查看并认领'
        : '查看任务详情';
  return `<article class="card task-card${available ? ' task-card-available' : ''}"><div class="task-card-top">${badge(lifecycle(t))}<span class="card-deadline ${t.overdue ? 'late-text' : ''}">${history ? '参与记录已归档' : deadlineHint(t)}</span></div><div class="task-card-copy"><h3>${esc(t.title)}</h3><p class="card-description">${esc(t.description)}</p></div>${available ? `<div class="availability-callout"><span>可立即认领</span><strong>还剩 ${t.capacity - t.filled} 个名额</strong></div>` : !history && !t.complete ? `<p class="small">${t.taskStatus === 'withdrawn' || t.status === '已撤回' ? '任务已撤回' : t.overdue ? '已截止认领' : '岗位已满'}</p>` : ''}<div class="tags task-tags">${t.slots.map((slot) => `<span class="tag">${esc(slot.name)} <b>${slot.filled}/${slot.capacity}</b></span>`).join('')}${t.reviewPending ? `<span class="badge review">${t.reviewPending} 份待审核</span>` : ''}</div>${mine ? personalSummary(t, eligible, history) : ''}<footer class="task-bottom"><span class="small">${history ? `参与记录 ${eligible.length} 条` : `已认领 ${t.filled} / ${t.capacity} 人次`}</span><button class="${mine || available ? 'primary' : ''}" data-action="task" data-id="${t.id}" ${mine && next?.id && next.status !== 'withdrawn' ? `data-claim="${next.id}"` : ''}>${action}</button></footer></article>`;
}
export function renderCards() {
  const key = JSON.stringify([S.view, S.filter, S.query.trim().toLowerCase()]);
  if (key !== S.taskListKey) {
    S.taskListKey = key;
    S.taskVisibleCount = 24;
  }
  const tasks = S.tasks
    .filter((t) => matchesTask(t, S.view, S.filter, S.query))
    .sort(
      (a, b) =>
        Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0) ||
        Date.parse(a.deadline) - Date.parse(b.deadline),
    );
  const visible = S.taskPaging ? tasks : tasks.slice(0, S.taskVisibleCount);
  const total = S.taskPaging ? S.taskTotal : tasks.length;
  $('#cards').innerHTML = tasks.length
    ? visible.map(taskCard).join('') +
      ((S.taskPaging ? S.taskNextCursor : visible.length < tasks.length)
        ? `<button class="task-more" data-action="tasks-more">再加载 ${Math.min(24, total - visible.length)} 个任务</button>`
        : '')
    : '<div class="empty">暂无符合条件的任务<p>可以调整筛选条件，或稍后再来看看。</p><button data-action="clear-task-filter">清除筛选</button></div>';
  $('#result-count').textContent =
    visible.length < total ? `已显示 ${visible.length} / ${total} 个任务` : `${total} 个任务`;
}
export function renderList() {
  const mine = S.view === 'mine',
    history = mine && S.filter === '历史参与',
    manager = isTaskManager(S.me),
    dashboard = S.taskPaging ? S.taskDashboard : null;
  const inHand =
    dashboard?.inHand ??
    S.tasks.reduce((n, t) => n + t.mine.filter((c) => c.status !== 'approved').length, 0);
  const pending =
    dashboard?.pending ??
    S.tasks.reduce(
      (n, t) =>
        n +
        (manager ? t.reviewPending || 0 : t.mine.filter((c) => c.status === 'submitted').length),
      0,
    );
  const available = dashboard?.available ?? S.tasks.filter(canRecruit).length;
  const focus = dashboard ? [...dashboard.focus] : [];
  for (const task of dashboard ? [] : S.tasks) {
    if (task.taskStatus !== 'active' || task.complete) continue;
    if (manager && task.reviewPending)
      focus.push({
        task,
        reason: `${task.reviewPending} 份成果待审核`,
        action: '前往审核',
        review: true,
        priority: 2,
      });
    for (const claim of task.mine)
      if (['active', 'revision'].includes(claim.status)) {
        const hours = (Date.parse(task.deadline) - Date.now()) / 3600000;
        focus.push({
          task,
          claim,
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
    if (manager && task.canManage && canRecruit(task))
      focus.push({
        task,
        reason: `仍缺 ${task.capacity - task.filled} 个名额`,
        action: '安排岗位',
        priority: 3,
      });
  }
  focus.sort(
    (a, b) => a.priority - b.priority || Date.parse(a.task.deadline) - Date.parse(b.task.deadline),
  );
  const metrics = [
    [available, '待认领任务', 'all', '待认领', '还有空缺岗位'],
    [inHand, '我的在手工作', 'mine', '未完成', '按岗位计算'],
    [
      pending,
      '待审核成果',
      manager ? 'review' : 'mine',
      manager ? '全部' : '待审核',
      manager ? '等待你的反馈' : '等待负责人反馈',
    ],
    [
      mine
        ? (dashboard?.mineHours ?? S.tasks.reduce((n, t) => n + (t.mineHours || 0), 0))
        : (dashboard?.completed ?? S.tasks.filter((t) => t.complete).length),
      mine ? '我的已填报时长' : '已完成任务',
      mine ? 'mine' : 'all',
      mine ? '全部' : '已完成',
      mine ? '按最新提交的累计工时' : '全部岗位已验收',
    ],
  ];
  const filters = mine
    ? history
      ? ['历史参与']
      : ['全部', '未完成', '待提交', '待审核', '需修改', '已验收']
    : ['全部', '待认领', '进行中', '待审核', '已逾期', '已完成'];
  if (!filters.includes(S.filter)) S.filter = '全部';
  const focusButtons = focus.map(
    ({ task, claim, reason, action, review }) =>
      `<button data-action="${review ? 'review-task' : 'task'}" data-id="${task.id}" ${claim?.id ? `data-claim="${claim.id}"` : ''}><span>${esc(task.title)} · ${esc(reason)}</span><strong>${action} →</strong></button>`,
  );
  if (isMinister(S.me) && S.registrations.length)
    focusButtons.unshift(
      `<button data-action="nav" data-view="team"><span>${S.registrations.length} 份注册申请</span><strong>审核成员 →</strong></button>`,
    );
  if (dashboard?.focusTruncated)
    focusButtons.push(
      '<span class="small">仅显示最紧急的 30 项待办，请使用任务筛选查看其余事项。</span>',
    );
  const focusBoard = focusButtons.length
    ? `<section class="focus-board" aria-label="优先处理"><div><h2>优先处理</h2><p class="small">${manager ? '反馈成果，安排协作' : '先处理修改和临近截止的工作'}</p></div><div class="focus-items">${focusButtons.slice(0, 2).join('')}${focusButtons.length > 2 ? `<details class="focus-more"><summary>还有 ${focusButtons.length - 2} 项待办</summary>${focusButtons.slice(2).join('')}</details>` : ''}</div></section>`
    : '<section class="focus-board focus-empty"><h2>暂时没有待办</h2><p class="small">可以浏览任务，找到适合你的下一份工作。</p></section>';
  const metricBoard = history
    ? ''
    : `<div class="metrics">${metrics.map(([n, title, view, filter, caption]) => `<button class="metric" data-action="metric" data-view="${view}" data-filter="${filter}"><span class="muted">${title}</span><strong class="value">${n}</strong><span class="caption">${caption}</span></button>`).join('')}</div>`;
  $('#main').innerHTML =
    `<div class="page-heading row wrap"><div><h1>${mine ? '我的工作' : S.view === 'managed' ? '我负责的任务' : '任务大厅'} ${S.config.demo ? '<span class="demo-indicator" title="可切换部长、副部长和干事身份">体验版</span>' : ''}</h1><p class="muted">${mine ? '按你的岗位进度查看和处理工作。' : '找到适合你的工作，清楚掌握每一步。'}</p></div>${manager ? '<div class="actions"><button data-action="nav" data-view="managed">我负责的任务</button><button class="primary" data-action="create">＋ 发布任务</button></div>' : ''}</div>${mine ? mineTabs(history ? 'history' : 'list') : ''}${history ? '<p class="muted">保留已结项、已撤回任务，以及已退出或被取消的岗位记录。</p>' : focusBoard}${metricBoard}<div class="toolbar"><div class="filters" aria-label="${mine ? '我的岗位状态' : '任务筛选'}">${filters.map((f) => `<button class="filter ${f === S.filter ? 'active' : ''}" data-action="filter" data-filter="${f}">${f}</button>`).join('')}</div><input id="search" class="search" aria-label="搜索任务" placeholder="搜索任务、说明或岗位…" value="${esc(S.query)}"></div><div class="row section-title"><h2>任务列表</h2><span class="small" id="result-count"></span></div><div id="cards" class="task-grid"></div>`;
  renderCards();
}
