import { api, apiStream } from '../api.js';
import {
  browserModel,
  clearBrowserModel,
  testBrowserModel,
  relayBrowserModel,
} from '../browser-model.js';
import { navigate } from '../router.js';
import { S } from '../state.js';
import { $, avatar, esc, fmt, notify } from '../ui.js';
import { formEnd, modal } from './shared.js';
import { settingsForm } from '../views/assistant-settings.js';
import { draftTaskFromAssistant } from './task-actions.js';
import { isTaskManager } from '../ui.js';

let conversations = [];
let activeConversation = null;
let messages = [];
let settings = null;
let pending = false;
let lastError = '';
let lastFailedQuestion = '';
let selectedAssistantFiles = [];
let streamingAnswer = '';
let streamingStatus = '';
let announcement = '';
let currentRequest = null;
let entryContext = null;
let returnHash = '#all';
let renderedConversationId = null;
export const isNearBottom = (element) =>
  !element ||
  !Number.isFinite(element.clientHeight) ||
  element.scrollHeight - element.scrollTop - element.clientHeight < 80;

function safeHash(value) {
  const hash = String(value || '');
  return /^#(?:all|mine(?:\/month)?|managed|week|materials(?:\/showcase)?|showcase|notifications|review|team|account|assistant|task\/[a-f0-9-]{36}(?:\/claim\/[a-f0-9-]{36})?(?:\/submission\/[a-f0-9-]{36})?|materials\/[a-f0-9-]{36})$/i.test(
    hash,
  )
    ? hash
    : '';
}

function safeSourceHref(value) {
  const hash = safeHash(value);
  if (hash) return hash;
  const path = String(value || '');
  return /^\/api\/attachments\/[a-f0-9-]{36}\?preview=1$/i.test(path) ? path : '';
}

function contextBeforeAssistant() {
  if (S.view === 'task' && S.detail?.id) return { view: 'task', taskId: S.detail.id };
  return { view: S.view || 'all' };
}

function suggestions() {
  if (entryContext?.taskId)
    return [
      '这个任务还缺几人？',
      '我在这个任务中的进度是什么？',
      '请根据这个任务的要求，列出交付前自查清单。',
      '请对照当前任务交付清单和关联资料，检查我附上的稿件：逐项列问题、依据和修改建议，无法核实的内容请标明。',
      '请对照最新退回意见与我附上的修订稿，逐项列出已解决和仍需修改的地方。',
      '请结合当前任务要求和我附上的稿件做投稿前检查：逐项列出交付清单是否满足、证据在哪里，以及还需人工确认的事实。',
    ];
  return [
    '我有哪些待办？',
    '我会提供活动通知。请据此起草宣传任务，缺失信息标为待确认；最后用 ```json 代码块给出 title、description、deadline（北京时间 YYYY-MM-DDTHH:mm）、slots（name、capacity、hours、可选 stageDeadline）和 checklist，供我人工核对后填入表单。',
    '我会附上一份稿件，请按部门工作资料检查事实、格式和交付要求。',
    '我会附上退回意见和修订稿。请逐条核对：意见原文、修订位置、已修改的证据、尚未解决的问题；没有材料支持的地方标为待人工确认。',
    '请根据我本周已验收的工作记录起草周报，逐项标明来源；查不到的数据请明确说明。',
    '请汇总我当前负责的待审核成果和即将截止的任务，按需要我先处理的顺序列出；无法查询的状态请说明。',
    '我是宣传部新成员，请根据现有工作资料和优秀示例，说明第一次认领、制作和提交成果时该怎么做，并给出可打开的依据。',
    '我过去做过哪些任务？累计工时多少？',
  ];
}

function xiaoxuanPortrait() {
  return '<img src="/xiaoxuan-avatar.svg" alt="" aria-hidden="true">';
}

function messageAvatar(role) {
  return role === 'assistant'
    ? `<span class="assistant-message-avatar assistant-message-avatar-assistant" aria-hidden="true">${xiaoxuanPortrait()}</span>`
    : avatar(S.me, 'assistant-message-avatar assistant-message-avatar-user');
}

