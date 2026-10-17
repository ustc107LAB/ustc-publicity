import { S } from '../state.js';
import { $, esc } from '../ui.js';
import { download } from '../api.js';

const beijingOffset = 8 * 3600000;
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];

export function currentMonthStart(date = Date.now()) {
  return new Date(date + beijingOffset).toISOString().slice(0, 7) + '-01';
}

export function shiftMonth(start, months) {
  const first = new Date(start + 'T00:00:00Z');
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + months, 1))
    .toISOString()
    .slice(0, 10);
}

export function mineTabs(active) {
  return `<nav class="view-tabs" aria-label="我的工作视图"><a href="#mine" ${active === 'list' ? 'aria-current="page"' : ''}>任务列表</a><a href="#mine/month" ${active === 'month' ? 'aria-current="page"' : ''}>月视图</a><a href="#mine/history" ${active === 'history' ? 'aria-current="page"' : ''}>历史参与</a></nav>`;
}

export async function downloadMonthWorkbook() {
  const start = S.monthStart || currentMonthStart();
  await download(
    '/api/tasks/month/export?' + new URLSearchParams({ start }),
    `宣传部-我的工作-${start.slice(0, 7)}.xlsx`,
  );
}

function eventMarkup(event) {
  const china = new Date(Date.parse(event.dueAt) + beijingOffset).toISOString();
  return `<button type="button" class="month-event ${event.kind === 'stage' ? 'is-stage' : ''}" data-action="task" data-id="${esc(event.taskId)}"><span>${china.slice(11, 16)} · ${event.kind === 'stage' ? '岗位节点' : '任务截止'}</span><strong>${esc(event.title)}</strong>${event.slotName ? `<small>${esc(event.slotName)}</small>` : ''}</button>`;
}

export function renderMonth() {
  const start = S.monthStart || currentMonthStart();
  const first = new Date(start + 'T00:00:00Z');
  const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const offset = (first.getUTCDay() + 6) % 7;
  const today = new Date(Date.now() + beijingOffset).toISOString().slice(0, 10);
  const eventsByDay = new Map();
  for (const event of S.monthEvents || []) {
    const day = new Date(Date.parse(event.dueAt) + beijingOffset).toISOString().slice(0, 10);
    if (!eventsByDay.has(day)) eventsByDay.set(day, []);
    eventsByDay.get(day).push(event);
  }
  const cells = [
    ...Array.from({ length: offset }, () => '<div class="month-spacer" aria-hidden="true"></div>'),
    ...Array.from({ length: days }, (_, index) => {
      const day = `${start.slice(0, 8)}${String(index + 1).padStart(2, '0')}`;
      const items = eventsByDay.get(day) || [];
      return `<section class="month-day ${day === today ? 'is-today' : ''} ${items.length ? '' : 'is-empty'}" aria-label="${day}"><header><strong>${index + 1}</strong>${day === today ? '<span>今天</span>' : ''}</header><div class="month-events">${items.map(eventMarkup).join('')}</div></section>`;
    }),
  ];
  $('#main').innerHTML =
    `<div class="page-heading"><h1>我的工作</h1><p class="muted">只显示我认领或负责的任务截止与岗位阶段目标，时间均为北京时间。</p></div>${mineTabs('month')}<div class="row wrap month-toolbar"><h2>${first.getUTCFullYear()} 年 ${first.getUTCMonth() + 1} 月</h2><div class="row wrap"><button data-action="month-shift" data-months="-1" aria-label="上个月">← 上个月</button><button data-action="month-today">回到本月</button><button data-action="month-shift" data-months="1" aria-label="下个月">下个月 →</button><button data-action="month-export">导出 Excel</button></div></div>${S.monthTruncated ? '<div class="notice">本月事项超过显示上限，导出也只包含当前显示的事项。</div>' : ''}${S.monthEvents?.length ? '' : '<p class="muted">本月没有与你相关的截止或岗位节点。</p>'}<div class="month-grid">${weekdays.map((day) => `<span class="month-weekday">周${day}</span>`).join('')}${cells.join('')}</div>`;
}
