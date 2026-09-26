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

const icsText = (value) =>
  String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');

export function weekCalendar(events, start) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//USTC Publicity//Week//ZH',
    'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:宣传部周视图',
  ];
  for (const event of events) {
    const due = new Date(event.dueAt);
    if (!Number.isFinite(due.getTime())) continue;
    const at = due
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}/, '');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${icsText(event.slotId || event.taskId)}-${event.kind}-${at}@ustc-publicity`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${at}`,
      `SUMMARY:${icsText(event.title)}${event.kind === 'stage' ? ' · 岗位节点' : ' · 任务截止'}`,
      `DESCRIPTION:${icsText(event.slotName || '')}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return { filename: `publicity-week-${start}.ics`, content: lines.join('\r\n') + '\r\n' };
}

export function downloadWeekCalendar() {
  const mine = (S.weekEvents || []).filter((event) => event.mine || event.owned);
  const { filename, content } = weekCalendar(mine, S.weekStart || currentWeekStart());
  const url = URL.createObjectURL(new Blob([content], { type: 'text/calendar;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    `<div class="page-head week-head"><div><p class="eyebrow">协作日程</p><h1>本周安排</h1><p class="muted">任务截止与岗位阶段目标 · 时间均为北京时间</p></div><div class="row wrap week-controls"><button data-action="week-shift" data-weeks="-1" aria-label="上一周">← 上一周</button><button data-action="week-today">回到本周</button><button data-action="week-shift" data-weeks="1" aria-label="下一周">下一周 →</button><button data-action="week-export">导出我的本周日历</button></div></div><p class="week-range">${dayLabel(days[0])} — ${dayLabel(days[6])}</p>${S.weekTruncated ? '<div class="notice">本周事项超过显示上限，请到任务大厅查看完整列表。</div>' : ''}<div class="week-grid">${days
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