function messageMarkup(message) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const attachmentMarkup = attachments.length
    ? `<div class="assistant-message-files">${attachments
        .map((file) =>
          file.id
            ? `<a href="/api/attachments/${encodeURIComponent(file.id)}" target="_blank" rel="noopener">📎 ${esc(file.original_name)}</a>`
            : `<span>📎 ${esc(file.original_name)}</span>`,
        )
        .join('')}</div>`
    : '';
  const sources = Array.isArray(message.sources) ? message.sources : [];
  const actions = Array.isArray(message.actions)
    ? message.actions
        .map((item) => ({ ...item, href: safeHash(item.href) }))
        .filter((item) => item.href)
    : [];
  const evidence = sources.length
    ? `<div class="assistant-evidence"><span>${sources.some((item) => item.cited) ? '回答引用' : '本轮检索参考 · 回答未逐条标注'}</span><div>${sources
        .map((item) => {
          const label = item.kind === 'live' ? '实时' : item.kind === 'material' ? '资料' : '规则';
          const href = safeSourceHref(item.href);
          const content = `${label} · ${esc(item.title)}`;
          return href
            ? `<a class="assistant-source ${item.kind === 'live' ? 'is-live' : item.kind === 'material' ? 'is-material' : ''}" href="${esc(href)}" ${href.startsWith('/') ? 'target="_blank" rel="noopener"' : ''} title="${item.kind === 'live' ? '查询于' : '更新于'} ${esc(item.updatedAt || '')}">${content}</a>`
            : `<span class="assistant-source">${content}</span>`;
        })
        .join('')}</div></div>`
    : '';
  const links = actions.length
    ? `<div class="assistant-actions">${actions
        .map(
          (item) =>
            `<button type="button" data-action="assistant-navigate" data-hash="${esc(item.href)}">${esc(item.label)} <span aria-hidden="true">→</span></button>`,
        )
        .join('')}</div>`
    : '';
  const generalNote =
    message.mode === 'general'
      ? '<div class="assistant-general-note">通用回答 · 未使用协作台数据</div>'
      : '';
  const followups =
    message.role === 'assistant' && Array.isArray(message.followups) && message.followups.length
      ? `<div class="assistant-followups"><span>你还可以问</span>${message.followups.map((question) => `<button type="button" data-action="assistant-follow-up" data-question="${esc(question)}">${esc(question)}</button>`).join('')}</div>`
      : '';
  const feedback =
    message.role === 'assistant' && message.id
      ? `<div class="assistant-feedback"><span>这个回答有帮助吗？</span><button type="button" class="${message.feedback?.rating === 'up' ? 'active' : ''}" data-action="assistant-feedback-up" data-id="${message.id}" aria-label="有帮助">👍</button><button type="button" class="${message.feedback?.rating === 'down' ? 'active' : ''}" data-action="assistant-feedback-down" data-id="${message.id}" aria-label="没帮助">👎</button></div>`
      : '';
  return `<div class="assistant-message assistant-message-${message.role}">${messageAvatar(message.role)}<div class="assistant-message-body"><span class="assistant-message-author">${message.role === 'assistant' ? '小宣' : '我'}</span><p>${esc(message.content).replace(/\n/g, '<br>')}</p>${attachmentMarkup}${message.role === 'assistant' ? `<button class="ghost copy-answer" type="button" data-action="assistant-copy" data-index="${messages.indexOf(message)}">复制回答</button>${isTaskManager(S.me) ? `<button class="ghost" type="button" data-action="assistant-task-draft" data-index="${messages.indexOf(message)}">填入任务草稿</button>` : ''}` + generalNote + evidence + links + followups + feedback : ''}</div></div>`;
}

function selectedFileMarkup() {
  return selectedAssistantFiles
    .map(
      (file, index) =>
        `<span class="assistant-selected-file">📎 ${esc(file.name)}<button type="button" data-action="assistant-remove-file" data-index="${index}" aria-label="移除附件 ${esc(file.name)}" ${pending ? 'disabled' : ''}>×</button></span>`,
    )
    .join('');
}

function refreshSelectedFiles() {
  const list = $('.assistant-selected-files');
  if (list) list.innerHTML = selectedFileMarkup();
}

