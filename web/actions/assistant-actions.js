import { api, apiStream } from '../api.js';
import {
  browserModel,
  clearBrowserModel,
  testBrowserModel,
  relayBrowserModel,
} from '../browser-model.js';
import { navigate } from '../router.js';
import { S } from '../state.js';
import { $, esc, fmt, notify, isTaskManager } from '../ui.js';
import { formEnd, modal } from './shared.js';
import { settingsForm, updateSettingsTransport } from '../views/assistant-settings.js';
import { draftTaskFromAssistant } from './task-actions.js';
import { assistantState, questionDrafts, operationMode } from '../assistant-state.js';
import {
  assistantWorkspaceMarkup,
  selectedFileMarkup,
  safeHash,
  isNearBottom,
} from '../views/assistant-workspace.js';
export { isNearBottom } from '../views/assistant-workspace.js';

export function preserveAssistantQuestion(value) {
  if (assistantState.activeConversation && !assistantState.pending)
    questionDrafts.set(assistantState.activeConversation.id, String(value || ''));
}
function contextBeforeAssistant() {
  if (S.view === 'task' && S.detail?.id) return { view: 'task', taskId: S.detail.id };
  return { view: S.view || 'all' };
}

function refreshSelectedFiles() {
  const list = $('.assistant-selected-files');
  if (list) list.innerHTML = selectedFileMarkup();
}

export function addAssistantFiles(files) {
  if (
    assistantState.pending ||
    assistantState.semesterStarting ||
    assistantState.settings?.source === 'none'
  )
    throw Error('当前无法添加小宣附件');
  const incoming = [...(files || [])];
  if (!incoming.length) return;
  if (assistantState.selectedAssistantFiles.length + incoming.length > 5)
    throw Error('小宣每次提问最多上传 5 个附件');
  for (const file of incoming) {
    if (!/\.(pdf|docx|pptx|xlsx|png|jpe?g|gif|webp)$/i.test(file.name))
      throw Error(`${file.name} 的文件格式不支持`);
    if (!file.size || file.size > 10 * 1024 * 1024)
      throw Error(`${file.name} 必须是非空文件，且不超过 10 MiB`);
  }
  assistantState.selectedAssistantFiles = [...assistantState.selectedAssistantFiles, ...incoming];
  refreshSelectedFiles();
}

export function selectAssistantFiles(input) {
  const files = [...(input.files || [])];
  input.value = '';
  addAssistantFiles(files);
}

function renderAssistantWorkspace() {
  if (S.view !== 'assistant' || location.hash !== '#assistant' || !S.me) return;
  const input = $('#assistant-question');
  if (!assistantState.pending && input && !input.disabled && assistantState.renderedConversationId)
    questionDrafts.set(assistantState.renderedConversationId, input.value);
  const previous = $('.assistant-page-conversation');
  const follow =
    assistantState.renderedConversationId !== assistantState.activeConversation?.id ||
    isNearBottom(previous);
  const oldTop = previous?.scrollTop || 0;
  $('#app').innerHTML = assistantWorkspaceMarkup();
  assistantState.renderedConversationId = assistantState.activeConversation?.id;
  const conversation = $('.assistant-page-conversation');
  if (conversation)
    conversation.scrollTop =
      !assistantState.messages.length && !assistantState.pending
        ? 0
        : follow
          ? conversation.scrollHeight
          : oldTop;
  const latest = document.getElementById?.('assistant-latest');
  if (latest) latest.hidden = follow;
  if (!assistantState.pending && assistantState.settings?.source !== 'none')
    $('#assistant-question')?.focus({ preventScroll: true });
}

