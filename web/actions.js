import { S } from './state.js';
import { $, esc, notify } from './ui.js';
import { api } from './api.js';
import { navigate } from './router.js';
import { attachPastedImages, formEnd, modal } from './actions/shared.js';
import { renderAuth, renderPending } from './views/auth.js';
import { copyInvite, handleAccountAction, submitAccountForm } from './actions/account-actions.js';
import { handleMaterialAction, submitMaterialForm } from './actions/material-actions.js';
import { handleTaskAction, submitTaskForm, updateTaskCards } from './actions/task-actions.js';
import {
  handleAssistantAction,
  resetAssistant,
  submitAssistantForm,
} from './actions/assistant-actions.js';
import { startNotificationPolling, stopNotificationPolling } from './notification-polling.js';

function showAbout() {
  const name = esc(S.me?.nickname || S.me?.name || '创作者');
  modal(
    '关于宣传部协作台',
    `<section class="about-intro"><button type="button" class="about-pet-scene assistant-pet-button" data-action="assistant-open" aria-label="和小宣对话" ${S.config.assistantEnabled ? '' : 'disabled'}><span class="pet-spark pet-spark-one"></span><span class="pet-spark pet-spark-two"></span><span class="pet-orbit"></span><span class="pet"><span class="pet-antenna"></span><span class="pet-face"><i></i><i></i><b></b></span><span class="pet-cheek pet-cheek-left"></span><span class="pet-cheek pet-cheek-right"></span></span><span class="pet-shadow"></span></button><div class="about-copy"><p class="about-kicker">HELLO，${name}</p><h3>让每一份热情都有回响</h3><p>这里是中国科学技术大学网络空间安全学院学生会宣传部的协作空间：发现任务、清晰交接、沉淀完成的作品。</p><p class="about-pet-note">${S.config.assistantEnabled ? '小宣可以查询协作台信息，也能回答简单日常问题，点击它聊一聊吧。' : '小宣会在这里守候每一次灵感、认领和验收。'}</p>${S.config.assistantEnabled ? '<button type="button" class="primary assistant-about-button" data-action="assistant-open">问问小宣</button>' : ''}</div></section><section class="about-features" aria-label="协作台功能"><div><strong>清楚分工</strong><span>任务、岗位与进度一目了然</span></div><div><strong>安心交付</strong><span>成果审核后沉淀为共享作品</span></div><div><strong>持续协作</strong><span>资料、通知与记录都留在同一处</span></div></section><p class="about-footer">愿每一次认真完成，都能成为下一次创作的起点。</p>`,
    true,
  );
}

async function click(action, button) {
  if (action === 'auth') {
    S.auth = button.dataset.mode;
    renderAuth();
    return;
  }
  if (action === 'demo') {
    resetAssistant();
    const result = await api('/api/web/demo', 'POST', { account: button.dataset.account });
    S.me = result.user;
    location.hash = 'all';
    await navigate();
    startNotificationPolling();
    return;
  }
  if (action === 'about') {
    showAbout();
    return;
  }
  if (action === 'nav') {
    S.filter = '全部';
    S.query = '';
    if (location.hash === '#' + button.dataset.view) await navigate();
    else location.hash = button.dataset.view;
    return;
  }
  if (action === 'reload') {
    await navigate();
    return;
  }
  if (action === 'notifications-read-all') {
    await api('/api/notifications/read-all', 'POST', {});
    await navigate();
    return;
  }
  if (action === 'notification-read') {
    await api('/api/notifications/' + encodeURIComponent(button.dataset.id) + '/read', 'POST', {});
    await navigate();
    return;
  }
  if (action === 'notification-delete') {
    await api(
      '/api/notifications/' + encodeURIComponent(button.dataset.id) + '/delete',
      'POST',
      {},
    );
    notify('通知已删除');
    await navigate();
    return;
  }
  if (action === 'notifications-delete-read') {
    modal(
      '清空已读通知',
      '<form data-form="notifications-delete-read"><div class="notice">已读通知将被清空，未读通知会保留；该操作不可撤销。</div>' +
        formEnd('确认清空') +
        '</form>',
    );
    return;
  }
  if (action === 'notification-open') {
    await api('/api/notifications/' + encodeURIComponent(button.dataset.id) + '/read', 'POST', {});
    location.hash = 'task/' + button.dataset.task;
    return;
  }
  if (action === 'logout') {
    await api('/api/logout', 'POST', {});
    S.me = null;
    S.tasks = [];
    S.materials = [];
    S.detail = null;
    S.notifications = [];
    S.notificationUnread = 0;
    resetAssistant();
    stopNotificationPolling();
    location.hash = '';
    renderAuth();
    return;
  }
  if (action === 'close') {
    $('#dialog').close();
    return;
  }
  if (await handleAssistantAction(action, button)) return;
  if (await handleTaskAction(action, button)) return;
  if (handleMaterialAction(action, button)) return;
  if (await handleAccountAction(action, button)) {
    if (action === 'backup') notify('完整备份已开始下载，请妥善保存');
    if (action === 'copy-invite') notify('邀请码已复制');
  }
}