export function addAssistantFiles(files) {
  if (pending || settings?.source === 'none') throw Error('当前无法添加小宣附件');
  const incoming = [...(files || [])];
  if (!incoming.length) return;
  if (selectedAssistantFiles.length + incoming.length > 5)
    throw Error('小宣每次提问最多上传 5 个附件');
  for (const file of incoming) {
    if (!/\.(pdf|docx|pptx|xlsx|png|jpe?g|gif|webp)$/i.test(file.name))
      throw Error(`${file.name} 的文件格式不支持`);
    if (!file.size || file.size > 10 * 1024 * 1024)
      throw Error(`${file.name} 必须是非空文件，且不超过 10 MiB`);
  }
  selectedAssistantFiles = [...selectedAssistantFiles, ...incoming];
  refreshSelectedFiles();
}

export function selectAssistantFiles(input) {
  const files = [...(input.files || [])];
  input.value = '';
  addAssistantFiles(files);
}

function conversationItem(conversation) {
  const active = activeConversation?.id === conversation.id;
  return `<div class="assistant-history-item ${active ? 'active' : ''}"><button type="button" class="assistant-history-open" data-action="assistant-select-conversation" data-id="${conversation.id}" ${pending ? 'disabled' : ''}><strong>${esc(conversation.title || '新对话')}</strong><span>${esc(conversation.preview || '还没有消息')}</span><small>${conversation.updatedAt ? fmt(conversation.updatedAt) : ''}</small></button><button type="button" class="assistant-history-delete" data-action="assistant-delete-conversation" data-id="${conversation.id}" aria-label="删除对话 ${esc(conversation.title || '新对话')}" title="删除对话" ${pending ? 'disabled' : ''}>×</button></div>`;
}

function settingsStatus() {
  if (!settings) return '正在读取模型设置…';
  if (settings.source === 'browser') return `${settings.model} · 本机校园网直连`;
  if (settings.source === 'personal') return `${settings.model} · 个人配置`;
  if (settings.source === 'server') return `${settings.model} · 共享配置`;
  return '尚未配置模型';
}

