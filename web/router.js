import { S } from './state.js';
import { $, esc, isMinister } from './ui.js';
import { api } from './api.js';
import { shell } from './views/shell.js';
import { renderList } from './views/tasks.js';
import { renderTeam } from './views/team.js';
import { renderAccount } from './views/account.js';
import { renderDetail } from './views/detail.js';
import { renderNotifications } from './views/notifications.js';
import { renderMaterials } from './views/materials.js';
import { openAssistantWorkspace } from './actions/assistant-actions.js';
let routeSequence = 0;
async function refresh() {
  S.tasks = await api('/api/tasks');
}
async function navigate() {
  const dialog = $('#dialog');
  if (dialog?.open) dialog.close();
  const seq = ++routeSequence;
  const route = location.hash.slice(1) || 'all';
  const [view, id] = route.split('/');
  S.view = [
    'all',
    'mine',
    'materials',
    'notifications',
    'team',
    'account',
    'review',
    'task',
    'assistant',
  ].includes(view)
    ? view
    : 'all';
  if (!S.me) return;
  try {
    if (S.view === 'assistant') {
      await openAssistantWorkspace();
      return;
    }
    const notificationData = await api('/api/notifications');
    if (seq !== routeSequence) return;
    S.notifications = notificationData.items;
    S.notificationUnread = notificationData.unread;
    shell();
    $('#main').innerHTML = '<div class="loading">正在加载工作记录…</div>';
    if (S.view === 'notifications') {
      renderNotifications();
    } else if (S.view === 'materials') {
      S.materials = await api('/api/materials');
      if (seq !== routeSequence) return;
      renderMaterials();
    } else if (S.view === 'task' && id) {
      const task = await api('/api/tasks/' + encodeURIComponent(id));
      if (seq !== routeSequence) return;
      S.detail = task;
      renderDetail();
    } else if (S.view === 'team') {
      if (!isMinister(S.me)) throw Error('仅部长可查看');
      const [stats, registrations] = await Promise.all([
        api('/api/stats'),
        api('/api/admin/registrations'),
      ]);
      if (seq !== routeSequence) return;
      S.stats = stats;
      S.registrations = registrations;
      renderTeam();
    } else if (S.view === 'account') {
      renderAccount();
    } else {
      await refresh();
      if (seq !== routeSequence) return;
      renderList();
    }
  } catch (e) {
    if (seq === routeSequence && S.me)
      $('#main').innerHTML =
        `<div class="empty"><p>${esc(e.message)}</p><button data-action="reload">重新加载</button></div>`;
  }
}

export { navigate };
