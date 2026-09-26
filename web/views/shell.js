import { S } from '../state.js';
import { $, avatar, isMinister, isTaskManager } from '../ui.js';

const icons = {
  all: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>',
  mine: '<path d="M12 7v5l3.5 2M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z"/>',
  week: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18M7 14h3M14 14h3M7 18h3"/>',
  materials:
    '<path d="M5 4.5h8.5a2.5 2.5 0 0 1 2.5 2.5v12H7a2 2 0 0 0-2 2V4.5ZM16 7h1.5A2.5 2.5 0 0 1 20 9.5V21a2 2 0 0 0-2-2h-2"/><path d="M8 9h5M8 12h5"/>',
  notifications: '<path d="M18 10a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 22h4"/>',
  review:
    '<path d="m5 12 4 4L19 6"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
  team: '<path d="M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM17 11a3.5 3.5 0 0 0 0-7M21 20v-1a4 4 0 0 0-2.8-3.8"/>',
  account: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  assistant:
    '<path d="M8 18h8M9 22h6M8 2h8l4 5v6l-4 5H8l-4-5V7l4-5Z"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/><path d="M9 14h6"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

function shell() {
  const nav = [
    ['all', 'all', '任务大厅'],
    ['mine', 'mine', '我的工作'],
    ['week', 'week', '周视图'],
    ['materials', 'materials', '工作资料'],
    ['showcase', 'materials', '成果库'],
    ['notifications', 'notifications', '通知'],
    ...(isTaskManager(S.me) ? [['review', 'review', '成果审核']] : []),
    ...(isMinister(S.me) ? [['team', 'team', '成员与账号']] : []),
  ];
  const mobileNav = `<nav class="mobile-bottom-nav" aria-label="手机主导航">${[
    ['all', '任务'],
    ['mine', '我的工作'],
    ['notifications', '通知'],
  ]
    .map(
      ([view, label]) =>
        `<button data-action="nav" data-view="${view}" ${S.view === view ? 'aria-current="page"' : ''}>${icon(view)}<span>${label}</span>${view === 'notifications' ? `<span class="nav-count" ${S.notificationUnread ? '' : 'hidden'}>${S.notificationUnread || 0}</span>` : ''}</button>`,
    )
    .join('')}<button data-action="mobile-more">${icon('account')}<span>更多</span></button></nav>`;
  $('#app').innerHTML =
    `<div class="layout"><aside class="sidebar"><div class="brand"><button type="button" class="brand-mark brand-trigger" data-action="about" aria-label="了解宣传部协作台" title="关于宣传部协作台">宣</button><div><div class="brand-name">宣传部协作台</div><div class="muted">把每一份付出留下来</div></div></div><nav class="nav" aria-label="主导航">${nav.map(([id, iconName, name]) => `<button data-action="nav" data-view="${id}" class="${S.view === id ? 'active' : ''}" ${S.view === id ? 'aria-current="page"' : ''} aria-label="${name}${id === 'notifications' && S.notificationUnread ? `，${S.notificationUnread} 条未读` : ''}"><span class="nav-icon">${icon(iconName)}</span><span class="nav-label">${name}</span>${id === 'notifications' ? `<span class="nav-count" ${S.notificationUnread ? '' : 'hidden'}>${S.notificationUnread || 0}</span>` : ''}</button>`).join('')}${S.config.assistantEnabled ? `<button class="assistant-nav" data-action="assistant-open" aria-label="问问小宣"><span class="nav-icon">${icon('assistant')}</span><span class="nav-label">问问小宣</span></button>` : ''}</nav><div class="side-bottom"><div class="muted">中国科学技术大学<br>网络空间安全学院学生会</div></div></aside><div><header class="topbar row"><div class="mobile-brand"><button type="button" class="brand-mark brand-trigger" data-action="about" aria-label="了解宣传部协作台">宣</button><strong>宣传部协作台</strong></div><span class="topbar-context">网络空间安全学院 <i></i> 学生会宣传部</span><button class="profile-trigger" data-action="nav" data-view="account" aria-label="打开个人信息" title="个人信息">${avatar(S.me)}</button></header><main id="main" class="content"></main></div></div>${mobileNav}`;
}

export { shell };