async function submitForm(form) {
  const button = form.querySelector('[type="submit"]');
  if (form.dataset.busy) return;
  form.dataset.busy = 'yes';
  button.disabled = true;
  form.querySelector('.form-error').textContent = '';
  const data = Object.fromEntries(new FormData(form)),
    type = form.dataset.form;
  try {
    if (type === 'auth') {
      const result = await api('/api/web/' + form.dataset.mode, 'POST', data);
      if (form.dataset.mode === 'register' && result.pending) {
        renderPending(result.user);
        return;
      }
      S.me = result.user;
      resetAssistant();
      S.config.setupRequired = false;
      location.hash = 'all';
      await navigate();
      startNotificationPolling();
      return;
    }
    if (type.startsWith('assistant')) {
      await submitAssistantForm(form, data);
      return;
    }
    if (type === 'notifications-delete-read') {
      const result = await api('/api/notifications/delete-read', 'POST', {});
      if ($('#dialog').open) $('#dialog').close();
      notify(result.deleted ? `已清空 ${result.deleted} 条已读通知` : '没有需要清空的已读通知');
      await navigate();
      return;
    }
    const outcome =
      (await submitTaskForm(type, form, data)) ||
      (await submitMaterialForm(type, form, data)) ||
      (await submitAccountForm(type, form, data));
    if (!outcome) throw Error('不支持的表单操作');
    if ($('#dialog').open) $('#dialog').close();
    notify(outcome.message || '已保存');
    if (type === 'create') location.hash = 'task/' + outcome.result.id;
    else if (type === 'edit' || type === 'assign' || type === 'withdraw-task') {
      // assign 接口返回的是认领 ID，任务 ID 取当前详情页。
      const taskId = type === 'assign' ? S.detail?.id : outcome.result?.id || form.dataset.id;
      const taskHash = '#task/' + taskId;
      if (location.hash === taskHash) await navigate();
      else location.hash = taskHash;
    } else await navigate();
  } catch (error) {
    form.querySelector('.form-error').textContent = error.message || '连接失败，请稍后重试';
  } finally {
    delete form.dataset.busy;
    button.disabled = false;
  }
}

export function registerEvents() {
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const action = button.dataset.action;
    button.disabled = true;
    try {
      await click(action, button);
    } catch (error) {
      notify(error.message || '操作失败，请重试');
    } finally {
      button.disabled = false;
    }
  });
  document.addEventListener('input', (event) => {
    if (event.target.id !== 'search') return;
    S.query = event.target.value;
    updateTaskCards();
  });
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!form.dataset.form) return;
    event.preventDefault();
    await submitForm(form);
  });
  document.addEventListener('paste', (event) => {
    const dialog = $('#dialog');
    if (!dialog?.open) return;
    const form = dialog.querySelector(
      'form[data-form="submit"], form[data-form="create"], form[data-form="edit"]',
    );
    if (form && attachPastedImages(form, event.clipboardData)) event.preventDefault();
  });
}

export { copyInvite };
