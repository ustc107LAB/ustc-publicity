import { S } from '../state.js';
import { esc, fmt } from '../ui.js';
import { api, download } from '../api.js';
import { formEnd, modal, uploadOptions } from './shared.js';

function selectInvite(control, text) {
  if (!control) return;
  control.value = text;
  control.focus?.({ preventScroll: true });
  control.select?.();
  control.setSelectionRange?.(0, text.length);
}

function legacyCopyInvite(text, control) {
  const temporary = !control,
    input = control || document.createElement('textarea');
  if (temporary) {
    input.setAttribute('readonly', '');
    input.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(input);
  }
  selectInvite(input, text);
  let wroteClipboardData = false;
  const onCopy = (event) => {
    if (!event.clipboardData?.setData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    wroteClipboardData = true;
  };
  document.addEventListener?.('copy', onCopy);
  let executed = false;
  try {
    executed = document.execCommand?.('copy') === true;
  } finally {
    document.removeEventListener?.('copy', onCopy);
    if (temporary) input.remove();
  }
  return executed && wroteClipboardData;
}

export async function copyInvite(text, control) {
  try {
    if (globalThis.isSecureContext !== false && globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(text);
      return 'clipboard';
    }
  } catch {
    // A visible, selectable control remains available for the synchronous fallback.
  }
  if (legacyCopyInvite(text, control)) return 'legacy';
  selectInvite(control, text);
  throw Error('自动复制被浏览器拦截，邀请码已选中；电脑请按 Ctrl+C，手机请长按复制');
}

export async function handleAccountAction(action, button) {
  if (action === 'restore-drill-record') {
    modal(
      '记录恢复演练',
      `<form data-form="restore-drill"><p class="muted">仅在隔离环境用完整备份恢复并核对数据库、附件和登录后记录结果。这条记录只说明人工演练已完成。</p><label>验证结果<textarea name="note" maxlength="200" required placeholder="例如：恢复后抽查账号、任务和 3 份附件均可读取"></textarea></label>${formEnd('保存演练记录')}</form>`,
    );
    return true;
  }
  if (action === 'handover-start') {
    const preview = await api('/api/handover/preview');
    if (!preview.targets.length) throw Error('还没有可接收任务的部长或副部长');
    modal(
      '发起换届交接',
      `<form data-form="handover-propose"><p class="muted">勾选要交接的任务。接收人确认前，任务和职务不会变化。</p><label>接收人<select name="targetId">${preview.targets.map((target) => `<option value="${esc(target.id)}">${esc(target.nickname || target.name)} · ${target.accessRole === 'minister' ? '部长' : '副部长'}</option>`).join('')}</select></label><div class="handover-task-list">${preview.tasks.map((task) => `<label class="check"><input type="checkbox" name="taskIds" value="${esc(task.id)}" checked>${esc(task.title)} · ${task.activeClaims} 项在手 · ${task.pendingReviews} 项待审</label>`).join('') || '<p class="muted">当前没有负责的进行中任务。</p>'}</div><label class="check"><input type="checkbox" name="transferRole" value="1">同时交接部长职务（须包含全部进行中任务，接收人须为副部长）</label><h3>待维护工作资料（${preview.materials}）</h3><ul>${preview.materialItems.map((item) => `<li><a href="#materials/${esc(item.id)}">${esc(item.title)}</a> · ${item.category === 'requirement' ? '工作要求' : '示例资料'} · 更新于 ${fmt(item.updatedAt)}</li>`).join('') || '<li>暂无本人创建的工作资料</li>'}</ul>${preview.materials > preview.materialItems.length ? '<p class="small">仅显示最近 50 条，完整清单可在工作资料中查看。</p>' : ''}<p class="small">工作资料和署名仍保留，接收部长可继续维护。</p>${formEnd('发送交接邀请')}</form>`,
      true,
    );
    return true;
  }
  if (action === 'handover-accept' || action === 'handover-reject') {
    const proposal = (S.handoverInbox || []).find((item) => item.id === button.dataset.id);
    if (!proposal) throw Error('交接邀请已变化，请刷新');
    modal(
      action === 'handover-accept' ? '确认接收交接' : '拒绝交接邀请',
      `<form data-form="handover-response" data-id="${esc(proposal.id)}" data-decision="${action === 'handover-accept' ? 'accept' : 'reject'}"><p>来自 ${esc(proposal.sourceNickname || proposal.sourceName)}：${proposal.tasks.length} 项任务${proposal.transferRole ? '及部长职务' : ''}</p><ul>${proposal.tasks.map((task) => `<li>${esc(task.title)}</li>`).join('')}</ul><p class="small">确认时会再次检查任务和双方职务；若期间发生变化，需要重新发起。</p>${formEnd(action === 'handover-accept' ? '确认接收' : '确认拒绝')}</form>`,
    );
    return true;
  }
  if (action === 'handover-cancel') {
    await api(
      `/api/handover/proposals/${encodeURIComponent(button.dataset.id)}/cancel`,
      'POST',
      {},
    );
    S.handoverOutbox = (S.handoverOutbox || []).filter((item) => item.id !== button.dataset.id);
    button.closest('p')?.remove();
    return true;
  }
  if (action === 'backup') {
    await download('/api/admin/backups/latest', '宣传部协作台-完整备份.zip');
    return true;
  }
  if (action === 'registration-review') {
    const user = (S.registrations || []).find((item) => item.id === button.dataset.id);
    if (!user) return true;
    modal(
      '审核注册申请',
      `<form data-form="registration-review" data-id="${esc(user.id)}"><p><strong>${esc(user.nickname || user.name)}</strong> · ${esc(user.studentId)}</p><p class="muted">姓名：${esc(user.name)} · 申请职务：${esc(user.position)} · 提交于：${fmt(user.createdAt)}</p><label>审核结果<select name="decision"><option value="approved">通过申请</option><option value="rejected">退回申请</option></select></label><label>通过后的职务<select name="accessRole"><option value="staff">干事</option><option value="vice_minister">副部长</option></select></label><label>审核意见<textarea name="note" maxlength="1000" placeholder="退回时请说明原因"></textarea></label>${formEnd('提交审核结果')}</form>`,
    );
    return true;
  }
  if (action === 'change-access-role') {
    const member = (S.stats || []).find((item) => item.id === button.dataset.id);
    if (!member) throw Error('成员信息已过期，请刷新后重试');
    modal(
      '调整部门职务',
      `<form data-form="access-role" data-id="${esc(member.id)}"><p class="muted">${esc(member.nickname || member.name)} · ${esc(member.studentId || '')}</p><label>职务<select name="accessRole"><option value="staff" ${member.accessRole === 'staff' ? 'selected' : ''}>干事</option><option value="vice_minister" ${member.accessRole === 'vice_minister' ? 'selected' : ''}>副部长</option></select></label><div class="notice">降职后保留原任务负责人，请部长安排进行中任务交接。</div>${formEnd('保存职务')}</form>`,
    );
    return true;
  }
  if (action === 'reset-password') {
    modal(
      '重置成员密码',
      `<form data-form="reset-password" data-id="${esc(button.dataset.id)}"><p class="muted">重置后，该成员的其他登录会话会立即失效。</p><label>新密码<input name="newPassword" type="password" minlength="10" maxlength="128" required autocomplete="new-password"></label><label>确认新密码<input name="newPasswordConfirm" type="password" minlength="10" maxlength="128" required autocomplete="new-password"></label>${formEnd('确认重置')}</form>`,
    );
    return true;
  }
  if (action === 'delete-user') {
    modal(
      '停用成员账号',
      `<form data-form="delete-user" data-id="${esc(button.dataset.id)}"><div class="notice">账号会被停用并退出所有会话，历史任务、提交和审核记录暂时保留。若成员仍有进行中、待审核或退回修改的岗位，须先完成、退出、取消或撤回相关任务。停用后保留原任务负责人，请部长安排进行中任务交接；停用后可再永久删除全部个人记录。</div>${formEnd('确认停用账号')}</form>`,
    );
    return true;
  }
  if (action === 'purge-user') {
    const member = (S.stats || []).find((item) => item.id === button.dataset.id);
    if (!member) throw Error('成员信息已过期，请刷新后重试');
    modal(
      '永久删除成员记录',
      `<form data-form="purge-user" data-id="${esc(member.id)}"><div class="notice">此操作不可恢复：账号、认领、成果、审核、通知和个人操作记录会被永久删除，学号将可重新注册。该成员发布的公共任务、工作资料和仍被使用的附件会转交给当前部长；受删除审核记录影响的成果将重新进入待审核。</div><p><strong>${esc(member.nickname || member.name)}</strong> · ${esc(member.studentId || '')}</p><label>输入“永久删除”确认<input name="confirmation" required autocomplete="off" placeholder="永久删除"></label>${formEnd('永久删除全部记录')}</form>`,
    );
    return true;
  }
  if (action === 'password') {
    modal(
      '修改密码',
      `<form data-form="password"><label>原密码<input type="password" name="oldPassword" autocomplete="current-password" minlength="10" maxlength="128" required></label><label>新密码<input type="password" name="newPassword" autocomplete="new-password" minlength="10" maxlength="128" required></label><label>确认新密码<input type="password" name="newPasswordConfirm" autocomplete="new-password" minlength="10" maxlength="128" required></label><p class="muted">修改后会退出其他设备上的登录。</p>${formEnd('更新密码')}</form>`,
    );
    return true;
  }
  if (action === 'invite') {
    const result = await api('/api/invite');
    modal(
      '邀请部门成员',
      `<p class="muted">将邀请码私下告知一位成员。该码成功注册一次后会立即失效并自动更换。</p><label>当前邀请码<input id="invite-code" class="invite-code" data-action="select-invite" value="${esc(result.inviteCode)}" readonly spellcheck="false" aria-describedby="invite-copy-help"></label><p id="invite-copy-help" class="small">若浏览器限制自动复制，点击输入框全选后手动复制。</p><button data-action="copy-invite" data-code="${esc(result.inviteCode)}">复制邀请码</button>`,
    );
    return true;
  }
  if (action === 'select-invite') {
    selectInvite(button, button.value);
    return true;
  }
  if (action === 'copy-invite') {
    await copyInvite(button.dataset.code, document.querySelector('#invite-code'));
    return true;
  }
  return false;
}

export async function submitAccountForm(type, form, data) {
  if (type === 'restore-drill') {
    const result = await api('/api/admin/operations/restore-drill', 'POST', { note: data.note });
    return { result, message: '演练记录已保存' };
  }
  if (type === 'handover-propose') {
    const result = await api('/api/handover/proposals', 'POST', {
      targetId: data.targetId,
      taskIds: [...form.querySelectorAll('input[name="taskIds"]:checked')].map(
        (field) => field.value,
      ),
      transferRole: data.transferRole === '1',
    });
    return { result, message: '交接邀请已发送' };
  }
  if (type === 'handover-response') {
    const result = await api(
      `/api/handover/proposals/${encodeURIComponent(form.dataset.id)}/${form.dataset.decision}`,
      'POST',
      {},
    );
    S.me = await api('/api/me');
    return { result, message: form.dataset.decision === 'accept' ? '交接已完成' : '已拒绝交接' };
  }
  if (type === 'notification-preferences') {
    const result = await api('/api/notifications/preferences', 'PUT', {
      deadlineMode: data.deadlineMode,
      dailyDigest: data.dailyDigest === '1',
      quietStart: data.quietStart || '',
      quietEnd: data.quietEnd || '',
    });
    S.notificationPreferences = result;
    return { result, message: '提醒设置已保存' };
  }
  if (type === 'profile') {
    const avatar = form.querySelector('input[name="avatar"]')?.files?.[0];
    let payload = { nickname: data.nickname };
    if (avatar?.size) {
      if (avatar.size > 2 * 1024 * 1024) throw Error('头像不能超过 2 MiB');
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(avatar.type))
        throw Error('头像仅支持 PNG、JPG/JPEG 或 WEBP 图片');
      payload = new FormData();
      payload.append('nickname', data.nickname);
      payload.append('avatar', avatar, avatar.name);
    }
    const result = await api(
      '/api/profile',
      'PUT',
      payload,
      payload instanceof FormData ? uploadOptions(form) : undefined,
    );
    S.me = result.user;
    return { result, message: '个人资料已更新' };
  }
  if (type === 'password') {
    const result = await api('/api/web/password', 'POST', data);
    return { result, message: '密码已更新' };
  }
  if (type === 'export') {
    const { from, to } = data;
    if (!from || !to) throw Error('请选择开始和结束日期');
    await download(
      '/api/exports/work-records?from=' +
        encodeURIComponent(from) +
        '&to=' +
        encodeURIComponent(to),
      `宣传部工作记录-${from}-${to}.xlsx`,
    );
    return { message: 'Excel 已开始下载' };
  }
  const routes = {
    'registration-review': '/api/admin/registrations/' + form.dataset.id + '/review',
    'reset-password': '/api/admin/users/' + form.dataset.id + '/reset-password',
    'delete-user': '/api/admin/users/' + form.dataset.id + '/delete',
    'purge-user': '/api/admin/users/' + form.dataset.id + '/purge',
    'access-role': '/api/admin/users/' + form.dataset.id + '/access-role',
  };
  if (!routes[type]) return null;
  const result = await api(routes[type], 'POST', type === 'delete-user' ? {} : data);
  const messages = {
    'registration-review': '注册申请已处理',
    'reset-password': '成员密码已重置',
    'delete-user': '成员账号已停用',
    'purge-user': result.reopenedClaims
      ? `成员记录已永久删除，${result.reopenedClaims} 项成果需要重新审核`
      : '成员账号及个人记录已永久删除',
    'access-role': '部门职务已调整',
  };
  return { result, message: messages[type] };
}
