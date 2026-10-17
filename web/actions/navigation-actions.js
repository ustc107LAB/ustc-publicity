import { S } from '../state.js';
import { esc } from '../ui.js';
import { navigate, rememberList } from '../router.js';
import { renderReviews } from '../views/reviews.js';
import { showAbout } from '../views/about.js';
import { showSemesterPicker, downloadSemesterReport } from '../views/semester-report.js';
import { currentMonthStart, shiftMonth, downloadMonthWorkbook } from '../views/month.js';
import { modal } from './shared.js';
import { startOnboarding } from '../onboarding.js';
import { closeDialog } from '../drafts.js';

const navigationActions = new Set([
  'about',
  'onboarding',
  'nav',
  'reload',
  'semester-report',
  'semester-download',
  'month-shift',
  'month-today',
  'semester-print',
  'month-export',
  'mobile-more',
  'metric',
  'clear-task-filter',
  'review-task',
  'review-clear',
  'team-range-clear',
  'choose-my-work',
  'focus-slots',
]);

export async function handleNavigationAction(action, button) {
  if (!navigationActions.has(action)) return false;
  await performNavigationAction(action, button);
  return true;
}

function showMoreMenu() {
  const manager = ['minister', 'vice_minister'].includes(S.me.accessRole);
  const items = [
    ['materials', '工作资料'],
    ...(manager
      ? [
          ['review', '成果审核'],
          ['managed', '我负责的任务'],
        ]
      : []),
    ...(S.me.accessRole === 'minister' ? [['team', '成员与账号']] : []),
    ['account', '个人信息'],
  ];
  const buttons = items.map(
    ([view, label]) => `<button data-action="nav" data-view="${view}">${label}</button>`,
  );
  if (S.config.assistantEnabled)
    buttons.splice(buttons.length - 1, 0, '<button data-action="assistant-open">问问小宣</button>');
  buttons.push('<button data-action="onboarding">新手引导</button>');
  modal('更多功能', `<div class="more-menu">${buttons.join('')}</div>`);
}

async function performNavigationAction(action, button) {
  if (action === 'onboarding') {
    if (closeDialog()) startOnboarding({ trigger: button });
    return;
  }
  if (action === 'about') {
    showAbout();
    return;
  }
  if (action === 'nav') {
    if (button.dataset.view === 'review') S.reviewTask = null;
    rememberList();
    if (location.hash === '#' + button.dataset.view) await navigate();
    else location.hash = button.dataset.view;
    return;
  }
  if (action === 'reload') {
    await navigate();
    return;
  }
  if (action === 'semester-report') {
    showSemesterPicker();
    return;
  }
  if (action === 'semester-download') {
    if (!S.semesterReport) throw Error('请先生成学期报告');
    downloadSemesterReport(S.semesterReport);
    return;
  }
  if (action === 'month-shift' || action === 'month-today') {
    S.monthStart =
      action === 'month-today'
        ? currentMonthStart()
        : shiftMonth(S.monthStart || currentMonthStart(), Number(button.dataset.months));
    await navigate();
    return;
  }
  if (action === 'semester-print') {
    if (!S.semesterReport) throw Error('请先生成学期报告');
    window.print();
    return;
  }
  if (action === 'month-export') {
    await downloadMonthWorkbook();
    return;
  }
  if (action === 'mobile-more') {
    showMoreMenu();
    return;
  }
  if (action === 'metric') {
    if (button.dataset.view === 'review') S.reviewTask = null;
    rememberList();
    S.nextListState = {
      view: button.dataset.view,
      filter: button.dataset.filter,
      query: '',
      scroll: 0,
    };
    if (location.hash === '#' + button.dataset.view) await navigate();
    else location.hash = button.dataset.view;
    return;
  }
  if (action === 'clear-task-filter') {
    S.filter = '全部';
    S.query = '';
    S.nextListState = { view: S.view, filter: '全部', query: '', scroll: 0 };
    await navigate();
    return;
  }
  if (action === 'review-task') {
    S.reviewTask = button.dataset.id;
    location.hash = 'review';
    return;
  }
  if (action === 'review-clear') {
    S.reviewTask = null;
    renderReviews();
    return;
  }
  if (action === 'team-range-clear') {
    S.teamRange = null;
    await navigate();
    return;
  }
  if (action === 'choose-my-work') {
    const claims = S.detail.slots.flatMap((slot) =>
      slot.claims
        .filter(
          (claim) => claim.user_id === S.me.id && ['active', 'revision'].includes(claim.status),
        )
        .map((claim) => ({ ...claim, slot: slot.name })),
    );
    modal(
      '选择要提交的岗位',
      `<div class="more-menu">${claims.map((claim) => `<button data-action="submit" data-id="${claim.id}">${esc(claim.slot)} · ${claim.status === 'revision' ? '修改并重交' : '提交成果'}</button>`).join('')}</div>`,
    );
    return;
  }
  if (action === 'focus-slots') {
    document.getElementById('task-slots')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
}
