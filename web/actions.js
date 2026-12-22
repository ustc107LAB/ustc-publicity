import { S } from './state.js';
import { clearBrowserModel } from './browser-model.js';
import { $, notify } from './ui.js';
import { api } from './api.js';
import { navigate } from './router.js';
import {
  clearDraft,
  clearUserDrafts,
  saveDraft,
  closeDialog,
  registerDraftEvents,
} from './drafts.js';
import { renderTeam } from './views/team.js';
import { renderSemesterReport } from './views/semester-report.js';
import { renderMaterialResults } from './views/materials.js';
import { attachPastedImages, renderSelectedFiles, removeSelectedFile } from './actions/shared.js';
import { renderAuth, renderPending } from './views/auth.js';
import { copyInvite, handleAccountAction, submitAccountForm } from './actions/account-actions.js';
import { handleNotificationAction } from './actions/notification-actions.js';
import { handleNavigationAction } from './actions/navigation-actions.js';
import { handleMaterialAction, submitMaterialForm } from './actions/material-actions.js';
import {
  formatPublishedDate,
  parsePublishedDate,
  handleShowcaseAction,
  refreshShowcaseFilters,
  submitShowcaseForm,
} from './actions/showcase-actions.js';
import {
  handleTaskAction,
  submitTaskForm,
  updateTaskCards,
  continueReview,
} from './actions/task-actions.js';
import {
  addAssistantFiles,
  handleAssistantAction,
  resetAssistant,
  selectAssistantFiles,
  preserveAssistantQuestion,
  refreshAssistantTransport,
  submitAssistantForm,
} from './actions/assistant-actions.js';
import { startNotificationPolling, stopNotificationPolling } from './notification-polling.js';
import { startOnboarding } from './onboarding.js';
let taskSearchTimer = null;
let showcaseFilterTimer = null;
let searchComposing = false;

function scheduleShowcaseFilter(form) {
  clearTimeout(showcaseFilterTimer);
  showcaseFilterTimer = setTimeout(() => refreshShowcaseFilters(form), 300);
}

function scheduleTaskSearch(target) {
  S.query = target.value;
  if (S.taskPaging) {
    clearTimeout(taskSearchTimer);
    const position = target.selectionStart ?? target.value.length;
    const view = S.view;
    const hash = location.hash;
    const query = S.query;
    taskSearchTimer = setTimeout(async () => {
      if (
        searchComposing ||
        S.view !== view ||
        location.hash !== hash ||
        S.query !== query ||
        document.querySelector('#dialog')?.open
      )
        return;
      await navigate();
      const input = document.getElementById('search');
      if (input) {
        input.focus();
        input.setSelectionRange(
          Math.min(position, input.value.length),
          Math.min(position, input.value.length),
        );
      }
    }, 350);
  } else updateTaskCards();
}

function renderTeamSearch(target) {
  S.teamQuery = target.value;
  const start = target.selectionStart ?? target.value.length;
  renderTeam();
  const input = document.getElementById('team-search');
  input.focus();
  input.setSelectionRange(start, start);
}