function assistantWorkspaceMarkup() {
  const conversation = messages.length
    ? messages.map(messageMarkup).join('')
    : `<div class="assistant-empty assistant-page-empty"><div class="assistant-avatar" aria-hidden="true">${xiaoxuanPortrait()}</div><strong>你好，我是小宣</strong><p>开启一段新对话吧。我可以查询协作台、参考工作资料，也能回答简单的日常问题。</p><div class="assistant-suggestions">${suggestions()
        .map(
          (question) =>
            `<button type="button" data-action="assistant-fill" data-question="${esc(question)}">${esc(question)}</button>`,
        )
        .join('')}</div></div>`;
  const configurationNotice =
    settings?.source === 'none'
      ? '<div class="assistant-config-notice"><strong>先完成个人模型设置</strong><span>填写 API Key、请求地址和模型名称后即可开始对话。</span><button type="button" data-action="assistant-settings">立即设置</button></div>'
      : settings?.source === 'server'
        ? '<div class="assistant-config-notice is-soft"><span>当前使用服务器共享模型，全体成员今日共用 1000 万 token 额度。填写个人 API Key 后不受站内额度限制。</span></div>'
        : '';
  const pendingMessage = pending
    ? `<div class="assistant-message assistant-message-assistant assistant-thinking ${streamingAnswer ? 'is-streaming' : ''}">${messageAvatar('assistant')}<div class="assistant-message-body"><span class="assistant-message-author">小宣</span><p id="assistant-stream-output">${streamingAnswer ? esc(streamingAnswer).replace(/\n/g, '<br>') : esc(streamingStatus || '正在连接模型…')}</p></div></div>`
    : '';
  const retry = lastFailedQuestion
    ? '<button type="button" class="assistant-retry" data-action="assistant-retry">再次尝试</button>'
    : '';
  const usage = settings?.usage;
  const usageLabel =
    usage?.scope === 'shared'
      ? `共享额度：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} / ${Number(usage.dailyTokenLimit || 10000000).toLocaleString()} tokens`
      : usage?.scope === 'personal'
        ? `个人 Key：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} tokens · 不设站内上限`
        : '';
  const sendButton = pending
    ? '<button class="danger assistant-stop" type="button" data-action="assistant-stop">停止生成</button>'
    : `<button class="primary" type="submit" ${settings?.source === 'none' ? 'disabled' : ''}>发送</button>`;
  return `<div class="assistant-workspace"><aside class="assistant-history-panel"><div class="assistant-history-brand"><button type="button" data-action="assistant-back" aria-label="返回协作台">←</button><div class="assistant-avatar" aria-hidden="true">${xiaoxuanPortrait()}</div><div><strong>问问小宣</strong><span>宣传部协作助手</span></div></div><button type="button" class="assistant-new-conversation" data-action="assistant-new-conversation" ${pending ? 'disabled' : ''}>＋ 开启新对话</button><div class="assistant-history-list">${conversations.length ? conversations.map(conversationItem).join('') : '<div class="assistant-history-empty">还没有历史对话</div>'}</div><div class="assistant-provider-summary"><span>${esc(settingsStatus())}</span>${usageLabel ? `<small>${esc(usageLabel)}</small>` : ''}<button type="button" data-action="assistant-settings">模型设置</button></div></aside><button type="button" class="assistant-history-backdrop" data-action="assistant-toggle-history" aria-label="关闭对话记录"></button><main class="assistant-chat-panel"><header class="assistant-chat-header"><button type="button" class="assistant-mobile-history" data-action="assistant-toggle-history" aria-label="打开对话记录" aria-expanded="false">☰</button><div><span>当前对话</span><h1>${esc(activeConversation?.title || '新对话')}</h1></div><div class="assistant-chat-header-actions"><span>${esc(settings?.model || '未配置模型')}</span><button type="button" data-action="assistant-settings">⚙ 设置</button></div></header>${entryContext?.taskId ? `<div class="assistant-task-context">当前关联任务：<button data-action="assistant-navigate" data-hash="#task/${entryContext.taskId}">${esc(S.detail?.id === entryContext.taskId ? S.detail.title : '查看任务')}</button></div>` : ''}${configurationNotice}<div class="sr-only" id="assistant-reader-status" role="status" aria-live="polite" aria-atomic="true">${esc(announcement)}</div><div class="assistant-conversation assistant-page-conversation" role="log" aria-live="off">${conversation}${pendingMessage}</div><button type="button" id="assistant-latest" class="assistant-latest" data-action="assistant-latest" hidden>查看最新回答 ↓</button><form class="assistant-form assistant-page-form" data-form="assistant"><label class="sr-only" for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="输入问题，或添加附件后发送" ${pending || settings?.source === 'none' ? 'disabled' : ''}>${pending ? '' : esc(lastFailedQuestion)}</textarea>${sendButton}</div><div class="assistant-attachment-controls"><label class="assistant-attach-button">＋ 添加附件<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple ${pending || settings?.source === 'none' ? 'disabled' : ''}></label><span>最多 5 个，单个不超过 10 MiB；${settings?.preferences?.visionEnabled ? '图片、DOCX 内嵌图片及扫描 PDF 页面会发送给当前模型' : '图片和扫描件暂不识别内容'}</span><span>文件或图片可直接拖到聊天区</span><span>Enter 发送 · Shift+Enter 换行</span></div><div class="assistant-selected-files">${selectedFileMarkup()}</div><div class="form-error" role="alert">${esc(lastError)}${retry}</div><p class="assistant-privacy-note">只向模型发送你允许的对话、协作台数据、附件文字${settings?.preferences?.visionEnabled ? '和本轮图片（含 DOCX 内嵌图及扫描 PDF 页面）' : ''}；附件原件保存在协作台；${settings?.source === 'browser' ? '模型请求从本机浏览器发出，配置跟随账号同步，Key 在服务器加密保存；对话仍保存在协作台。' : '模型请求由服务器发出，个人 Key 在服务端加密保存。'}</p></form></main></div>`;
}

