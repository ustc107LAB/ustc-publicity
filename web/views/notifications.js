import { S } from '../state.js';
import { $, esc, fmt } from '../ui.js';
export function renderNotifications() {
  $('#main').innerHTML =
    `<div class="page-heading row wrap"><div><h1>通知中心</h1><p class="muted">任务安排、要求变更、审核结果和截止提醒。</p></div><div class="actions">${S.notificationUnread ? '<button data-action="notifications-read-all">全部标为已读</button>' : ''}${S.notificationReadCount ? '<button data-action="notifications-delete-read">清空已读</button>' : ''}</div></div><div class="toolbar"><div class="filters"><button class="filter ${!S.notificationFilter.unread ? 'active' : ''}" data-action="notification-filter" data-unread="0">全部</button><button class="filter ${S.notificationFilter.unread ? 'active' : ''}" data-action="notification-filter" data-unread="1">未读 ${S.notificationUnread || ''}</button></div><label>通知类型<select id="notification-type">${[
      ['', '全部类型'],
      ['assignment', '任务指派'],
      ['review', '成果审核'],
      ['deadline', '截止提醒'],
      ['digest', '每日摘要'],
      ['change', '任务变更'],
      ['collaboration', '协作交接'],
      ['handover', '换届交接'],
    ]
      .map(
        ([value, label]) =>
          `<option value="${value}" ${S.notificationFilter.type === value ? 'selected' : ''}>${label}</option>`,
      )
      .join(
        '',
      )}</select></label></div><section class="notification-list">${S.notifications.map((item) => `<article class="card notification ${item.readAt ? '' : 'unread'}"><div class="notification-row"><div class="notification-copy"><h2>${esc(item.title)}</h2><p class="text">${esc(item.content)}</p><time class="small">${fmt(item.createdAt)}</time></div><div class="notification-actions">${item.taskId ? `<button data-action="notification-open" data-id="${item.id}" data-task="${item.taskId}" data-claim="${item.claimId || ''}" data-submission="${item.submissionId || ''}">${item.submissionId ? '查看对应成果' : '查看任务'}</button>` : ''}${!item.readAt ? `<button data-action="notification-read" data-id="${item.id}">标为已读</button>` : `<button class="ghost" data-action="notification-delete" data-id="${item.id}">删除</button>`}</div></div></article>`).join('') || '<div class="empty">暂无符合条件的通知。</div>'}</section>${S.notificationCursor ? '<button class="load-more" data-action="notifications-more">加载更多</button>' : ''}`;
}
