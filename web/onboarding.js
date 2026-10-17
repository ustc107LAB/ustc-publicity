import { S } from './state.js';
import { esc, notify } from './ui.js';
import { onboardingSteps } from './onboarding-steps.js';
import { mobileTour, visibleTarget, positionOnboarding } from './onboarding-position.js';
export { onboardingSteps } from './onboarding-steps.js';

const seenThisSession = new Set();
let active = null;
let restoring = null;
export const onboardingKey = (userId) => 'publicity:onboarding:v1:' + encodeURIComponent(userId);
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const routeFields = [
  'filter',
  'query',
  'listReturn',
  'listStates',
  'nextListState',
  'monthStart',
  'showcaseQuery',
  'showcaseSemester',
  'showcaseFeatured',
  'showcaseCategory',
  'showcaseActivity',
  'showcaseTag',
  'showcaseFavorites',
  'notificationFilter',
  'materialQuery',
  'materialAudience',
  'reviewTask',
];

function hasSeen(userId) {
  if (seenThisSession.has(userId)) return true;
  try {
    return localStorage.getItem(onboardingKey(userId)) === 'done';
  } catch {
    return false;
  }
}
function current(tour) {
  return tour.steps.find((step) => step.id === tour.stepId);
}
function visibleSteps(tour) {
  return tour.steps.filter((step) => !step.mobileOnly || mobileTour());
}
function closeMenu(tour) {
  if (!tour.menu) return;
  document.body.append(tour.root);
  tour.menu.close();
  tour.menu = null;
}
async function go(tour, route) {
  closeMenu(tour);
  history.replaceState(null, '', '#' + route);
  const { navigate } = await import('./router.js');
  if (active !== tour) return;
  await navigate();
  await frame();
  await frame();
}
async function openMore(tour) {
  if (tour.menu?.open) return;
  const { handleNavigationAction } = await import('./actions/navigation-actions.js');
  if (active !== tour) return;
  await handleNavigationAction('mobile-more');
  if (active !== tour) return;
  tour.menu = document.querySelector('#dialog');
  tour.menu.append(tour.root);
}

function selectorFor(tour, step) {
  if (step.id === 'task') {
    const available = S.tasks.find(
      (task) => task.capacity > task.filled && !task.overdue && !task.complete,
    );
    if (available) return `#cards [data-action="task"][data-id="${CSS.escape(available.id)}"]`;
  }
  if (step.selector !== 'my-task') return step.selector;
  const task = S.tasks.find((item) =>
    item.mine.some((claim) => ['active', 'revision'].includes(claim.status)),
  );
  return task ? `#cards [data-action="task"][data-id="${CSS.escape(task.id)}"]` : null;
}

function render(tour, step) {
  const steps = visibleSteps(tour),
    index = steps.findIndex((item) => item.id === step.id);
  const last = index === steps.length - 1;
  const card = tour.root.querySelector('.onboarding-card');
  card.innerHTML = `<div class="onboarding-top"><span>新手引导 · 跟着点</span><span class="onboarding-count">${index + 1} / ${steps.length}</span><button type="button" data-tour="skip">跳过 ×</button></div><p class="onboarding-location">${step.input ? '可以在高亮输入框试一试' : tour.missing ? '当前页面说明' : last ? '已找到重播入口' : '点击高亮位置继续'}</p><h2 id="onboarding-title" tabindex="-1">${esc(step.title)}</h2><p id="onboarding-description">${esc(tour.missing && step.empty ? step.empty : step.description)}</p>${step.hint ? `<p class="onboarding-tip">${esc(step.hint)}</p>` : ''}<footer class="onboarding-footer"><button type="button" data-tour="previous" ${index ? '' : 'disabled'}>上一步</button><button type="button" class="primary" data-tour="next">${esc(step.next || (last ? '完成引导' : '下一步 →'))}</button></footer>`;
  tour.root.dataset.step = step.id;
  tour.root.dataset.ready = 'true';
  card.removeAttribute('aria-busy');
  positionOnboarding(tour.root, tour.target);
  card.querySelector('h2').focus({ preventScroll: true });
}