async function finishLogin(user) {
  const resume = S.resume,
    recover = resume?.userId === user.id;
  const previousUser = S.me?.id || resume?.userId;
  if (previousUser && previousUser !== user.id) {
    clearUserDrafts(previousUser);
    clearBrowserModel(previousUser);
  }
  S.me = user;
  resetAssistant();
  S.config.setupRequired = false;
  S.auth = 'login';
  if (!recover) {
    S.filter = '全部';
    S.query = '';
    S.listReturn = 'all';
    S.stats = [];
    S.registrations = [];
    S.reviews = [];
    S.tasks = [];
    S.taskVisibleCount = 24;
    S.taskListKey = '';
    S.taskTemplates = [];
    S.taskPaging = false;
    S.taskDashboard = null;
    S.taskNextCursor = null;
    S.monthStart = '';
    S.monthEvents = [];
    S.monthTruncated = false;
    S.materials = [];
    S.showcaseItems = [];
    S.showcaseCursor = null;
    S.showcaseQuery = '';
    S.showcaseSemester = '';
    S.showcaseFeatured = false;
    S.showcaseCategory = '';
    S.showcaseActivity = '';
    S.showcaseTag = '';
    S.showcaseFavorites = false;
    S.detail = null;
    S.listStates = {};
    S.reviewTask = null;
    S.teamRange = null;
    S.teamQuery = '';
    S.materialQuery = '';
    S.materialAudience = '';
    S.notificationFilter = { unread: false, type: '' };
  }
  const hash = recover ? resume.hash : '#all';
  if (typeof history !== 'undefined')
    history.replaceState(null, '', hash.startsWith('#') ? hash : '#' + hash);
  else location.hash = hash;
  await navigate();
  if (recover && resume.action) {
    if (resume.action.includes('material')) {
      S.materials = await api('/api/materials');
      handleMaterialAction(resume.action, { dataset: { id: resume.id } });
    } else {
      if (resume.sourceId)
        S.detail = await api('/api/tasks/' + encodeURIComponent(resume.sourceId));
      await handleTaskAction(resume.action, { dataset: { id: resume.id } });
    }
  }
  S.resume = null;
  startNotificationPolling();
  startOnboarding({ automatic: true });
}