function renderAssistantWorkspace() {
  const previous = $('.assistant-page-conversation');
  const follow = renderedConversationId !== activeConversation?.id || isNearBottom(previous);
  const oldTop = previous?.scrollTop || 0;
  $('#app').innerHTML = assistantWorkspaceMarkup();
  renderedConversationId = activeConversation?.id;
  const conversation = $('.assistant-page-conversation');
  if (conversation) conversation.scrollTop = follow ? conversation.scrollHeight : oldTop;
  const latest = document.getElementById?.('assistant-latest');
  if (latest) latest.hidden = follow;
  if (!pending && settings?.source !== 'none')
    $('#assistant-question')?.focus({ preventScroll: true });
}

async function loadConversation(selectedId) {
  const result = await api(
    '/api/assistant/conversations/' + encodeURIComponent(selectedId || activeConversation?.id),
  );
  activeConversation = result.conversation;
  messages = Array.isArray(result.messages) ? result.messages : [];
}

async function ensureConversation() {
  if (activeConversation && conversations.some((item) => item.id === activeConversation.id)) {
    await loadConversation(activeConversation.id);
    return;
  }
  if (conversations.length) {
    await loadConversation(conversations[0].id);
    return;
  }
  const result = await api('/api/assistant/conversations', 'POST', {});
  activeConversation = result.conversation;
  messages = [];
  conversations = [result.conversation];
}

export async function openAssistantWorkspace() {
  selectedAssistantFiles = [];
  $('#app').innerHTML = '<div class="loading">正在打开小宣工作区…</div>';
  try {
    const [conversationResult, settingsResult] = await Promise.all([
      api('/api/assistant/conversations'),
      api('/api/assistant/settings'),
    ]);
    conversations = conversationResult.conversations || [];
    settings = settingsResult;
    clearBrowserModel(S.me.id);
    await ensureConversation();
    lastError = '';
  } catch (error) {
    settings = {
      source: 'none',
      configured: false,
      apiKeyConfigured: false,
      baseUrl: '',
      model: '',
    };
    lastError = error.message || '暂时无法打开小宣';
  }
  renderAssistantWorkspace();
}

export function resetAssistant() {
  currentRequest?.abort();
  conversations = [];
  activeConversation = null;
  messages = [];
  settings = null;
  pending = false;
  lastError = '';
  lastFailedQuestion = '';
  selectedAssistantFiles = [];
  streamingAnswer = '';
  streamingStatus = '';
  announcement = '';
  currentRequest = null;
  entryContext = null;
  returnHash = '#all';
}

