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
let routeController = null;
async function navigate() {
  routeController?.abort();
  const controller = new AbortController();
  routeController = controller;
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
    shell();
    $('#main').innerHTML = '<div class="loading">正在加载工作记录…</div>';
    const options = { signal: controller.signal };
    const notificationRequest = api('/api/notifications', 'GET', undefined, options);
    let pageRequest;
    if (S.view === 'materials') pageRequest = api('/api/materials', 'GET', undefined, options);
    else if (S.view === 'task' && id)
      pageRequest = api('/api/tasks/' + encodeURIComponent(id), 'GET', undefined, options);
    else if (S.view === 'team') {
      if (!isMinister(S.me)) throw Error('仅部长可查看');
      pageRequest = Promise.all([
        api('/api/stats', 'GET', undefined, options),
        api('/api/admin/registrations', 'GET', undefined, options),
      ]);
    } else if (['all', 'mine', 'review'].includes(S.view))
      pageRequest = api('/api/tasks', 'GET', undefined, options);
    else pageRequest = Promise.resolve(null);
    const [notificationData, pageData] = await Promise.all([notificationRequest, pageRequest]);
    if (seq !== routeSequence) return;
    S.notifications = notificationData.items;
    S.notificationUnread = notificationData.unread;
    shell();
    if (S.view === 'notifications') {
      renderNotifications();
    } else if (S.view === 'materials') {
      S.materials = pageData;
      renderMaterials();
    } else if (S.view === 'task' && id) {
      S.detail = pageData;
      renderDetail();
    } else if (S.view === 'team') {
      [S.stats, S.registrations] = pageData;
      renderTeam();
    } else if (S.view === 'account') {
      renderAccount();
    } else {
      S.tasks = pageData;
      renderList();
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (seq === routeSequence && S.me)
      $('#main').innerHTML =
        `<div class="empty"><p>${esc(e.message)}</p><button data-action="reload">重新加载</button></div>`;
  } finally {
    if (routeController === controller) routeController = null;
  }
}

export { navigate };