async function click(action, button, event) {
  if (action === 'auth') {
    S.auth = button.dataset.mode;
    renderAuth();
    return;
  }
  if (action === 'demo') {
    const result = await api('/api/web/demo', 'POST', { account: button.dataset.account });
    await finishLogin(result.user);
    return;
  }
  if (await handleNavigationAction(action, button)) return;
  if (action === 'remove-file') {
    removeSelectedFile(button);
    return;
  }
  if (action === 'cancel-upload') {
    button.closest('form')._controller?.abort();
    return;
  }
  if (await handleNotificationAction(action, button)) return;
  if (action === 'logout') {
    clearTimeout(taskSearchTimer);
    await api('/api/logout', 'POST', {});
    clearUserDrafts(S.me.id);
    clearBrowserModel(S.me.id);
    S.resume = null;
    S.listStates = {};
    S.filter = '全部';
    S.query = '';
    S.listReturn = 'all';
    S.stats = [];
    S.registrations = [];
    S.reviews = [];
    S.tasks = [];
    S.taskPaging = false;
    S.taskDashboard = null;
    S.taskNextCursor = null;
    S.materials = [];
    S.detail = null;
    S.reviewTask = null;
    S.me = null;
    S.tasks = [];
    S.materials = [];
    S.detail = null;
    S.notifications = [];
    S.notificationUnread = 0;
    resetAssistant();
    stopNotificationPolling();
    S.auth = 'login';
    location.hash = '';
    renderAuth();
    return;
  }
  if (action === 'close') {
    closeDialog();
    return;
  }
  if (await handleAssistantAction(action, button)) return;
  if (await handleShowcaseAction(action, button)) return;
  if (await handleTaskAction(action, button, event)) return;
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
  const originalLabel = button.textContent;
  button.textContent = '正在处理…';
  form._controller = new AbortController();
  saveDraft(form);
  const data = Object.fromEntries(new FormData(form)),
    type = form.dataset.form;
  const fields = [...form.querySelectorAll('input,textarea,select')].map((field) => [
    field,
    field.disabled,
  ]);
  fields.forEach(([field]) => (field.disabled = true));
  form.setAttribute('aria-busy', 'true');
  try {
    if (type === 'auth') {
      const result = await api('/api/web/' + form.dataset.mode, 'POST', data);
      if (form.dataset.mode === 'register' && result.pending) {
        renderPending(result.user);
        return;
      }
      await finishLogin(result.user);
      return;
    }
    if (type === 'team-range') {
      if (!data.from || !data.to || data.to < data.from) throw Error('请选择有效的日期区间');
      const result = await api(
        '/api/stats?' + new URLSearchParams({ from: data.from, to: data.to }),
      );
      S.teamRange = { from: data.from, to: data.to };
      S.stats = result;
      renderTeam();
      return;
    }
    if (type === 'semester-report') {
      S.semesterReport = await api(
        '/api/reports/semester?' + new URLSearchParams({ semester: data.semester }),
      );
      renderSemesterReport(S.semesterReport);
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
      (await submitShowcaseForm(type, form, data)) ||
      (await submitMaterialForm(type, form, data)) ||
      (await submitAccountForm(type, form, data));
    if (!outcome) throw Error('不支持的表单操作');
    clearDraft(form);
    if ($('#dialog').open) $('#dialog').close();
    notify(outcome.message || '已保存');
    if (type === 'create') location.hash = 'task/' + outcome.result.id;
    else if (type === 'edit' || type === 'assign' || type === 'withdraw-task') {
      // assign 接口返回的是认领 ID，任务 ID 取当前详情页。
      const taskId = type === 'assign' ? S.detail?.id : outcome.result?.id || form.dataset.id;
      const taskHash = '#task/' + taskId;
      if (location.hash === taskHash) await navigate();
      else location.hash = taskHash;
    } else {
      await navigate();
      if (type === 'review' && data.reviewNext === '1') await continueReview();
    }
  } catch (error) {
    const errorBox = form.querySelector('.form-error');
    if (errorBox)
      errorBox.textContent =
        error.name === 'AbortError'
          ? ['create', 'submit'].includes(type)
            ? '传输已停止，填写仍保留。重新点击提交会使用同一请求标识确认结果，不会重复创建任务或成果。'
            : '已停止传输，填写和所选文件仍保留。若文件已传完，请先刷新任务确认保存结果，再决定是否重试。'
          : error.message || '连接失败，请稍后重试';
  } finally {
    delete form.dataset.busy;
    delete form._controller;
    fields.forEach(([field, disabled]) => (field.disabled = disabled));
    form.removeAttribute('aria-busy');
    button.disabled = false;
    button.textContent = originalLabel;
    const progress = form.querySelector('.upload-progress');
    if (progress) progress.hidden = true;
  }
}

export function registerEvents() {
  registerDraftEvents();
  const hasDraggedFiles = (event) => {
    const types = event.dataTransfer?.types;
    return Boolean(
      types?.contains?.('Files') ||
        [...(types || [])].includes('Files') ||
        event.dataTransfer?.files?.length,
    );
  };
  const assistantDropZone = (event) =>
    S.view === 'assistant' && hasDraggedFiles(event)
      ? event.target?.closest?.('.assistant-chat-panel')
      : null;
  document.addEventListener('dragenter', (event) => {
    assistantDropZone(event)?.classList.add('assistant-drag-active');
  });
  document.addEventListener('dragover', (event) => {
    const zone = assistantDropZone(event);
    if (!zone) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    zone.classList.add('assistant-drag-active');
  });
  document.addEventListener('dragleave', (event) => {
    const zone = assistantDropZone(event);
    if (zone && (!event.relatedTarget || !zone.contains(event.relatedTarget)))
      zone.classList.remove('assistant-drag-active');
  });
  document.addEventListener('drop', (event) => {
    if (S.view !== 'assistant' || !hasDraggedFiles(event)) return;
    event.preventDefault();
    const zone = event.target?.closest?.('.assistant-chat-panel');
    zone?.classList.remove('assistant-drag-active');
    if (!zone) return;
    try {
      addAssistantFiles(event.dataTransfer.files);
      $('#assistant-question')?.focus();
    } catch (error) {
      notify(error.message);
    }
  });
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (
      target?.id !== 'assistant-question' ||
      event.key !== 'Enter' ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    const form = target.closest('form[data-form="assistant"]');
    if (!form || target.disabled || form.dataset.busy || event.repeat) return;
    form.requestSubmit();
  });
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const action = button.dataset.action;
    if (button.closest?.('form')?._controller && !['cancel-upload'].includes(action)) return;
    // Readonly controls such as the invite code use data-action for
    // click-to-select; disabling them prevents focus()/select() from working.
    const togglesDisabled =
      action !== 'select-invite' &&
      !['INPUT', 'TEXTAREA', 'SELECT'].includes(String(button.tagName || '').toUpperCase());
    if (togglesDisabled) button.disabled = true;
    try {
      await click(action, button, event);
      if (['add-slot', 'remove-slot'].includes(action))
        saveDraft(button.closest?.('form') || $('#dialog').querySelector?.('form'));
    } catch (error) {
      notify(error.message || '操作失败，请重试');
    } finally {
      if (togglesDisabled) button.disabled = false;
    }
  });
  document.addEventListener('input', (event) => {
    const target = event.target;
    const composing = searchComposing || event.isComposing || event.keyCode === 229;
    if (target.id === 'assistant-question') preserveAssistantQuestion(target.value);
    const showcaseForm = target.closest?.('form[data-form="showcase-search"]');
    if (showcaseForm && ['query', 'tag'].includes(target.name)) {
      clearTimeout(showcaseFilterTimer);
      if (!composing) scheduleShowcaseFilter(showcaseForm);
    }
    if (target.name === 'publishedAt' && target.type === 'text') {
      const picker = target
        .closest('.published-date-control')
        ?.querySelector('.published-date-picker');
      if (picker) {
        try {
          picker.value = parsePublishedDate(target.value) || '';
        } catch {
          picker.value = '';
        }
      }
    }
    if (target.id === 'search') {
      S.query = target.value;
      if (composing) clearTimeout(taskSearchTimer);
      else scheduleTaskSearch(target);
    }
    if (target.id === 'material-search') {
      S.materialQuery = target.value;
      renderMaterialResults();
    }
    if (target.id === 'team-search') {
      S.teamQuery = target.value;
      if (!composing) renderTeamSearch(target);
    }
  });
  document.addEventListener('compositionstart', () => {
    searchComposing = true;
  });
  document.addEventListener('compositionend', (event) => {
    searchComposing = false;
    const target = event.target;
    const form = target.closest?.('form[data-form="showcase-search"]');
    if (form && ['query', 'tag'].includes(target.name)) scheduleShowcaseFilter(form);
    if (target.id === 'search') scheduleTaskSearch(target);
    else if (target.id === 'team-search') renderTeamSearch(target);
  });
  document.addEventListener('change', async (event) => {
    const target = event.target;
    try {
      if (
        target.name === 'transport' &&
        target.closest?.('form')?.dataset.form === 'assistant-settings'
      )
        refreshAssistantTransport(target.closest('form'));
      const showcaseForm = target.closest?.('form[data-form="showcase-search"]');
      if (showcaseForm && !['query', 'tag'].includes(target.name)) {
        clearTimeout(showcaseFilterTimer);
        await refreshShowcaseFilters(showcaseForm);
      }
      if (target.classList?.contains('published-date-picker')) {
        const text = target
          .closest('.published-date-control')
          ?.querySelector('[name="publishedAt"]');
        if (text) text.value = formatPublishedDate(target.value);
      }
      if (target.type === 'file') {
        if (target.closest('form')?.dataset.form === 'assistant') selectAssistantFiles(target);
        else renderSelectedFiles(target.closest('form'));
      }
      if (target.id === 'material-audience') {
        S.materialAudience = target.value;
        renderMaterialResults();
      }
      if (target.id === 'team-sort') {
        S.teamSort = target.value;
        renderTeam();
      }
      if (target.id === 'notification-type') {
        S.notificationFilter.type = target.value;
        await navigate();
      }
      if (target.name === 'decision')
        target.closest('form').elements.note.required = target.value === 'revision';
    } catch (error) {
      notify(error.message);
    }
  });
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!form.dataset.form) return;
    event.preventDefault();
    if (form.dataset.form === 'showcase-search') {
      clearTimeout(showcaseFilterTimer);
      await refreshShowcaseFilters(form);
      return;
    }
    await submitForm(form);
  });
  document.addEventListener('paste', (event) => {
    const dialog = $('#dialog');
    if (!dialog?.open) return;
    const form = dialog.querySelector(
      'form[data-form="submit"], form[data-form="create"], form[data-form="edit"]',
    );
    if (form && attachPastedImages(form, event.clipboardData)) {
      event.preventDefault();
      renderSelectedFiles(form);
      saveDraft(form);
    }
  });
}

export { copyInvite };