let conversationSelection = 0;
async function loadConversation(selectedId) {
  const epoch = assistantState.assistantEpoch;
  const targetId = selectedId || assistantState.activeConversation?.id;
  const previousActiveId = assistantState.activeConversation?.id;
  const selection = ++conversationSelection;
  const result = await api('/api/assistant/conversations/' + encodeURIComponent(targetId));
  if (epoch !== assistantState.assistantEpoch || selection !== conversationSelection) return false;
  const activeId = assistantState.activeConversation?.id;
  // A newer selection or a newly created conversation may have replaced the
  // active conversation while this request was in flight; keep the newer state.
  if (activeId !== previousActiveId && activeId !== targetId) return false;
  assistantState.activeConversation = result.conversation;
  assistantState.messages = Array.isArray(result.messages) ? result.messages : [];
  return true;
}

async function ensureConversation(preferredMode) {
  const epoch = assistantState.assistantEpoch;
  if (
    assistantState.activeConversation &&
    assistantState.conversations.some((item) => item.id === assistantState.activeConversation.id)
  ) {
    await loadConversation(assistantState.activeConversation.id);
    return;
  }
  const available = preferredMode
    ? assistantState.conversations.filter(
        (item) => (item.operationMode || 'chat') === preferredMode,
      )
    : assistantState.conversations;
  if (available.length) {
    await loadConversation(available[0].id);
    return;
  }
  const result = await api('/api/assistant/conversations', 'POST', {
    mode: preferredMode || 'chat',
  });
  if (epoch !== assistantState.assistantEpoch) return;
  assistantState.activeConversation = result.conversation;
  assistantState.messages = [];
  assistantState.conversations = [
    { ...result.conversation, messageCount: 0 },
    ...assistantState.conversations.filter((item) => item.id !== result.conversation.id),
  ];
}

export async function openAssistantWorkspace() {
  const epoch = assistantState.assistantEpoch;
  assistantState.selectedAssistantFiles = [];
  $('#app').innerHTML = '<div class="loading">正在打开小宣工作区…</div>';
  try {
    const [conversationResult, settingsResult] = await Promise.all([
      api('/api/assistant/conversations'),
      api('/api/assistant/settings'),
    ]);
    if (epoch !== assistantState.assistantEpoch || !S.me) return;
    assistantState.conversations = conversationResult.conversations || [];
    assistantState.settings = settingsResult;
    clearBrowserModel(S.me.id);
    await ensureConversation();
    if (epoch !== assistantState.assistantEpoch) return;
    assistantState.lastError = '';
  } catch (error) {
    if (epoch !== assistantState.assistantEpoch) return;
    assistantState.settings = {
      source: 'none',
      configured: false,
      apiKeyConfigured: false,
      baseUrl: '',
      model: '',
    };
    assistantState.lastError = error.message || '暂时无法打开小宣';
  }
  renderAssistantWorkspace();
}

export function resetAssistant() {
  assistantState.assistantEpoch++;
  assistantState.currentRequest?.abort();
  assistantState.conversations = [];
  assistantState.activeConversation = null;
  assistantState.messages = [];
  assistantState.settings = null;
  assistantState.pending = false;
  assistantState.semesterStarting = false;
  assistantState.lastError = '';
  assistantState.lastFailedQuestion = '';
  assistantState.selectedAssistantFiles = [];
  assistantState.streamingAnswer = '';
  assistantState.streamingStatus = '';
  assistantState.announcement = '';
  assistantState.currentRequest = null;
  assistantState.entryContext = null;
  assistantState.returnHash = '#all';
  assistantState.renderedConversationId = null;
  questionDrafts.clear();
}

export function refreshAssistantTransport(form) {
  updateSettingsTransport(form, assistantState.settings);
}

