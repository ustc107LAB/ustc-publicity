import { S } from '../state.js';
import { api } from '../api.js';
import { createPageLoader } from '../list-paging.js';
import { navigate, notificationPath, taskHash } from '../router.js';
import { renderNotifications } from '../views/notifications.js';
import { refreshNotificationSummary } from '../notification-polling.js';
import { formEnd, modal } from './shared.js';

const notificationActions = new Set([
  'notifications-more',
  'notification-filter',
  'notifications-read-all',
  'notification-read',
  'notification-delete',
  'notifications-delete-read',
  'notification-open',
]);

const notificationPages = createPageLoader({
  items: () => S.notifications,
  cursor: () => S.notificationCursor,
  path: notificationPath,
  apply(page) {
    S.notificationCursor = page.nextCursor;
    S.notificationUnread = page.unread;
    S.notificationReadCount = page.readCount;
  },
  render: renderNotifications,
});

export async function handleNotificationAction(action, button) {
  if (!notificationActions.has(action)) return false;
  await performNotificationAction(action, button);
  return true;
}

async function performNotificationAction(action, button) {
  if (action === 'notifications-more') {
    await notificationPages.load(button);
    return;
  }
  if (action === 'notification-filter') {
    S.notificationFilter.unread = button.dataset.unread === '1';
    await navigate();
    return;
  }
  if (action === 'notifications-read-all') {
    await api('/api/notifications/read-all', 'POST', {});
    S.notifications.forEach((item) => {
      item.readAt ||= new Date().toISOString();
    });
    S.notificationUnread = 0;
    await navigate();
    return;
  }
  if (action === 'notification-read' || action === 'notification-delete') {
    await api(
      '/api/notifications/' +
        encodeURIComponent(button.dataset.id) +
        '/' +
        (action === 'notification-read' ? 'read' : 'delete'),
      'POST',
      {},
    );
    const item = S.notifications.find((item) => item.id === button.dataset.id);
    if (action === 'notification-delete') {
      S.notifications = S.notifications.filter((item) => item.id !== button.dataset.id);
      S.notificationReadCount = Math.max(0, S.notificationReadCount - 1);
    } else if (item && !item.readAt) {
      item.readAt = new Date().toISOString();
      S.notificationUnread = Math.max(0, S.notificationUnread - 1);
      S.notificationReadCount++;
      if (S.notificationFilter.unread)
        S.notifications = S.notifications.filter((other) => other.id !== item.id);
    }
    renderNotifications();
    await refreshNotificationSummary();
    return;
  }
  if (action === 'notifications-delete-read') {
    modal(
      '清空已读通知',
      '<form data-form="notifications-delete-read"><div class="notice">清空所有已读通知（包含尚未加载的历史），未读通知保留；操作不可撤销。</div>' +
        formEnd('确认清空') +
        '</form>',
    );
    return;
  }
  if (action === 'notification-open') {
    await api('/api/notifications/' + encodeURIComponent(button.dataset.id) + '/read', 'POST', {});
    location.hash = taskHash(button.dataset.task, button.dataset.claim, button.dataset.submission);
    return;
  }
}
