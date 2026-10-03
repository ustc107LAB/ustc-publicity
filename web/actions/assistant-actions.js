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
import { settingsForm, updateSettingsTransport } from '../views/assistant-settings.js';
import { draftTaskFromAssistant } from './task-actions.js';
import { isTaskManager } from '../ui.js';

const assistantState = {
  conversations: [],
  activeConversation: null,
  messages: [],
  settings: null,
  pending: false,
  lastError: '',
  lastFailedQuestion: '',
  selectedAssistantFiles: [],
  streamingAnswer: '',
  streamingStatus: '',
  announcement: '',
  currentRequest: null,
  entryContext: null,
  returnHash: '#all',
  renderedConversationId: null,
  assistantEpoch: 0,
};
const questionDrafts = new Map();
export function preserveAssistantQuestion(value) {
  if (assistantState.activeConversation && !assistantState.pending)
    questionDrafts.set(assistantState.activeConversation.id, String(value || ''));
}
const operationMode = () =>
  assistantState.activeConversation?.operationMode ||
  assistantState.activeConversation?.operation_mode ||
  'chat';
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
  if (assistantState.entryContext?.taskId)
    return [
      '这个任务还缺几人？',
      '我在这个任务中进展如何？',
      '交付前要检查什么？',
      '帮我检查这份稿件',
      '帮我核对修订稿',
      '投稿前还要检查什么？',
    ];
  return [
    '我有哪些待办？',
    '帮我根据活动通知起草任务',
    '帮我检查稿件',
    '帮我核对修订稿',
    '帮我整理本周工作',
    '哪些成果等我审核？',
    '新成员如何提交成果？',
    '我累计工作了多久？',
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
  const proposal = message.proposal;
  const proposalMarkup = proposal
    ? `<section class="assistant-work-proposal" data-id="${esc(proposal.id)}"><strong>待确认操作 · ${esc(proposal.label || proposal.action)}</strong><pre>${esc(proposal.preview)}</pre>${proposal.targetHref ? `<button type="button" data-action="assistant-navigate" data-hash="${esc(proposal.targetHref)}">先查看任务或成果 →</button>` : ''}${proposal.status === 'pending' ? `${proposal.checklist?.length ? `<label class="assistant-work-check"><input type="checkbox"> 我已完成交付清单：${esc(proposal.checklist.join('；'))}</label>` : ''}<div class="row wrap"><button type="button" class="primary" data-action="assistant-work-confirm" data-id="${esc(proposal.id)}">确认${esc(proposal.label || '执行')}</button><button type="button" data-action="assistant-work-reject" data-id="${esc(proposal.id)}">取消此操作</button></div><small>请在 ${fmt(proposal.expiresAt)} 前确认；确认时会重新检查权限和任务状态。</small>` : `<p class="muted">${esc(proposal.status === 'failed' && proposal.result?.error ? proposal.result.error : { executing: '正在处理，请刷新查看结果', executed: '已执行', rejected: '已取消', failed: '执行失败，请重新生成方案', expired: '已过期，请重新生成方案' }[proposal.status] || proposal.status)}</p>${proposal.result?.href ? `<button type="button" data-action="assistant-navigate" data-hash="${esc(proposal.result.href)}">查看任务 →</button>` : ''}`}</section>`
    : '';
  return `<div class="assistant-message assistant-message-${message.role}">${messageAvatar(message.role)}<div class="assistant-message-body"><span class="assistant-message-author">${message.role === 'assistant' ? '小宣' : '我'}</span><p>${proposal ? '请核对以下操作内容；确认前不会执行。' : esc(message.content).replace(/\n/g, '<br>')}</p>${attachmentMarkup}${message.role === 'assistant' ? `<button class="ghost copy-answer" type="button" data-action="assistant-copy" data-index="${assistantState.messages.indexOf(message)}">复制回答</button>${isTaskManager(S.me) && !proposal ? `<button class="ghost" type="button" data-action="assistant-task-draft" data-index="${assistantState.messages.indexOf(message)}">填入任务草稿</button>` : ''}` + proposalMarkup + generalNote + evidence + links + followups + feedback : ''}</div></div>`;
}

function selectedFileMarkup() {
  return assistantState.selectedAssistantFiles
    .map(
      (file, index) =>
        `<span class="assistant-selected-file">📎 ${esc(file.name)}<button type="button" data-action="assistant-remove-file" data-index="${index}" aria-label="移除附件 ${esc(file.name)}" ${assistantState.pending ? 'disabled' : ''}>×</button></span>`,
    )
    .join('');
}

function refreshSelectedFiles() {
  const list = $('.assistant-selected-files');
  if (list) list.innerHTML = selectedFileMarkup();
}