export async function handleAssistantAction(action, button) {
  const epoch = assistantState.assistantEpoch;
  const userId = S.me?.id;
  const isCurrent = () => epoch === assistantState.assistantEpoch && userId === S.me?.id;
  if (
    assistantState.semesterStarting &&
    [
      'assistant-mode',
      'assistant-new-conversation',
      'assistant-select-conversation',
      'assistant-delete-conversation',
      'assistant-retry',
      'assistant-follow-up',
    ].includes(action)
  )
    return true;
  if (action === 'assistant-semester-summary') {
    if (assistantState.pending || assistantState.semesterStarting) return true;
    if (
      assistantState.settings?.source === 'none' ||
      assistantState.settings?.preferences?.shareLiveData === false
    ) {
      assistantState.lastError = '请先完成模型设置，并允许读取当前账号的实时任务数据';
      renderAssistantWorkspace();
      return true;
    }
    if (assistantState.selectedAssistantFiles.length) {
      assistantState.lastError = '请先发送或移除已选附件，再生成学期总结；当前填写会保留';
      renderAssistantWorkspace();
      return true;
    }
    const previousId = assistantState.activeConversation?.id;
    preserveAssistantQuestion($('#assistant-question')?.value || '');
    assistantState.semesterStarting = true;
    renderAssistantWorkspace();
    try {
      const result = await api('/api/assistant/conversations', 'POST', {
        title: '本学期工作总结',
        mode: 'chat',
      });
      if (
        !isCurrent() ||
        assistantState.activeConversation?.id !== previousId ||
        location.hash !== '#assistant'
      )
        return true;
      assistantState.activeConversation = result.conversation;
      assistantState.conversations = [
        { ...result.conversation, messageCount: 0 },
        ...assistantState.conversations,
      ];
      assistantState.messages = [];
      assistantState.renderedConversationId = null;
      assistantState.entryContext = { view: 'assistant' };
      assistantState.semesterStarting = false;
      await submitQuestion({
        question: '请总结我本学期在协作台内的全部工作，包括参与事项、主要成果、累计工时和待办。',
      });
    } finally {
      if (isCurrent()) {
        assistantState.semesterStarting = false;
        renderAssistantWorkspace();
      }
    }
    return true;
  }
  if (action === 'assistant-mode') {
    if (
      assistantState.pending ||
      assistantState.messages.length ||
      !assistantState.activeConversation
    )
      return true;
    const mode = button.dataset.mode;
    if (!['chat', 'work'].includes(mode) || mode === operationMode()) return true;
    const blank = assistantState.conversations.find(
      (item) => (item.operationMode || 'chat') === mode && item.messageCount === 0,
    );
    if (blank) await loadConversation(blank.id);
    else {
      await api(
        `/api/assistant/conversations/${encodeURIComponent(assistantState.activeConversation.id)}/mode`,
        'PUT',
        { mode },
      );
      if (!isCurrent()) return true;
      assistantState.activeConversation.operationMode = mode;
      assistantState.conversations = assistantState.conversations.map((item) =>
        item.id === assistantState.activeConversation.id ? { ...item, operationMode: mode } : item,
      );
    }
    if (!isCurrent()) return true;
    assistantState.selectedAssistantFiles = [];
    assistantState.lastError = '';
    assistantState.lastFailedQuestion = '';
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-work-confirm' || action === 'assistant-work-reject') {
    if (assistantState.pending) return true;
    const message = assistantState.messages.find((item) => item.proposal?.id === button.dataset.id);
    if (!message || message.proposal.status !== 'pending') return true;
    const checklistConfirmed =
      action === 'assistant-work-confirm' &&
      Boolean(
        button.closest?.('.assistant-work-proposal')?.querySelector?.('input[type="checkbox"]')
          ?.checked,
      );
    if (
      action === 'assistant-work-confirm' &&
      message.proposal.checklist?.length &&
      !checklistConfirmed
    ) {
      assistantState.lastError = '请先亲自勾选并确认交付清单';
      renderAssistantWorkspace();
      return true;
    }
    button.disabled = true;
    try {
      const result = await api(
        `/api/assistant/work/proposals/${encodeURIComponent(message.proposal.id)}/${action === 'assistant-work-confirm' ? 'confirm' : 'reject'}`,
        'POST',
        { checklistConfirmed },
      );
      if (!isCurrent()) return true;
      message.proposal = result.proposal;
      assistantState.lastError = '';
      notify(action === 'assistant-work-confirm' ? '操作已执行' : '操作已取消');
      renderAssistantWorkspace();
    } catch (error) {
      if (!isCurrent()) return true;
      assistantState.lastError = error.message || '操作失败，请重新生成方案';
      try {
        await loadConversation(assistantState.activeConversation.id);
      } catch {
        // Keep the visible proposal and show the original operation error.
      }
      renderAssistantWorkspace();
    }
    return true;
  }
  if (action === 'assistant-remove-file') {
    assistantState.selectedAssistantFiles.splice(Number(button.dataset.index), 1);
    refreshSelectedFiles();
    return true;
  }
  if (action === 'assistant-copy') {
    const message = assistantState.messages[Number(button.dataset.index)];
    if (!message || message.role !== 'assistant') return true;
    try {
      if (!navigator.clipboard?.writeText) throw Error();
      await navigator.clipboard.writeText(message.content);
      if (!isCurrent()) return true;
      notify('回答已复制');
    } catch {
      if (!isCurrent()) return true;
      modal(
        '复制回答',
        `<p class="small">当前浏览器限制自动复制，请全选后按 Ctrl+C 或长按复制。</p><textarea class="copy-answer-text" readonly>${esc(message.content)}</textarea>`,
      );
      document.querySelector('.copy-answer-text')?.select();
    }
    return true;
  }
  if (action === 'assistant-task-draft') {
    const message = assistantState.messages[Number(button.dataset.index)];
    if (!isTaskManager(S.me) || message?.role !== 'assistant') return true;
    await draftTaskFromAssistant(message.content);
    return true;
  }
  if (action === 'assistant-latest') {
    const element = $('.assistant-page-conversation');
    if (element) element.scrollTop = element.scrollHeight;
    button.hidden = true;
    return true;
  }
  if (action === 'assistant-open') {
    assistantState.entryContext = contextBeforeAssistant();
    assistantState.returnHash =
      location.hash && location.hash !== '#assistant' ? location.hash : '#all';
    if (location.hash === '#assistant') await navigate();
    else location.hash = 'assistant';
    return true;
  }
  if (action === 'assistant-back') {
    const target = safeHash(assistantState.returnHash) || '#all';
    if (location.hash === target) await navigate();
    else location.hash = target;
    return true;
  }
  if (action === 'assistant-new-conversation') {
    assistantState.selectedAssistantFiles = [];
    if (assistantState.activeConversation && assistantState.messages.length === 0) {
      assistantState.entryContext = { view: 'assistant' };
      assistantState.lastError = '';
      assistantState.lastFailedQuestion = '';
      assistantState.streamingAnswer = '';
      assistantState.streamingStatus = '';
      renderAssistantWorkspace();
      $('.assistant-workspace')?.classList?.remove?.('show-history');
      $('#assistant-question')?.focus?.();
      return true;
    }
    const result = await api('/api/assistant/conversations', 'POST', {
      mode: operationMode(),
    });
    if (!isCurrent()) return true;
    assistantState.activeConversation = result.conversation;
    assistantState.conversations = [
      { ...result.conversation, messageCount: 0 },
      ...assistantState.conversations.filter((item) => item.id !== result.conversation.id),
    ];
    assistantState.messages = [];
    assistantState.entryContext = { view: 'assistant' };
    assistantState.lastError = '';
    assistantState.lastFailedQuestion = '';
    assistantState.streamingAnswer = '';
    assistantState.streamingStatus = '';
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-select-conversation') {
    assistantState.selectedAssistantFiles = [];
    const targetId = button.dataset.id;
    const applied = await loadConversation(targetId);
    if (!isCurrent() || !applied || assistantState.activeConversation?.id !== targetId) return true;
    assistantState.entryContext = { view: 'assistant' };
    assistantState.lastError = '';
    assistantState.lastFailedQuestion = '';
    assistantState.streamingAnswer = '';
    assistantState.streamingStatus = '';
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-delete-conversation') {
    const conversation = assistantState.conversations.find((item) => item.id === button.dataset.id);
    if (!conversation) return true;
    modal(
      '删除对话',
      `<form data-form="assistant-conversation-delete" data-id="${conversation.id}"><div class="notice">删除后，这段对话及其中的全部消息将无法恢复。</div><p><strong>${esc(conversation.title || '新对话')}</strong></p>${formEnd('确认删除')}</form>`,
    );
    return true;
  }
  if (action === 'assistant-settings') {
    modal('小宣模型设置', settingsForm(assistantState.settings), true, 'dialog-assistant-settings');
    refreshAssistantTransport(
      $('#dialog')?.querySelector?.('form[data-form="assistant-settings"]'),
    );
    return true;
  }
  if (action === 'assistant-remove-settings' || action === 'assistant-remove-browser-settings') {
    if (
      assistantState.settings?.source === 'browser' ||
      action === 'assistant-remove-browser-settings'
    ) {
      modal(
        '删除账号直连配置',
        `<form data-form="assistant-browser-settings-delete"><div class="notice">将删除当前账号在所有设备共用的直连 Key、地址和模型设置，并恢复原有服务器模式。历史对话不会删除；已发出的模型请求不受影响。</div>${formEnd('确认删除配置')}</form>`,
      );
      return true;
    }
    modal(
      '删除个人模型配置',
      `<form data-form="assistant-settings-delete"><div class="notice">将删除当前账号保存的 API Key、请求地址和模型名称。历史对话不会删除。</div>${formEnd('确认删除配置')}</form>`,
    );
    return true;
  }
  if (action === 'assistant-fill') {
    const input = $('#assistant-question');
    if (input) {
      input.value = button.dataset.question || '';
      preserveAssistantQuestion(input.value);
      input.focus();
    }
    return true;
  }
  if (action === 'assistant-retry') {
    if (assistantState.lastFailedQuestion)
      await submitQuestion({ question: assistantState.lastFailedQuestion });
    return true;
  }
  if (action === 'assistant-stop') {
    assistantState.currentRequest?.abort();
    return true;
  }
  if (action === 'assistant-follow-up') {
    await submitQuestion({ question: button.dataset.question || '' });
    return true;
  }
  if (action === 'assistant-feedback-up') {
    const result = await api(
      `/api/assistant/messages/${encodeURIComponent(button.dataset.id)}/feedback`,
      'POST',
      { rating: 'up', reason: '' },
    );
    if (!isCurrent()) return true;
    const message = assistantState.messages.find((item) => item.id === button.dataset.id);
    if (message) message.feedback = result.feedback;
    notify('感谢反馈');
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-feedback-down') {
    modal(
      '这个回答哪里需要改进？',
      `<form data-form="assistant-feedback" data-id="${esc(button.dataset.id)}"><div class="notice">提交后，本轮问题、回答和反馈说明会进入部长可查看的质量改进列表。</div><label>原因（可选）<textarea name="reason" maxlength="300" placeholder="例如：没有引用正确资料、步骤不完整、回答不准确…"></textarea></label>${formEnd('提交反馈')}</form>`,
    );
    return true;
  }
  if (action === 'assistant-reindex-materials') {
    const result = await api('/api/materials/reindex', 'POST', {});
    if (!isCurrent()) return true;
    const ready = result.files.filter((item) => item.status === 'ready').length;
    notify(`资料索引已更新：${ready} 个文件可检索`);
    return true;
  }
  if (action === 'assistant-quality') {
    const quality = await api('/api/assistant/quality');
    if (!isCurrent() || S.view !== 'assistant' || location.hash !== '#assistant') return true;
    const lowRatings = quality.lowRatings.length
      ? quality.lowRatings
          .map(
            (item) =>
              `<article class="notice"><strong>${esc(item.userName)}：${esc(item.question || '未知问题')}</strong><p>反馈：${esc(item.reason || '未填写原因')}</p><details><summary>查看回答</summary><p>${esc(item.answer || '回答内容不可用').replace(/\n/g, '<br>')}</p></details><small>${fmt(item.createdAt)}</small></article>`,
          )
          .join('')
      : '<p class="muted">暂时没有低评分回答。</p>';
    modal(
      '小宣质量概况',
      `<div class="stack"><div class="notice">今日 ${quality.today.requests} 次请求，约 ${Number(quality.today.totalTokens).toLocaleString()} tokens，${quality.today.users} 位用户使用。</div><div class="notice">共享模型今日约 ${Number(quality.shared.totalTokens).toLocaleString()} / ${Number(quality.shared.dailyTokenLimit).toLocaleString()} tokens；个人 Key 不计入共享额度。</div><div class="notice">累计反馈 ${quality.feedback.total} 条：👍 ${quality.feedback.positive}，👎 ${quality.feedback.negative}</div><h3>最近需要改进的回答</h3>${lowRatings}</div>`,
      true,
    );
    return true;
  }
  if (action === 'assistant-navigate') {
    const hash = safeHash(button.dataset.hash);
    if (hash) location.hash = hash;
    return true;
  }
  if (action === 'assistant-toggle-history') {
    const open = $('.assistant-workspace')?.classList?.toggle('show-history');
    $('.assistant-mobile-history')?.setAttribute('aria-expanded', String(Boolean(open)));
    if (!open) $('.assistant-mobile-history')?.focus();
    return true;
  }
  return false;
}