async function showStep(tour, stepId) {
  if (active !== tour || S.me?.id !== tour.userId) return;
  const seq = ++tour.sequence;
  tour.target?.removeAttribute('data-onboarding-target');
  tour.stepId = stepId;
  tour.root.dataset.ready = 'false';
  tour.root.querySelector('.onboarding-card').setAttribute('aria-busy', 'true');
  tour.root
    .querySelectorAll('[data-tour="next"], [data-tour="previous"]')
    .forEach((button) => (button.disabled = true));
  const step = current(tour);
  let route = step.route;
  if (route === 'selected-task') route = tour.taskId ? 'task/' + tour.taskId : 'all';
  if (route === 'owned-task') route = tour.ownedTaskId ? 'task/' + tour.ownedTaskId : 'mine';
  if (route) {
    if (['all', 'mine'].includes(route))
      S.nextListState = { view: route, filter: '全部', query: '', scroll: 0 };
    await go(tour, route);
  } else if (!document.querySelector('.layout')) await go(tour, 'all');
  if (active !== tour || seq !== tour.sequence) return;
  if (step.menu && mobileTour()) await openMore(tour);
  else closeMenu(tour);
  if (active !== tour || seq !== tour.sequence) return;
  const target = visibleTarget(selectorFor(tour, step));
  tour.missing = !target;
  tour.target = target || visibleTarget(step.fallback) || document.querySelector('#main');
  tour.target?.setAttribute('data-onboarding-target', '');
  tour.root.dataset.missing = String(tour.missing);
  tour.target?.scrollIntoView({ block: 'center', behavior: 'instant' });
  await frame();
  if (active !== tour || seq !== tour.sequence) return;
  render(tour, step);
}

async function advance(tour, direction) {
  if (active !== tour || tour.root.dataset.ready !== 'true') return;
  tour.root.dataset.ready = 'false';
  const step = current(tour),
    steps = visibleSteps(tour);
  const index = steps.findIndex((item) => item.id === step.id);
  if (direction > 0) {
    if (step.action === 'task')
      tour.taskId = tour.target?.dataset.action === 'task' ? tour.target.dataset.id : null;
    if (step.action === 'my-task')
      tour.ownedTaskId = tour.target?.dataset.action === 'task' ? tour.target.dataset.id : null;
    if (step.action === 'more') await openMore(tour);
    if (index === steps.length - 1) return stopOnboarding(true);
  }
  await showStep(tour, steps[Math.max(0, index + direction)].id);
}

function captureControls() {
  return [...document.querySelectorAll('#main input, #main textarea, #main select')].map(
    (field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
      value: field.value,
      checked: field.checked,
      files: field.files,
    }),
  );
}
async function restore(tour) {
  const { navigate } = await import('./router.js');
  if (S.me?.id !== tour.userId || active) return;
  Object.assign(S, tour.savedState);
  const originalView = tour.hash.slice(1).split('/')[0];
  if (['all', 'mine', 'managed', 'review'].includes(originalView) && tour.hash !== '#mine/month')
    S.nextListState = {
      view: originalView,
      filter: tour.savedState.filter,
      query: tour.savedState.query,
      scroll: tour.scroll,
    };
  S.view = '';
  history.replaceState(null, '', tour.hash);
  await navigate();
  if (S.me?.id !== tour.userId || active) return;
  for (const saved of tour.controls) {
    const field = [...document.querySelectorAll('#main input, #main textarea, #main select')].find(
      (item) =>
        saved.id ? item.id === saved.id : item.name === saved.name && item.type === saved.type,
    );
    if (!field) continue;
    if (saved.type === 'file') {
      if (saved.files?.length) field.files = saved.files;
    } else field.value = saved.value;
    field.checked = saved.checked;
  }
  await frame();
  window.scrollTo(0, tour.scroll);
  const target = tour.previousFocus?.isConnected
    ? tour.previousFocus
    : visibleTarget(tour.focusSelector) ||
      visibleTarget('[data-action="mobile-more"], .profile-trigger');
  target?.focus({ preventScroll: true });
}

export function stopOnboarding(remember = false) {
  if (!active) return;
  const tour = active;
  active = null;
  tour.abort.abort();
  tour.observer?.disconnect();
  tour.target?.removeAttribute('data-onboarding-target');
  closeMenu(tour);
  tour.root.remove();
  if (remember) {
    seenThisSession.add(tour.userId);
    try {
      localStorage.setItem(onboardingKey(tour.userId), 'done');
    } catch {
      /* Session fallback. */
    }
  }
  if (S.me?.id === tour.userId) {
    restoring = restore(tour)
      .catch(() => notify('引导已结束，请重新打开原页面。'))
      .finally(() => {
        restoring = null;
      });
    return restoring;
  }
}