export function addAssistantFiles(files) {
  if (assistantState.pending || assistantState.settings?.source === 'none')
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

function conversationItem(conversation) {
  const active = assistantState.activeConversation?.id === conversation.id;
  return `<div class="assistant-history-item ${active ? 'active' : ''}"><button type="button" class="assistant-history-open" data-action="assistant-select-conversation" data-id="${conversation.id}" ${assistantState.pending ? 'disabled' : ''}><strong>${esc(conversation.title || '新对话')}</strong><span>${esc(conversation.preview || '还没有消息')}</span><small>${conversation.updatedAt ? fmt(conversation.updatedAt) : ''}</small></button><button type="button" class="assistant-history-delete" data-action="assistant-delete-conversation" data-id="${conversation.id}" aria-label="删除对话 ${esc(conversation.title || '新对话')}" title="删除对话" ${assistantState.pending ? 'disabled' : ''}>×</button></div>`;
}

function settingsStatus() {
  if (!assistantState.settings) return '正在读取模型设置…';
  if (assistantState.settings.source === 'browser')
    return `${assistantState.settings.model} · 本机校园网直连`;
  if (assistantState.settings.source === 'personal')
    return `${assistantState.settings.model} · 个人配置`;
  if (assistantState.settings.source === 'server')
    return `${assistantState.settings.model} · 共享配置`;
  return '尚未配置模型';
}

function assistantWorkspaceMarkup() {
  const work = operationMode() === 'work';
  const modeLocked = assistantState.pending || assistantState.messages.length > 0;
  const visibleConversations = assistantState.conversations.filter(
    (item) => (item.operationMode || 'chat') === operationMode(),
  );
  const modeSwitch = `<div class="assistant-mode-switch" role="group" aria-label="小宣模式" title="${modeLocked ? '当前对话已开始；开启新对话后可切换模式' : '选择新对话的模式'}"><button type="button" data-action="assistant-mode" data-mode="chat" aria-pressed="${!work}" ${modeLocked ? 'disabled' : ''}>Chat</button><button type="button" data-action="assistant-mode" data-mode="work" aria-pressed="${work}" ${modeLocked ? 'disabled' : ''}>Work</button></div>`;
  const conversation = assistantState.messages.length
    ? assistantState.messages.map(messageMarkup).join('')
    : `<div class="assistant-empty assistant-page-empty"><div class="assistant-avatar" aria-hidden="true">${xiaoxuanPortrait()}</div><strong>你好，我是小宣</strong><p>${work ? '告诉我你想发布、修改、接取、提交或审核哪项任务。我会先整理操作内容，等你核对并确认。' : '开启一段新对话吧。我可以查询协作台、参考工作资料，也能回答简单的日常问题。'}</p><div class="assistant-suggestions">${(work
        ? [
            '发布一个新任务',
            '修改这个任务的截止时间',
            '接取一个岗位',
            '提交我已完成的工作',
            '审核待办成果',
            '根据文字和图片写一篇新闻稿',
            '帮我写一篇公众号推文',
          ]
        : suggestions()
      )
        .map(
          (question) =>
            `<button type="button" data-action="assistant-fill" data-question="${esc(question)}">${esc(question)}</button>`,
        )
        .join('')}</div></div>`;
  const configurationNotice =
    assistantState.settings?.source === 'none'
      ? '<div class="assistant-config-notice"><strong>先完成个人模型设置</strong><span>填写 API Key、请求地址和模型名称后即可开始对话。</span><button type="button" data-action="assistant-settings">立即设置</button></div>'
      : assistantState.settings?.source === 'server'
        ? '<div class="assistant-config-notice is-soft"><span>当前使用服务器共享模型，全体成员今日共用 1000 万 token 额度。填写个人 API Key 后不受站内额度限制。</span></div>'
        : '';
  const pendingMessage = assistantState.pending
    ? `<div class="assistant-message assistant-message-assistant assistant-thinking ${assistantState.streamingAnswer ? 'is-streaming' : ''}">${messageAvatar('assistant')}<div class="assistant-message-body"><span class="assistant-message-author">小宣</span><p id="assistant-stream-output">${assistantState.streamingAnswer ? esc(assistantState.streamingAnswer).replace(/\n/g, '<br>') : esc(assistantState.streamingStatus || '正在连接模型…')}</p></div></div>`
    : '';
  const retry = assistantState.lastFailedQuestion
    ? '<button type="button" class="assistant-retry" data-action="assistant-retry">再次尝试</button>'
    : '';
  const usage = assistantState.settings?.usage;
  const usageLabel =
    usage?.scope === 'shared'
      ? `共享额度：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} / ${Number(usage.dailyTokenLimit || 10000000).toLocaleString()} tokens`
      : usage?.scope === 'personal'
        ? `个人 Key：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} tokens · 不设站内上限`
        : '';
  const sendButton = assistantState.pending
    ? '<button class="danger assistant-stop" type="button" data-action="assistant-stop">停止生成</button>'
    : `<button class="primary" type="submit" ${assistantState.settings?.source === 'none' ? 'disabled' : ''}>发送</button>`;
  return `<div class="assistant-workspace"><aside class="assistant-history-panel"><div class="assistant-history-brand"><button type="button" data-action="assistant-back" aria-label="返回协作台">←</button><div class="assistant-avatar" aria-hidden="true">${xiaoxuanPortrait()}</div><div><strong>问问小宣</strong><span>宣传部协作助手</span></div></div><button type="button" class="assistant-new-conversation" data-action="assistant-new-conversation" ${assistantState.pending ? 'disabled' : ''}>＋ 开启新对话</button><div class="assistant-history-list">${visibleConversations.length ? visibleConversations.map(conversationItem).join('') : '<div class="assistant-history-empty">还没有历史对话</div>'}</div><div class="assistant-provider-summary"><span>${esc(settingsStatus())}</span>${usageLabel ? `<small>${esc(usageLabel)}</small>` : ''}<button type="button" data-action="assistant-settings">模型设置</button></div></aside><button type="button" class="assistant-history-backdrop" data-action="assistant-toggle-history" aria-label="关闭对话记录"></button>${modeSwitch}<main class="assistant-chat-panel"><header class="assistant-chat-header"><button type="button" class="assistant-mobile-history" data-action="assistant-toggle-history" aria-label="打开对话记录" aria-expanded="false">☰</button><div><span>当前对话</span><h1>${esc(assistantState.activeConversation?.title || '新对话')}</h1></div><div class="assistant-chat-header-actions"><span>${esc(assistantState.settings?.model || '未配置模型')}</span><button type="button" data-action="assistant-settings">⚙ 设置</button></div></header>${assistantState.entryContext?.taskId ? `<div class="assistant-task-context">当前关联任务：<button data-action="assistant-navigate" data-hash="#task/${assistantState.entryContext.taskId}">${esc(S.detail?.id === assistantState.entryContext.taskId ? S.detail.title : '查看任务')}</button></div>` : ''}${configurationNotice}<div class="sr-only" id="assistant-reader-status" role="status" aria-live="polite" aria-atomic="true">${esc(assistantState.announcement)}</div><div class="assistant-conversation assistant-page-conversation" role="log" aria-live="off">${conversation}${pendingMessage}</div><button type="button" id="assistant-latest" class="assistant-latest" data-action="assistant-latest" hidden>查看最新回答 ↓</button><form class="assistant-form assistant-page-form" data-form="assistant"><label class="sr-only" for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="${work ? '描述任务操作，或告诉小宣要写的推文、新闻稿' : '输入问题，或添加附件后发送'}" ${assistantState.pending || assistantState.settings?.source === 'none' ? 'disabled' : ''}>${assistantState.pending ? '' : esc(questionDrafts.get(assistantState.activeConversation?.id) ?? assistantState.lastFailedQuestion)}</textarea>${sendButton}</div><div class="assistant-attachment-controls"><label class="assistant-attach-button">＋ 添加附件<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple ${assistantState.pending || assistantState.settings?.source === 'none' ? 'disabled' : ''}></label><span>附件最多 5 个，单个不超过 10 MiB；${assistantState.settings?.preferences?.visionEnabled ? '识图已开启，图片和扫描件会发送给当前模型（需模型支持）' : '识图未开启，图片和扫描件无法读取内容'}${work ? '；文稿可下载 Word、PDF 草稿，任务或成果附件在确认操作后提交' : ''}</span></div><div class="assistant-selected-files">${selectedFileMarkup()}</div><div class="form-error" role="alert">${esc(assistantState.lastError)}${retry}</div></form></main></div>`;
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

async function loadConversation(selectedId) {
  const epoch = assistantState.assistantEpoch;
  const result = await api(
    '/api/assistant/conversations/' +
      encodeURIComponent(selectedId || assistantState.activeConversation?.id),
  );
  if (epoch !== assistantState.assistantEpoch) return;
  assistantState.activeConversation = result.conversation;
  assistantState.messages = Array.isArray(result.messages) ? result.messages : [];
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
    await loadConversation(button.dataset.id);
    if (!isCurrent()) return true;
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
  if (assistantState.pending) return;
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
    request.abort();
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
