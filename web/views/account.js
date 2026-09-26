import { S } from '../state.js';
import { $, avatar, esc, isMinister, roleLabel } from '../ui.js';
function renderAccount() {
  const user = S.me;
  $('#main').innerHTML =
    `<div class="page-heading"><div class="eyebrow">PERSONAL PROFILE</div><h1>个人信息</h1><p class="muted">管理你的展示资料、登录密码和当前会话。</p></div><section class="card profile-card"><form data-form="profile"><div class="profile-layout"><div class="profile-avatar-panel"><div class="profile-avatar-frame">${avatar(user, 'profile-avatar')}</div><label class="avatar-picker">更换头像<input name="avatar" type="file" accept="image/png,image/jpeg,image/webp"></label><p class="small">支持 PNG、JPG/JPEG、WEBP，最大 2 MiB。</p></div><div class="profile-fields"><label>显示昵称<input name="nickname" maxlength="24" required value="${esc(user.nickname || user.name)}"></label><div class="profile-readonly"><div><span>姓名</span><strong>${esc(user.name)}</strong></div><div><span>部门职务</span><strong>${esc(roleLabel(user))}</strong></div><div><span>学号</span><strong>${esc(user.studentId || '旧账号')}</strong></div></div></div></div><div class="form-error" role="alert"></div><div class="actions profile-actions"><button class="primary" type="submit">保存个人资料</button></div></form></section><section class="card account-section"><div><span class="section-kicker">SECURITY</span><h2>密码与登录</h2><p class="muted">修改密码时需要验证原密码；成功后，其他设备的登录会话会立即失效。</p></div><button data-action="password">修改密码</button></section>${isMinister(user) && !S.config.demo ? '<section class="card account-section"><div><span class="section-kicker">INVITATION</span><h2>部门邀请码</h2><p class="muted">邀请码仅限私下发给一位成员，成功使用一次后会自动更换。</p></div><button data-action="invite">查看邀请码</button></section>' : ''}<section class="card account-section account-signout"><div><span class="section-kicker">SESSION</span><h2>退出登录</h2><p class="muted">退出后需要使用账号密码重新进入协作台。</p></div><button class="danger" data-action="logout">退出登录</button></section>`;
  const preferences = S.notificationPreferences || { deadlineMode: 'all', dailyDigest: 0 };
  const reminderCard = `<section class="card account-section account-reminders"><div><span class="section-kicker">REMINDERS</span><h2>提醒设置</h2><p class="muted">设置当前账号的站内提醒。</p></div><form data-form="notification-preferences"><label>截止提醒<select name="deadlineMode"><option value="all" ${preferences.deadlineMode === 'all' ? 'selected' : ''}>提前 48 小时和 24 小时</option><option value="day" ${preferences.deadlineMode === 'day' ? 'selected' : ''}>仅提前 24 小时</option><option value="off" ${preferences.deadlineMode === 'off' ? 'selected' : ''}>关闭截止提醒</option></select></label><label class="check"><input type="checkbox" name="dailyDigest" value="1" ${preferences.dailyDigest ? 'checked' : ''}>每天一条在手工作摘要</label><div class="form-error" role="alert"></div><button type="submit">保存提醒设置</button></form></section>`;
  const inboxCard = S.handoverInbox?.length
    ? `<section class="card"><h2>待接收交接</h2>${S.handoverInbox.map((proposal) => `<article class="task-comment"><p><strong>${esc(proposal.sourceNickname || proposal.sourceName)}</strong> 邀请你接收 ${proposal.tasks.length} 项任务${proposal.transferRole ? '及部长职务' : ''}</p><p class="small">${proposal.tasks.map((task) => esc(task.title)).join('、') || '仅交接职务'}</p><div class="actions"><button class="primary" data-action="handover-accept" data-id="${esc(proposal.id)}">查看并接收</button><button data-action="handover-reject" data-id="${esc(proposal.id)}">拒绝</button></div></article>`).join('')}</section>`
    : '';
  const main = $('#main');
  main.innerHTML = main.innerHTML.replace(
    '<section class="card account-section account-signout">',
    reminderCard + inboxCard + '<section class="card account-section account-signout">',
  );
}

export { renderAccount };
