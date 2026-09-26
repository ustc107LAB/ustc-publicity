import { S } from './state.js';
import { clearBrowserModel } from './browser-model.js';
import { $, esc, notify } from './ui.js';
import { api } from './api.js';
import { navigate, taskHash, notificationPath, rememberList } from './router.js';
import {
  clearDraft,
  clearUserDrafts,
  saveDraft,
  closeDialog,
  registerDraftEvents,
} from './drafts.js';
import { renderReviews } from './views/reviews.js';
import { renderNotifications } from './views/notifications.js';
import { renderTeam } from './views/team.js';
import {
  showSemesterPicker,
  renderSemesterReport,
  downloadSemesterReport,
} from './views/semester-report.js';
import { currentWeekStart, shiftWeek, downloadWeekCalendar } from './views/week.js';
import { renderMaterialResults } from './views/materials.js';
import {
  attachPastedImages,
  formEnd,
  modal,
  renderSelectedFiles,
  removeSelectedFile,
} from './actions/shared.js';
import { renderAuth, renderPending } from './views/auth.js';
import { copyInvite, handleAccountAction, submitAccountForm } from './actions/account-actions.js';
import { handleMaterialAction, submitMaterialForm } from './actions/material-actions.js';
import { handleShowcaseAction, submitShowcaseForm } from './actions/showcase-actions.js';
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
  submitAssistantForm,
} from './actions/assistant-actions.js';
import {
  startNotificationPolling,
  stopNotificationPolling,
  refreshNotificationSummary,
} from './notification-polling.js';
let taskSearchTimer = null;

