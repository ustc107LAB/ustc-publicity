import { S } from './state.js';
import { $, esc, isMinister } from './ui.js';
import { api } from './api.js';
import { closeDialog } from './drafts.js';
import { shell } from './views/shell.js';
import { renderList } from './views/tasks.js';
import { renderReviews } from './views/reviews.js';
import { renderShowcase } from './views/showcase.js';
import { currentMonthStart, renderMonth } from './views/month.js';
import { showcasePath } from './actions/showcase-actions.js';
import { renderTeam } from './views/team.js';
import { renderAccount } from './views/account.js';
import { renderDetail } from './views/detail.js';
import { renderNotifications } from './views/notifications.js';
import { renderMaterials } from './views/materials.js';
import { cancelPageLoads } from './list-paging.js';
let routeSequence = 0,
  routeController = null;
const lists = ['all', 'mine', 'managed', 'review'];
function listStateKey() {
  return S.currentHash === '#mine/history' ? 'mine/history' : S.view;
}
export function rememberList() {
  if (lists.includes(S.view) && S.currentHash !== '#mine/month')
    S.listStates[listStateKey()] = {
      filter: S.filter,
      query: S.query,
      scroll: globalThis.scrollY || 0,
    };
}
export function taskHash(id, claimId = '', submissionId = '') {
  return (
    'task/' +
    encodeURIComponent(id) +
    (claimId ? '/claim/' + encodeURIComponent(claimId) : '') +
    (submissionId ? '/submission/' + encodeURIComponent(submissionId) : '')
  );
}
export function taskPagePath(cursor = '') {
  const params = new URLSearchParams({ view: S.view, filter: S.filter, q: S.query });
  if (cursor) params.set('cursor', cursor);
  return '/api/tasks/page?' + params;
}
export function notificationPath(cursor) {
  const params = new URLSearchParams({ limit: '50' });
  if (S.notificationFilter.unread) params.set('unread', '1');
  if (S.notificationFilter.type) params.set('type', S.notificationFilter.type);
  if (cursor) params.set('cursor', cursor);
  return '/api/notifications?' + params;
}
export async function navigate() {
  if (!closeDialog()) {
    if (S.currentHash && typeof history !== 'undefined')
      history.replaceState(null, '', S.currentHash);
    return;
  }
  rememberList();
  cancelPageLoads();
  S.routeGeneration++;
  routeController?.abort();
  const controller = new AbortController();
  routeController = controller;
  const seq = ++routeSequence;
  let route = location.hash.slice(1) || 'all';
  if (route === 'assistant' && !S.config.assistantEnabled) {
    route = 'all';
    if (typeof history !== 'undefined') history.replaceState(null, '', '#' + route);
    else location.hash = '#' + route;
  }
  if (route === 'week' || route === 'showcase') {
    route = route === 'week' ? 'mine/month' : 'materials/showcase';
    if (typeof history !== 'undefined') history.replaceState(null, '', '#' + route);
    else location.hash = route;
  }
  const [view, id, ...focus] = route.split('/');
  const previousView = S.view;
  S.view = [
    ...lists,
    'materials',
    'notifications',
    'team',
    'account',
    'task',
    'assistant',
  ].includes(view)
    ? view
    : 'all';
  if (S.view === 'task' && (lists.includes(previousView) || previousView === 'materials'))
    S.listReturn = ['#mine/month', '#mine/history', '#materials/showcase'].includes(S.currentHash)
      ? S.currentHash.slice(1)
      : previousView;
  const mineMonth = S.view === 'mine' && id === 'month';
  const materialShowcase = S.view === 'materials' && id === 'showcase';
  if (lists.includes(S.view)) {
    const saved =
      S.nextListState?.view === S.view
        ? S.nextListState
        : S.listStates[id === 'history' && S.view === 'mine' ? 'mine/history' : S.view];
    S.filter = saved?.filter || '全部';
    S.query = saved?.query || '';
    if (S.view === 'mine' && id === 'history') S.filter = '历史参与';
    else if (S.view === 'mine' && id !== 'history' && S.filter === '历史参与') S.filter = '全部';
    S.nextListState = null;
  }
  if (!S.me) return;
  S.currentHash = '#' + route;
  try {
    if (S.view === 'assistant') {
      // Loaded here rather than at the top of the file: the assistant workspace imports
      // `navigate` from this module, so a static import would close an import cycle.
      const { openAssistantWorkspace } = await import('./actions/assistant-actions.js');
      await openAssistantWorkspace();
      return;
    }
    shell();
    $('#main').innerHTML = '<div class="loading" role="status">正在加载工作记录…</div>';
    const options = { signal: controller.signal };
    const notificationRequest =
      S.view === 'notifications'
        ? api(notificationPath(), 'GET', undefined, options)
        : api('/api/notifications/summary', 'GET', undefined, options).catch(() => null);
    let pageRequest = Promise.resolve(null);
    if (materialShowcase) pageRequest = api(showcasePath(), 'GET', undefined, options);
    else if (S.view === 'materials') pageRequest = api('/api/materials', 'GET', undefined, options);
    else if (mineMonth) {
      S.monthStart ||= currentMonthStart();
      pageRequest = api(
        '/api/tasks/month?' + new URLSearchParams({ start: S.monthStart }),
        'GET',
        undefined,
        options,
      );
    } else if (S.view === 'task' && id)
      pageRequest = api('/api/tasks/' + encodeURIComponent(id), 'GET', undefined, options);
    else if (S.view === 'review') pageRequest = api('/api/reviews', 'GET', undefined, options);
    else if (S.view === 'team') {
      if (!isMinister(S.me)) throw Error('仅部长可查看');
      const range = S.teamRange ? '?' + new URLSearchParams(S.teamRange) : '';
      pageRequest = Promise.all([
        api('/api/stats' + range, 'GET', undefined, options),
        api('/api/admin/registrations', 'GET', undefined, options),
        api('/api/admin/operations', 'GET', undefined, options),
        api('/api/handover/outbox', 'GET', undefined, options),
      ]);
    } else if (S.view === 'account') {
      pageRequest = Promise.all([
        api('/api/notifications/preferences', 'GET', undefined, options),
        api('/api/handover/inbox', 'GET', undefined, options),
      ]);
    } else if (['all', 'mine', 'managed'].includes(S.view)) {
      pageRequest = Promise.all([
        api(taskPagePath(), 'GET', undefined, options),
        api('/api/tasks/dashboard', 'GET', undefined, options),
      ]);
    }
    const registrationRequest =
      isMinister(S.me) && ['all', 'mine', 'managed'].includes(S.view)
        ? api('/api/admin/registrations', 'GET', undefined, options).catch(() => [])
        : Promise.resolve(null);
    const [notificationData, pageData, registrations] = await Promise.all([
      notificationRequest,
      pageRequest,
      registrationRequest,
    ]);
    if (seq !== routeSequence || !S.me) return;
    if (notificationData) {
      S.notificationUnread = notificationData.unread;
      if (S.view === 'notifications') {
        S.notifications = notificationData.items;
        S.notificationCursor = notificationData.nextCursor;
        S.notificationReadCount = notificationData.readCount;
      }
    }
    if (registrations) S.registrations = registrations;
    shell();
    if (S.view === 'notifications') renderNotifications();
    else if (materialShowcase) {
      S.showcaseItems = pageData.items;
      S.showcaseCursor = pageData.nextCursor;
      renderShowcase();
    } else if (mineMonth) {
      S.monthEvents = pageData.events;
      S.monthTruncated = pageData.truncated;
      renderMonth();
    } else if (S.view === 'materials') {
      S.materials = pageData;
      renderMaterials();
    } else if (S.view === 'task' && id) {
      S.detail = pageData;
      renderDetail();
    } else if (S.view === 'review') {
      S.reviews = pageData;
      renderReviews();
    } else if (S.view === 'team') {
      [S.stats, S.registrations, S.operations, S.handoverOutbox] = pageData;
      renderTeam();
    } else if (S.view === 'account') {
      [S.notificationPreferences, S.handoverInbox] = pageData;
      renderAccount();
    } else {
      const [page, dashboard] = pageData;
      S.tasks = page.items;
      S.taskTotal = page.total;
      S.taskNextCursor = page.nextCursor;
      S.taskDashboard = dashboard;
      S.taskPaging = true;
      renderList();
    }
    const restore = () => {
      if (seq !== routeSequence) return;
      const submissionIndex = focus.indexOf('submission'),
        claimIndex = focus.indexOf('claim');
      const focusId =
        S.view === 'materials' && id && !materialShowcase
          ? 'material-' + id
          : submissionIndex >= 0
            ? 'submission-' + focus[submissionIndex + 1]
            : claimIndex >= 0
              ? 'claim-' + focus[claimIndex + 1]
              : '';
      const target = focusId ? document.getElementById?.(focusId) : null;
      if (target) {
        if (target.tagName === 'DETAILS') target.open = true;
        target.scrollIntoView({ block: 'center' });
        target.focus({ preventScroll: true });
      } else
        window.scrollTo?.(
          0,
          lists.includes(S.view) && !mineMonth ? S.listStates[listStateKey()]?.scroll || 0 : 0,
        );
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    else restore();
  } catch (error) {
    if (error.name === 'AbortError') return;
    if (seq === routeSequence && S.me)
      $('#main').innerHTML =
        `<div class="empty"><p>${esc(error.message)}</p><button data-action="reload">重新加载</button></div>`;
  } finally {
    if (routeController === controller) routeController = null;
  }
}
