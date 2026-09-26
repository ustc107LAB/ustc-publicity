import { S } from '../state.js';
import { $, esc } from '../ui.js';

const dayMs = 86400000;
const beijingOffset = 8 * 3600000;
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function currentWeekStart(date = Date.now()) {
  const china = new Date(date + beijingOffset);
  const day = china.getUTCDay() || 7;
  return new Date(
    Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day + 1),
  )
    .toISOString()
    .slice(0, 10);
}

export function shiftWeek(start, weeks) {
  return new Date(Date.parse(start + 'T00:00:00Z') + weeks * 7 * dayMs).toISOString().slice(0, 10);
}

function chinaDate(value) {
  return new Date(Date.parse(value) + beijingOffset).toISOString();
}

function dayLabel(day) {
  return `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8, 10))} 日`;
}

export function renderWeek() {
  const start = S.weekStart || currentWeekStart();
  const today = new Date(Date.now() + beijingOffset).toISOString().slice(0, 10);
  const events = S.weekEvents || [];
  const days = Array.from({ length: 7 }, (_, index) =>
    new Date(Date.parse(start + 'T00:00:00Z') + index * dayMs).toISOString().slice(0, 10),
  );
  $('#main').innerHTML =
    `<div class="page-head week-head"><div><p class="eyebrow">协作日程</p><h1>本周安排</h1><p class="muted">任务截止与岗位阶段目标 · 时间均为北京时间</p></div><div class="row wrap week-controls"><button data-action="week-shift" data-weeks="-1" aria-label="上一周">← 上一周</button><button data-action="week-today">回到本周</button><button data-action="week-shift" data-weeks="1" aria-label="下一周">下一周 →</button></div></div><p class="week-range">${dayLabel(days[0])} — ${dayLabel(days[6])}</p>${S.weekTruncated ? '<div class="notice">本周事项超过显示上限，请到任务大厅查看完整列表。</div>' : ''}<div class="week-grid">${days
      .map((day, index) => {
        const items = events.filter((event) => chinaDate(event.dueAt).slice(0, 10) === day);
        return `<section class="week-day ${day === today ? 'is-today' : ''}" aria-label="${day} ${weekdays[index]}"><header><span>${weekdays[index]}</span><strong>${dayLabel(day)}</strong>${day === today ? '<em>今天</em>' : ''}</header><div class="week-events">${
          items.length
            ? items
                .map(
                  (event) =>
                    `<button type="button" class="week-event ${event.kind === 'stage' ? 'is-stage' : ''}" data-action="task" data-id="${esc(event.taskId)}"><span class="week-event-time">${chinaDate(event.dueAt).slice(11, 16)} · ${event.kind === 'stage' ? '岗位节点' : '任务截止'}</span><strong>${esc(event.title)}</strong>${event.slotName ? `<small>${esc(event.slotName)}</small>` : ''}${event.mine ? '<span class="week-event-own">我的岗位</span>' : event.owned ? '<span class="week-event-own">我负责</span>' : ''}</button>`,
                )
                .join('')
            : '<span class="week-empty">暂无安排</span>'
        }</div></section>`;
      })
      .join('')}</div>`;
}