function showAbout() {
  const name = esc(S.me?.nickname || S.me?.name || '创作者');
  modal(
    '关于宣传部协作台',
    `<section class="about-intro"><button type="button" class="about-pet-scene assistant-pet-button" data-action="assistant-open" aria-label="和小宣对话" ${S.config.assistantEnabled ? '' : 'disabled'}><span class="pet-spark pet-spark-one"></span><span class="pet-spark pet-spark-two"></span><span class="pet-orbit"></span><span class="pet"><span class="pet-antenna"></span><span class="pet-face"><i></i><i></i><b></b></span><span class="pet-cheek pet-cheek-left"></span><span class="pet-cheek pet-cheek-right"></span></span><span class="pet-shadow"></span></button><div class="about-copy"><p class="about-kicker">HELLO，${name}</p><h3>让每一份热情都有回响</h3><p>这里是中国科学技术大学网络空间安全学院学生会宣传部的协作空间：发现任务、清晰交接、沉淀完成的作品。</p><p class="about-pet-note">${S.config.assistantEnabled ? '小宣可以查询协作台信息，也能回答简单日常问题，点击它聊一聊吧。' : '小宣会在这里守候每一次灵感、认领和验收。'}</p>${S.config.assistantEnabled ? '<button type="button" class="primary assistant-about-button" data-action="assistant-open">问问小宣</button>' : ''}</div></section><section class="about-features" aria-label="协作台功能"><div><strong>清楚分工</strong><span>任务、岗位与进度一目了然</span></div><div><strong>安心交付</strong><span>成果审核后沉淀为共享作品</span></div><div><strong>持续协作</strong><span>资料、通知与记录都留在同一处</span></div></section><p class="about-footer">愿每一次认真完成，都能成为下一次创作的起点。</p>`,
    true,
  );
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
    S.weekStart = '';
    S.weekEvents = [];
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
  if (action === 'week-shift' || action === 'week-today') {
    S.weekStart =
      action === 'week-today'
        ? currentWeekStart()
        : shiftWeek(S.weekStart || currentWeekStart(), Number(button.dataset.weeks));
    await navigate();
    return;
  }
  if (action === 'semester-print') {
    if (!S.semesterReport) throw Error('请先生成学期报告');
    window.print();
    return;
  }
  if (action === 'week-export') {
    downloadWeekCalendar();
    return;
  }
  if (action === 'mobile-more') {
    modal(
      '更多功能',
      `<div class="more-menu"><button data-action="nav" data-view="week">周视图</button><button data-action="nav" data-view="materials">工作资料</button><button data-action="nav" data-view="showcase">成果库</button>${['minister', 'vice_minister'].includes(S.me.accessRole) ? '<button data-action="nav" data-view="review">成果审核</button><button data-action="nav" data-view="managed">我负责的任务</button>' : ''}${S.me.accessRole === 'minister' ? '<button data-action="nav" data-view="team">成员与账号</button>' : ''}${S.config.assistantEnabled ? '<button data-action="assistant-open">问问小宣</button>' : ''}<button data-action="nav" data-view="account">个人信息</button></div>`,
    );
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
  if (action === 'remove-file') {
    removeSelectedFile(button);
    return;
  }
  if (action === 'cancel-upload') {
    button.closest('form')._controller?.abort();
    return;
  }
  if (action === 'notifications-more') {
    const data = await api(notificationPath(S.notificationCursor));
    const seen = new Set(S.notifications.map((item) => item.id));
    S.notifications.push(...data.items.filter((item) => !seen.has(item.id)));
    S.notificationCursor = data.nextCursor;
    S.notificationUnread = data.unread;
    S.notificationReadCount = data.readCount;
    renderNotifications();
    return;
  }
  if (action === 'notification-filter') {
    S.notificationFilter.unread = button.dataset.unread === '1';
    await navigate();
    return;
  }
  if (action === 'notifications-read-all') {
    await api('/api/notifications/read-all', 'POST', {});
    S.notifications.forEach((item) => {
      item.readAt ||= new Date().toISOString();
    });
    S.notificationUnread = 0;
    await navigate();
    return;
  }
  if (action === 'notification-read' || action === 'notification-delete') {
    await api(
      '/api/notifications/' +
        encodeURIComponent(button.dataset.id) +
        '/' +
        (action === 'notification-read' ? 'read' : 'delete'),
      'POST',
      {},
    );
    const item = S.notifications.find((item) => item.id === button.dataset.id);
    if (action === 'notification-delete') {
      S.notifications = S.notifications.filter((item) => item.id !== button.dataset.id);
      S.notificationReadCount = Math.max(0, S.notificationReadCount - 1);
    } else if (item && !item.readAt) {
      item.readAt = new Date().toISOString();
      S.notificationUnread = Math.max(0, S.notificationUnread - 1);
      S.notificationReadCount++;
      if (S.notificationFilter.unread)
        S.notifications = S.notifications.filter((other) => other.id !== item.id);
    }
    renderNotifications();
    await refreshNotificationSummary();
    return;
  }
  if (action === 'notifications-delete-read') {
    modal(
      '清空已读通知',
      '<form data-form="notifications-delete-read"><div class="notice">清空所有已读通知（包含尚未加载的历史），未读通知保留；操作不可撤销。</div>' +
        formEnd('确认清空') +
        '</form>',
    );
    return;
  }
  if (action === 'notification-open') {
    await api('/api/notifications/' + encodeURIComponent(button.dataset.id) + '/read', 'POST', {});
    location.hash = taskHash(button.dataset.task, button.dataset.claim, button.dataset.submission);
    return;
  }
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
    if (type === 'showcase-search') {
      S.showcaseQuery = data.query?.trim() || '';
      S.showcaseSemester = data.semester || '';
      S.showcaseFeatured = data.featured === '1';
      S.showcaseCategory = data.category || '';
      S.showcaseActivity = data.activity || '';
      S.showcaseTag = data.tag?.trim() || '';
      S.showcaseFavorites = data.favorites === '1';
      await navigate();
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
    button.disabled = true;
    try {
      await click(action, button, event);
      if (['add-slot', 'remove-slot'].includes(action))
        saveDraft(button.closest?.('form') || $('#dialog').querySelector?.('form'));
    } catch (error) {
      notify(error.message || '操作失败，请重试');
    } finally {
      button.disabled = false;
    }
  });
  document.addEventListener('input', (event) => {
    const target = event.target;
    if (target.id === 'search') {
      S.query = target.value;
      if (S.taskPaging) {
        clearTimeout(taskSearchTimer);
        const position = target.selectionStart;
        const view = S.view;
        const hash = location.hash;
        const query = S.query;
        taskSearchTimer = setTimeout(async () => {
          if (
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
    if (target.id === 'material-search') {
      S.materialQuery = target.value;
      renderMaterialResults();
    }
    if (target.id === 'team-search') {
      S.teamQuery = target.value;
      const start = target.selectionStart;
      renderTeam();
      const input = document.getElementById('team-search');
      input.focus();
      input.setSelectionRange(start, start);
    }
  });
  document.addEventListener('change', async (event) => {
    const target = event.target;
    try {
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