export async function handleAssistantAction(action, button) {
  if (action === 'assistant-remove-file') {
    selectedAssistantFiles.splice(Number(button.dataset.index), 1);
    refreshSelectedFiles();
    return true;
  }
  if (action === 'assistant-copy') {
    const message = messages[Number(button.dataset.index)];
    if (!message || message.role !== 'assistant') return true;
    try {
      if (!navigator.clipboard?.writeText) throw Error();
      await navigator.clipboard.writeText(message.content);
      notify('回答已复制');
    } catch {
      modal(
        '复制回答',
        `<p class="small">当前浏览器限制自动复制，请全选后按 Ctrl+C 或长按复制。</p><textarea class="copy-answer-text" readonly>${esc(message.content)}</textarea>`,
      );
      document.querySelector('.copy-answer-text')?.select();
    }
    return true;
  }
  if (action === 'assistant-task-draft') {
    const message = messages[Number(button.dataset.index)];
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
    entryContext = contextBeforeAssistant();
    returnHash = location.hash && location.hash !== '#assistant' ? location.hash : '#all';
    if (location.hash === '#assistant') await navigate();
    else location.hash = 'assistant';
    return true;
  }
  if (action === 'assistant-back') {
    location.hash = safeHash(returnHash) || '#all';
    return true;
  }
  if (action === 'assistant-new-conversation') {
    selectedAssistantFiles = [];
    if (activeConversation && messages.length === 0) {
      entryContext = { view: 'assistant' };
      lastError = '';
      lastFailedQuestion = '';
      streamingAnswer = '';
      streamingStatus = '';
      renderAssistantWorkspace();
      $('.assistant-workspace')?.classList?.remove?.('show-history');
      $('#assistant-question')?.focus?.();
      return true;
    }
    const result = await api('/api/assistant/conversations', 'POST', {});
    activeConversation = result.conversation;
    conversations = [
      result.conversation,
      ...conversations.filter((item) => item.id !== result.conversation.id),
    ];
    messages = [];
    entryContext = { view: 'assistant' };
    lastError = '';
    lastFailedQuestion = '';
    streamingAnswer = '';
    streamingStatus = '';
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-select-conversation') {
    selectedAssistantFiles = [];
    await loadConversation(button.dataset.id);
    entryContext = { view: 'assistant' };
    lastError = '';
    lastFailedQuestion = '';
    streamingAnswer = '';
    streamingStatus = '';
    renderAssistantWorkspace();
    return true;
  }
  if (action === 'assistant-delete-conversation') {
    const conversation = conversations.find((item) => item.id === button.dataset.id);
    if (!conversation) return true;
    modal(
      '删除对话',
      `<form data-form="assistant-conversation-delete" data-id="${conversation.id}"><div class="notice">删除后，这段对话及其中的全部消息将无法恢复。</div><p><strong>${esc(conversation.title || '新对话')}</strong></p>${formEnd('确认删除')}</form>`,
    );
    return true;
  }
  if (action === 'assistant-settings') {
    modal('小宣模型设置', settingsForm(settings), true, 'dialog-assistant-settings');
    return true;
  }
  if (action === 'assistant-remove-settings' || action === 'assistant-remove-browser-settings') {
    if (settings?.source === 'browser' || action === 'assistant-remove-browser-settings') {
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
      input.focus();
    }
    return true;
  }
  if (action === 'assistant-retry') {
    if (lastFailedQuestion) await submitQuestion({ question: lastFailedQuestion });
    return true;
  }
  if (action === 'assistant-stop') {
    currentRequest?.abort();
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
    const message = messages.find((item) => item.id === button.dataset.id);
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
    const ready = result.files.filter((item) => item.status === 'ready').length;
    notify(`资料索引已更新：${ready} 个文件可检索`);
    return true;
  }
  if (action === 'assistant-quality') {
    const quality = await api('/api/assistant/quality');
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
  const files = [...selectedAssistantFiles];
  const question =
    String(data.question || '').trim() || (files.length ? '请概述我上传的附件。' : '');
  if (pending || settings?.source === 'none') return;
  if (!question) {
    lastError = '请输入问题或添加附件';
    renderAssistantWorkspace();
    return;
  }
  if (!activeConversation) await ensureConversation();
  const userMessage = {
    role: 'user',
    content: question,
    attachments: files.map((file) => ({ original_name: file.name })),
  };
  messages.push(userMessage);
  pending = true;
  lastError = '';
  lastFailedQuestion = '';
  streamingAnswer = '';
  streamingStatus = files.length ? '正在上传并读取附件…' : '正在连接模型…';
  announcement = streamingStatus;
  const request = new AbortController();
  currentRequest = request;
  renderAssistantWorkspace();
  try {
    const localConfig = settings?.source === 'browser' ? await browserModel(request.signal) : null;
    const payload = {
      question,
      conversationId: activeConversation.id,
      context: entryContext || { view: 'assistant' },
      stream: true,
      ...(localConfig ? { transport: 'browser', browserRevision: localConfig.revision } : {}),
    };
    const requestBody = files.length ? new FormData() : payload;
    if (files.length) {
      requestBody.append('payload', JSON.stringify(payload));
      files.forEach((file) => requestBody.append('attachments', file, file.name));
    }
    const result = await apiStream(
      '/api/assistant/chat',
      requestBody,
      (event) => {
        if (event.type === 'browser-provider-request') {
          void relayBrowserModel(event, localConfig, request.signal, files);
          return;
        }
        if (event.type === 'status' && typeof event.message === 'string') {
          streamingStatus = event.message;
          announcement = streamingStatus;
          const readerStatus = $('#assistant-reader-status');
          if (readerStatus) readerStatus.textContent = announcement;
          if (!streamingAnswer) {
            const output = $('#assistant-stream-output');
            if (output) output.textContent = streamingStatus;
          }
          return;
        }
        if (event.type !== 'delta' || typeof event.content !== 'string') return;
        const conversation = $('.assistant-page-conversation');
        const follow = isNearBottom(conversation);
        if (!streamingAnswer) {
          announcement = '小宣正在生成回答';
          const readerStatus = $('#assistant-reader-status');
          if (readerStatus) readerStatus.textContent = announcement;
        }
        streamingAnswer += event.content;
        const output = $('#assistant-stream-output');
        if (output) output.innerHTML = esc(streamingAnswer).replace(/\n/g, '<br>');
        if (conversation && follow) conversation.scrollTop = conversation.scrollHeight;
        const latest = document.getElementById?.('assistant-latest');
        if (latest) latest.hidden = follow;
      },
      { signal: request.signal },
    );
    userMessage.id = result.userMessageId;
    userMessage.attachments = result.attachments || [];
    messages.push({
      id: result.messageId,
      role: 'assistant',
      content: result.answer,
      sources: result.sources,
      actions: result.actions,
      followups: result.followups,
      mode: result.mode,
    });
    activeConversation = {
      ...activeConversation,
      title: result.conversationTitle,
      preview: result.answer,
      updatedAt: new Date().toISOString(),
    };
    conversations = [
      activeConversation,
      ...conversations.filter((item) => item.id !== activeConversation.id),
    ];
    if (result.usage && settings) settings.usage = result.usage;
    lastFailedQuestion = '';
    selectedAssistantFiles = [];
    announcement = '小宣回答已完成';
  } catch (error) {
    if (messages.at(-1)?.role === 'user' && messages.at(-1)?.content === question) messages.pop();
    lastFailedQuestion = question;
    lastError =
      error.name === 'AbortError'
        ? '已停止生成，问题已保留，可以再次尝试'
        : error.message || '小宣暂时无法回答，请稍后重试';
    announcement = lastError;
  } finally {
    request.abort();
    if (currentRequest === request) currentRequest = null;
    pending = false;
    streamingAnswer = '';
    streamingStatus = '';
    renderAssistantWorkspace();
  }
}

export async function submitAssistantForm(form, data) {
  const type = form.dataset.form;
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
    if (!localMode && settings?.source === 'browser' && !String(data.apiKey || '').trim())
      throw Error('切换到服务器模式时，请重新填写用于服务器请求的 Key');
    settings = await api('/api/assistant/settings', 'PUT', payload);
    clearBrowserModel(S.me.id);
    const keyInput = form.querySelector?.('[name="apiKey"]');
    if (keyInput) keyInput.value = '';
    let connection;
    try {
      connection = localMode
        ? await testBrowserModel(await browserModel())
        : await api('/api/assistant/settings/test', 'POST', {});
    } catch (error) {
      form.querySelector('.form-error').textContent =
        `设置已保存；本次连接检测未确认可用：${error.message}。可重试检测或直接提问。`;
      renderAssistantWorkspace();
      return;
    }
    $('#dialog')?.close();
    notify(`模型设置已保存，接口已响应（${connection.latencyMs} ms）；可发送问题验证回答`);
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-settings-delete' || type === 'assistant-browser-settings-delete') {
    settings = await api(
      type === 'assistant-browser-settings-delete'
        ? '/api/assistant/browser-settings'
        : '/api/assistant/settings',
      'DELETE',
      {},
    );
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
    const message = messages.find((item) => item.id === form.dataset.id);
    if (message) message.feedback = result.feedback;
    $('#dialog')?.close();
    notify('感谢反馈，我会据此改进');
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-conversation-delete') {
    const selectedId = form.dataset.id;
    await api('/api/assistant/conversations/' + encodeURIComponent(selectedId), 'DELETE', {});
    conversations = conversations.filter((item) => item.id !== selectedId);
    if (activeConversation?.id === selectedId) {
      activeConversation = conversations[0] || null;
      messages = [];
      await ensureConversation();
    }
    $('#dialog')?.close();
    notify('对话已删除');
    renderAssistantWorkspace();
  }
}
