import { S } from '../state.js';
import { $, esc, fmt } from '../ui.js';

function notificationVisual(type) {
  if (type === 'assignment') return ['任', 'assignment'];
  if (type?.startsWith('review-')) return ['审', 'review'];
  if (type?.includes('deadline')) return ['期', 'deadline'];
  if (type?.includes('withdrawn') || type?.includes('cancelled')) return ['变', 'change'];
  return ['新', 'default'];
}

function notificationRow(item) {
  const [symbol, kind] = notificationVisual(item.type);
  const actions =
    (item.taskId
      ? '<button data-action="notification-open" data-id="' +
        esc(item.id) +
        '" data-task="' +
        esc(item.taskId) +
        '">查看任务</button>'
      : item.readAt
        ? ''
        : '<button data-action="notification-read" data-id="' +
          esc(item.id) +
          '">标为已读</button>') +
    (item.readAt
      ? '<button class="danger" data-action="notification-delete" data-id="' +
        esc(item.id) +
        '">删除</button>'
      : '');
  return (
    '<article class="card notification ' +
    (item.readAt ? '' : 'unread') +
    ' notification-' +
    kind +
    '"><div class="notification-row"><div class="notification-main"><span class="notification-symbol" aria-hidden="true">' +
    symbol +
    '</span><div class="notification-copy"><h2>' +
    esc(item.title) +
    '</h2><p class="text">' +
    esc(item.content) +
    '</p><time class="small">' +
    fmt(item.createdAt) +
    '</time></div></div><div class="notification-actions">' +
    actions +
    '</div></div></article>'
  );
}

function renderNotifications() {
  const items = S.notifications || [],
    readCount = items.filter((item) => item.readAt).length;
  $('#main').innerHTML =
    '<div class="page-heading row wrap"><div><div class="eyebrow">UPDATES</div><h1>通知中心</h1><p class="muted">指派、部长取消认领、审核结果、任务撤回和截止提醒都会保留在这里，已读通知可以随时删除。</p></div><div class="row">' +
    (S.notificationUnread
      ? '<button data-action="notifications-read-all">全部标为已读</button>'
      : '') +
    (readCount ? '<button data-action="notifications-delete-read">清空已读</button>' : '') +
    '</div></div><section class="notification-list">' +
    (items.length
      ? items.map(notificationRow).join('')
      : '<div class="empty">暂无通知<br>有新的指派、审核结果或截止提醒时会显示在这里。</div>') +
    '</section>';
}

export { renderNotifications };