async function submitQuestion(data) {
  const epoch = assistantState.assistantEpoch;
  const userId = S.me?.id;
  const work = operationMode() === 'work';
  const files = [...assistantState.selectedAssistantFiles];
  const question =
    String(data.question || '').trim() ||
    (files.length
      ? work
        ? '请将这些文件作为任务或成果附件；如果缺少目标或必要信息，请先询问我。'
        : '请概述我上传的附件。'
      : '');
  if (assistantState.pending || assistantState.semesterStarting) return;
  if (assistantState.settings?.source === 'none') {
    preserveAssistantQuestion(question);
    assistantState.lastError = '请先完成模型设置，再发送问题';
    renderAssistantWorkspace();
    return;
  }
  if (!question) {
    assistantState.lastError = '请输入问题或添加附件';
    renderAssistantWorkspace();
    return;
  }
  if (!assistantState.activeConversation) await ensureConversation();
  if (
    epoch !== assistantState.assistantEpoch ||
    S.me?.id !== userId ||
    !assistantState.activeConversation
  )
    return;
  const userMessage = {
    role: 'user',
    content: question,
    attachments: files.map((file) => ({ original_name: file.name })),
  };
  assistantState.messages.push(userMessage);
  if (questionDrafts.get(assistantState.activeConversation.id) === question)
    questionDrafts.delete(assistantState.activeConversation.id);
  // A new send should bring its answer into view, even if the user was reading earlier messages.
  assistantState.renderedConversationId = null;
  assistantState.pending = true;
  assistantState.lastError = '';
  assistantState.lastFailedQuestion = '';
  assistantState.streamingAnswer = '';
  assistantState.streamingStatus = files.length ? '正在上传并读取附件…' : '正在连接模型…';
  assistantState.announcement = assistantState.streamingStatus;
  const request = new AbortController();
  let completed = false;
  assistantState.currentRequest = request;
  const isCurrentRequest = () =>
    assistantState.currentRequest === request &&
    epoch === assistantState.assistantEpoch &&
    S.me?.id === userId;
  renderAssistantWorkspace();
  try {
    const localConfig =
      assistantState.settings?.source === 'browser' ? await browserModel(request.signal) : null;
    const payload = {
      question,
      conversationId: assistantState.activeConversation.id,
      context: assistantState.entryContext || { view: 'assistant' },
      stream: true,
      ...(localConfig ? { transport: 'browser', browserRevision: localConfig.revision } : {}),
    };
    const requestBody = files.length ? new FormData() : payload;
    if (files.length) {
      requestBody.append('payload', JSON.stringify(payload));
      files.forEach((file) => requestBody.append('attachments', file, file.name));
    }
    const result = await apiStream(
      work ? '/api/assistant/work/plan' : '/api/assistant/chat',
      requestBody,
      (event) => {
        if (!isCurrentRequest()) return;
        if (event.type === 'browser-provider-request') {
          void relayBrowserModel(event, localConfig, request.signal, files);
          return;
        }
        if (event.type === 'status' && typeof event.message === 'string') {
          assistantState.streamingStatus = event.message;
          assistantState.announcement = assistantState.streamingStatus;
          const readerStatus = $('#assistant-reader-status');
          if (readerStatus) readerStatus.textContent = assistantState.announcement;
          if (!assistantState.streamingAnswer) {
            const output = $('#assistant-stream-output');
            if (output) output.textContent = assistantState.streamingStatus;
          }
          return;
        }
        if (event.type !== 'delta' || typeof event.content !== 'string') return;
        const conversation = $('.assistant-page-conversation');
        const follow = isNearBottom(conversation);
        if (!assistantState.streamingAnswer) {
          assistantState.announcement = '小宣正在生成回答';
          const readerStatus = $('#assistant-reader-status');
          if (readerStatus) readerStatus.textContent = assistantState.announcement;
        }
        assistantState.streamingAnswer += event.content;
        const output = $('#assistant-stream-output');
        output?.closest?.('.assistant-thinking')?.classList?.add('is-streaming');
        if (output) output.innerHTML = esc(assistantState.streamingAnswer).replace(/\n/g, '<br>');
        if (conversation && follow) conversation.scrollTop = conversation.scrollHeight;
        const latest = document.getElementById?.('assistant-latest');
        if (latest) latest.hidden = follow;
      },
      { signal: request.signal },
    );
    completed = true;
    if (!isCurrentRequest()) return;
    userMessage.id = result.userMessageId;
    userMessage.attachments = result.attachments || [];
    assistantState.messages.push({
      id: result.messageId,
      role: 'assistant',
      content: result.answer,
      attachments: result.assistantAttachments || [],
      sources: result.sources,
      actions: result.actions,
      followups: result.followups,
      mode: result.mode,
      proposal: result.proposal || null,
    });
    assistantState.activeConversation = {
      ...assistantState.activeConversation,
      title: result.conversationTitle,
      preview: result.answer,
      updatedAt: new Date().toISOString(),
      messageCount: assistantState.messages.length,
      operationMode: work ? 'work' : operationMode(),
    };
    assistantState.conversations = [
      assistantState.activeConversation,
      ...assistantState.conversations.filter(
        (item) => item.id !== assistantState.activeConversation.id,
      ),
    ];
    if (result.usage && assistantState.settings) assistantState.settings.usage = result.usage;
    assistantState.lastFailedQuestion = '';
    assistantState.selectedAssistantFiles = [];
    assistantState.announcement = '小宣回答已完成';
  } catch (error) {
    if (!isCurrentRequest()) return;
    if (
      assistantState.messages.at(-1)?.role === 'user' &&
      assistantState.messages.at(-1)?.content === question
    )
      assistantState.messages.pop();
    assistantState.lastFailedQuestion = question;
    assistantState.lastError =
      error.name === 'AbortError'
        ? '已停止生成，问题已保留，可以再次尝试'
        : error.message || '小宣暂时无法回答，请稍后重试';
    assistantState.announcement = assistantState.lastError;
  } finally {
    // A completed stream is already closed. Aborting it can terminate the
    // Function before its in-flight guard is released.
    if (!completed) request.abort();
    if (isCurrentRequest()) {
      assistantState.currentRequest = null;
      assistantState.pending = false;
      assistantState.streamingAnswer = '';
      assistantState.streamingStatus = '';
      renderAssistantWorkspace();
    }
  }
}

