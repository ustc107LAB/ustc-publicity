import { api } from './api.js';
import { S } from './state.js';

let timer = null;
let refreshing = false;

function renderUnread() {
  const badges = document.querySelectorAll
    ? document.querySelectorAll('.nav-count')
    : [document.querySelector('.nav-count')].filter(Boolean);
  for (const badge of badges) {
    badge.textContent = String(S.notificationUnread || 0);
    badge.hidden = !S.notificationUnread;
    const button = badge.closest('[data-view="notifications"]');
    if (button)
      button.setAttribute(
        'aria-label',
        `通知中心${S.notificationUnread ? `，${S.notificationUnread} 条未读` : ''}`,
      );
  }
}

export async function refreshNotificationSummary() {
  if (!S.me || refreshing || document.hidden) return;
  refreshing = true;
  try {
    const result = await api('/api/notifications/summary');
    S.notificationUnread = Number(result.unread || 0);
    renderUnread();
  } catch {
    // Navigation and explicit operations still surface errors; polling stays quiet.
  } finally {
    refreshing = false;
  }
}

export function startNotificationPolling() {
  stopNotificationPolling();
  if (!S.me) return;
  timer = setInterval(refreshNotificationSummary, 30000);
  timer.unref?.();
}

export function stopNotificationPolling() {
  if (timer) clearInterval(timer);
  timer = null;
  refreshing = false;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshNotificationSummary();
});