export function startOnboarding({ automatic = false, trigger } = {}) {
  const user = S.me;
  if (
    !user ||
    active ||
    restoring ||
    (automatic && hasSeen(user.id)) ||
    document.querySelector('#dialog[open]')
  )
    return false;
  if ([...document.querySelectorAll('form')].some((form) => form._controller)) {
    if (!automatic) notify('请等待当前保存完成后，再播放引导。');
    return false;
  }
  const root = document.createElement('div');
  root.id = 'onboarding';
  root.className = 'onboarding';
  root.innerHTML =
    '<div class="onboarding-shade" data-shade="top"></div><div class="onboarding-shade" data-shade="left"></div><div class="onboarding-shade" data-shade="right"></div><div class="onboarding-shade" data-shade="bottom"></div><div class="onboarding-spotlight" aria-hidden="true"></div><section class="onboarding-card" role="dialog" aria-modal="false" aria-labelledby="onboarding-title" aria-describedby="onboarding-description"><h2 id="onboarding-title" tabindex="-1">正在定位入口…</h2><button data-tour="skip">跳过引导</button></section>';
  const savedState = Object.fromEntries(routeFields.map((key) => [key, structuredClone(S[key])]));
  const tour = (active = {
    root,
    userId: user.id,
    steps: onboardingSteps(user, S.config),
    stepId: 'hall',
    sequence: 0,
    abort: new AbortController(),
    savedState,
    controls: captureControls(),
    hash: location.hash || '#all',
    scroll: scrollY,
    previousFocus: trigger || document.activeElement,
    focusSelector: trigger?.closest('.more-menu')
      ? '[data-action="mobile-more"]'
      : trigger?.closest('#main')
        ? '#main [data-action="onboarding"]'
        : '.onboarding-entry',
  });
  document.body.append(root);
  const options = { capture: true, signal: tour.abort.signal };
  document.addEventListener(
    'click',
    (event) => {
      if (active !== tour) return;
      if (root.contains(event.target)) {
        const action = event.target.closest('[data-tour]')?.dataset.tour;
        if (action) {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (action === 'skip') stopOnboarding(true);
          else advance(tour, action === 'previous' ? -1 : 1).catch(() => stopOnboarding());
        }
        return;
      }
      if (current(tour).input && tour.target?.contains(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (tour.target?.contains(event.target)) advance(tour, 1).catch(() => stopOnboarding());
    },
    options,
  );
  document.addEventListener(
    'submit',
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    options,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        stopOnboarding(true);
      }
      if (event.key === 'Tab') {
        const controls = [...root.querySelectorAll('button:not(:disabled)')];
        if (tour.target?.matches('button, input, a, select')) controls.unshift(tour.target);
        const index = controls.indexOf(document.activeElement);
        event.preventDefault();
        const next =
          index < 0
            ? event.shiftKey
              ? controls.length - 1
              : 0
            : (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
        controls[next]?.focus();
      }
    },
    options,
  );
  const update = () => {
    if (active !== tour || root.dataset.ready !== 'true') return;
    const step = current(tour);
    const nextTarget =
      visibleTarget(selectorFor(tour, step)) ||
      visibleTarget(step.fallback) ||
      document.querySelector('#main');
    if (nextTarget !== tour.target) {
      tour.target?.removeAttribute('data-onboarding-target');
      tour.target = nextTarget;
      tour.target?.setAttribute('data-onboarding-target', '');
    }
    positionOnboarding(root, tour.target);
  };
  tour.observer = new MutationObserver(update);
  tour.observer.observe(document.querySelector('#app'), { childList: true, subtree: true });
  window.addEventListener('scroll', update, { capture: true, signal: tour.abort.signal });
  window.addEventListener(
    'resize',
    () => {
      const step = current(tour);
      if (step.mobileOnly && !mobileTour()) {
        showStep(tour, tour.steps[tour.steps.indexOf(step) + 1].id).catch(() => stopOnboarding());
      } else if (step.menu && Boolean(tour.menu) !== mobileTour()) {
        showStep(tour, step.id).catch(() => stopOnboarding());
      } else {
        update();
        if (root.dataset.ready === 'true') render(tour, step);
      }
    },
    { signal: tour.abort.signal },
  );
  showStep(tour, 'hall').catch(() => stopOnboarding());
  return true;
}