export async function submitAssistantForm(form, data) {
  const type = form.dataset.form;
  const epoch = assistantState.assistantEpoch;
  const userId = S.me?.id;
  const isCurrent = () => epoch === assistantState.assistantEpoch && userId === S.me?.id;
  if (type === 'assistant') {
    await submitQuestion(data);
    return;
  }
  if (type === 'assistant-settings') {
    const payload = {
      ...data,
      ...(Object.hasOwn(data, 'shareMaterials')
        ? { shareMaterials: data.shareMaterials === true || data.shareMaterials === 'on' }
        : {}),
      ...(Object.hasOwn(data, 'shareLiveData')
        ? { shareLiveData: data.shareLiveData === true || data.shareLiveData === 'on' }
        : {}),
      ...(Object.hasOwn(data, 'shareHistory')
        ? { shareHistory: data.shareHistory === true || data.shareHistory === 'on' }
        : {}),
    };
    const localMode = data.transport === 'browser';
    if (
      localMode &&
      assistantState.settings?.source !== 'browser' &&
      !assistantState.settings?.hasBrowserConfig &&
      !String(data.apiKey || '').trim()
    )
      throw Error('本机直连需要填写个人 API Key');
    const savedSettings = await api('/api/assistant/settings', 'PUT', payload);
    if (!isCurrent()) return;
    assistantState.settings = savedSettings;
    clearBrowserModel(S.me.id);
    const keyInput = form.querySelector?.('[name="apiKey"]');
    if (keyInput) keyInput.value = '';
    let connection;
    try {
      connection = localMode
        ? await testBrowserModel(await browserModel())
        : await api('/api/assistant/settings/test', 'POST', {});
    } catch (error) {
      if (!isCurrent()) return;
      form.querySelector('.form-error').textContent =
        `设置已保存；本次连接检测未确认可用：${error.message}。可重试检测或直接提问。`;
      renderAssistantWorkspace();
      return;
    }
    if (!isCurrent()) return;
    $('#dialog')?.close();
    notify(`模型设置已保存，接口已响应（${connection.latencyMs} ms）；可发送问题验证回答`);
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-settings-delete' || type === 'assistant-browser-settings-delete') {
    const savedSettings = await api(
      type === 'assistant-browser-settings-delete'
        ? '/api/assistant/browser-settings'
        : '/api/assistant/settings',
      'DELETE',
      {},
    );
    if (!isCurrent()) return;
    assistantState.settings = savedSettings;
    clearBrowserModel(S.me.id);
    $('#dialog')?.close();
    notify('个人模型设置已删除');
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-feedback') {
    const result = await api(
      `/api/assistant/messages/${encodeURIComponent(form.dataset.id)}/feedback`,
      'POST',
      { rating: 'down', reason: data.reason || '' },
    );
    if (!isCurrent()) return;
    const message = assistantState.messages.find((item) => item.id === form.dataset.id);
    if (message) message.feedback = result.feedback;
    $('#dialog')?.close();
    notify('感谢反馈，我会据此改进');
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-conversation-delete') {
    const selectedId = form.dataset.id;
    await api('/api/assistant/conversations/' + encodeURIComponent(selectedId), 'DELETE', {});
    if (!isCurrent()) return;
    questionDrafts.delete(selectedId);
    assistantState.conversations = assistantState.conversations.filter(
      (item) => item.id !== selectedId,
    );
    if (assistantState.activeConversation?.id === selectedId) {
      const mode = operationMode();
      assistantState.activeConversation =
        assistantState.conversations.find((item) => (item.operationMode || 'chat') === mode) ||
        null;
      assistantState.messages = [];
      await ensureConversation(mode);
    }
    if (!isCurrent()) return;
    $('#dialog')?.close();
    notify('对话已删除');
    renderAssistantWorkspace();
  }
}
