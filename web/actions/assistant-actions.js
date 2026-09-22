import { api, apiStream } from '../api.js';
import {
  browserModel,
  clearBrowserModel,
  saveBrowserModel,
  withBrowserModel,
  testBrowserModel,
  relayBrowserModel,
} from '../browser-model.js';
import { navigate } from '../router.js';
import { S } from '../state.js';
import { $, esc, fmt, notify } from '../ui.js';
import { formEnd, modal } from './shared.js';

let conversations = [];
let activeConversation = null;
let messages = [];
let settings = null;
let pending = false;
let lastError = '';
let lastFailedQuestion = '';
let streamingAnswer = '';
let streamingStatus = '';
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
  return /^#(?:all|mine|materials|notifications|review|team|account|assistant|task\/[a-f0-9-]{36}(?:\/claim\/[a-f0-9-]{36})?(?:\/submission\/[a-f0-9-]{36})?|materials\/[a-f0-9-]{36})$/i.test(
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
    return ['这个任务还缺几人？', '我在这个任务中的进度是什么？', '这个任务什么时候截止？'];
  return ['我有哪些待办？', '按照工作资料帮我润色通知', '为什么天空是蓝色的？'];
}

function messageMarkup(message) {
  const sources = Array.isArray(message.sources) ? message.sources : [];
  const actions = Array.isArray(message.actions)
    ? message.actions
        .map((item) => ({ ...item, href: safeHash(item.href) }))
        .filter((item) => item.href)
    : [];
  const evidence = sources.length
    ? `<div class="assistant-evidence"><span>回答依据</span><div>${sources
        .map((item) => {
          const label = item.kind === 'live' ? '实时' : item.kind === 'material' ? '资料' : '规则';
          const href = safeSourceHref(item.href);
          const content = `${label} · ${esc(item.title)}`;
          return href
            ? `<a class="assistant-source ${item.kind === 'live' ? 'is-live' : item.kind === 'material' ? 'is-material' : ''}" href="${esc(href)}" ${href.startsWith('/') ? 'target="_blank" rel="noopener"' : ''} title="${esc(item.id)} · ${item.kind === 'live' ? '查询于' : '更新于'} ${esc(item.updatedAt || '')}">${content}</a>`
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
  return `<div class="assistant-message assistant-message-${message.role}"><span>${message.role === 'assistant' ? '小宣' : '我'}</span><p>${esc(message.content).replace(/\n/g, '<br>')}</p>${message.role === 'assistant' ? `<button class="ghost copy-answer" type="button" data-action="assistant-copy" data-index="${messages.indexOf(message)}">复制回答</button>` + generalNote + evidence + links + followups + feedback : ''}</div>`;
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
    : `<div class="assistant-empty assistant-page-empty"><div class="assistant-avatar" aria-hidden="true">宣</div><strong>你好，我是小宣</strong><p>开启一段新对话吧。我可以查询协作台、参考工作资料，也能回答简单的日常问题。</p><div class="assistant-suggestions">${suggestions()
        .map(
          (question) =>
            `<button type="button" data-action="assistant-fill" data-question="${esc(question)}">${esc(question)}</button>`,
        )
        .join('')}</div></div>`;
  const configurationNotice =
    settings?.source === 'none'
      ? '<div class="assistant-config-notice"><strong>先完成个人模型设置</strong><span>填写 API Key、请求地址和模型名称后即可开始对话。</span><button type="button" data-action="assistant-settings">立即设置</button></div>'
      : settings?.source === 'server'
        ? '<div class="assistant-config-notice is-soft"><span>当前使用服务器共享模型，全体成员今日共用 100 万 token 额度。填写个人 API Key 后不受站内额度限制。</span></div>'
        : '';
  const pendingMessage = pending
    ? `<div class="assistant-message assistant-message-assistant assistant-thinking ${streamingAnswer ? 'is-streaming' : ''}"><span>小宣</span><p id="assistant-stream-output">${streamingAnswer ? esc(streamingAnswer).replace(/\n/g, '<br>') : esc(streamingStatus || '正在连接模型…')}</p></div>`
    : '';
  const retry = lastFailedQuestion
    ? '<button type="button" class="assistant-retry" data-action="assistant-retry">再次尝试</button>'
    : '';
  const usage = settings?.usage;
  const usageLabel =
    usage?.scope === 'shared'
      ? `共享额度：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} / ${Number(usage.dailyTokenLimit || 1000000).toLocaleString()} tokens`
      : usage?.scope === 'personal'
        ? `个人 Key：今日约 ${Number(usage.totalTokens || 0).toLocaleString()} tokens · 不设站内上限`
        : '';
  const sendButton = pending
    ? '<button class="danger assistant-stop" type="button" data-action="assistant-stop">停止生成</button>'
    : `<button class="primary" type="submit" ${settings?.source === 'none' ? 'disabled' : ''}>发送</button>`;
  return `<div class="assistant-workspace"><aside class="assistant-history-panel"><div class="assistant-history-brand"><button type="button" data-action="assistant-back" aria-label="返回协作台">←</button><div class="assistant-avatar" aria-hidden="true">宣</div><div><strong>问问小宣</strong><span>宣传部协作助手</span></div></div><button type="button" class="assistant-new-conversation" data-action="assistant-new-conversation" ${pending ? 'disabled' : ''}>＋ 开启新对话</button><div class="assistant-history-list">${conversations.length ? conversations.map(conversationItem).join('') : '<div class="assistant-history-empty">还没有历史对话</div>'}</div><div class="assistant-provider-summary"><span>${esc(settingsStatus())}</span>${usageLabel ? `<small>${esc(usageLabel)}</small>` : ''}<button type="button" data-action="assistant-settings">模型设置</button></div></aside><main class="assistant-chat-panel"><header class="assistant-chat-header"><button type="button" class="assistant-mobile-history" data-action="assistant-toggle-history" aria-label="打开对话记录">☰</button><div><span>当前对话</span><h1>${esc(activeConversation?.title || '新对话')}</h1></div><div class="assistant-chat-header-actions"><span>${esc(settings?.model || '未配置模型')}</span><button type="button" data-action="assistant-settings">⚙ 设置</button></div></header>${entryContext?.taskId ? `<div class="assistant-task-context">当前关联任务：<button data-action="assistant-navigate" data-hash="#task/${entryContext.taskId}">${esc(S.detail?.id === entryContext.taskId ? S.detail.title : '查看任务')}</button></div>` : ''}${configurationNotice}<div class="assistant-conversation assistant-page-conversation" role="log" aria-live="polite">${conversation}${pendingMessage}</div><button type="button" id="assistant-latest" class="assistant-latest" data-action="assistant-latest" hidden>查看最新回答 ↓</button><form class="assistant-form assistant-page-form" data-form="assistant"><label class="sr-only" for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="输入问题，按发送与小宣对话" required ${pending || settings?.source === 'none' ? 'disabled' : ''}>${pending ? '' : esc(lastFailedQuestion)}</textarea>${sendButton}</div><div class="form-error" role="alert">${esc(lastError)}${retry}</div><p class="assistant-privacy-note">只向模型发送你允许的对话和协作台数据；${settings?.source === 'browser' ? '模型请求从本机浏览器发出，Key 仅保留在当前标签页；对话仍保存在协作台。' : '模型请求由服务器发出，个人 Key 在服务端加密保存。'}</p></form></main></div>`;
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
  $('#app').innerHTML = '<div class="loading">正在打开小宣工作区…</div>';
  try {
    const [conversationResult, settingsResult] = await Promise.all([
      api('/api/assistant/conversations'),
      api('/api/assistant/settings'),
    ]);
    conversations = conversationResult.conversations || [];
    settings = withBrowserModel(settingsResult, S.me.id);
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

function settingsForm() {
  const local = settings?.source === 'browser';
  const personal = settings?.hasPersonalConfig || local;
  const shared = settings?.hasSharedConfig;
  const preferences = settings?.preferences || {
    answerStyle: 'balanced',
    customInstructions: '',
    shareMaterials: true,
    shareLiveData: true,
    shareHistory: true,
  };
  const providerNotice = local
    ? '本机直连已启用，Key 留空可保留当前标签页中的配置。'
    : personal
      ? '当前使用个人模型配置，不受站内 token 额度限制。API Key 留空表示不更换。'
      : shared
        ? 'API Key 可留空以继续使用共享模型；共享额度为全体成员每日 100 万 token。填写个人 Key 后不受站内额度限制。'
        : '当前没有共享模型，请填写个人 API Key、请求地址和模型名称。';
  const apiKeyField = personal
    ? 'placeholder="已保存；留空表示不更换"'
    : shared
      ? 'placeholder="可选；留空继续使用共享模型"'
      : 'placeholder="请输入你的 API Key" required';
  return `<form data-form="assistant-settings"><label>请求方式<select name="transport"><option value="browser" ${local || settings?.source === 'none' ? 'selected' : ''}>本机校园网直连（使用当前电脑或手机的网络）</option><option value="server" ${!local && settings?.source !== 'none' ? 'selected' : ''}>服务器请求（原有方式）</option></select></label><div class="notice">本机直连：Key 只保存在当前浏览器标签页，退出登录会清除，不会交给协作台服务器；设备须连接校园网，API 须允许浏览器跨域。服务器请求：Key 在服务器加密保存，请求使用服务器网络。两种模式均保留服务器上的对话记录，保存时测试连接。</div><p class="small">${providerNotice}</p><label>API Key<input type="password" name="apiKey" maxlength="1000" autocomplete="new-password" ${apiKeyField}></label><label>请求地址<input type="url" name="baseUrl" maxlength="500" required value="${esc(settings?.baseUrl || 'https://api.llm.ustc.edu.cn/v1')}" placeholder="https://api.example.com/v1"></label><label>模型名称<input name="model" maxlength="120" required value="${esc(settings?.model || 'deepseek-flash')}" placeholder="deepseek-flash"></label><p class="muted">请填写模型服务的 HTTPS API 根地址。服务器模式不允许内网地址，本机模式不提供失败后的服务器回退。系统会自动追加 <code>/chat/completions</code>。</p><section class="form-section"><h3>回答偏好</h3><label>回答详细程度<select name="answerStyle"><option value="concise" ${preferences.answerStyle === 'concise' ? 'selected' : ''}>简洁</option><option value="balanced" ${preferences.answerStyle === 'balanced' ? 'selected' : ''}>均衡</option><option value="detailed" ${preferences.answerStyle === 'detailed' ? 'selected' : ''}>详细（最多 3200 tokens）</option></select></label><label>个人表达偏好（可选）<textarea name="customInstructions" maxlength="500" placeholder="例如：先给结论，再解释原因；活动通知使用正式语气。">${esc(preferences.customInstructions || '')}</textarea></label></section><section class="form-section"><h3>允许发送给模型的数据</h3><input type="hidden" name="shareMaterials" value="false"><label class="check"><input type="checkbox" name="shareMaterials" ${preferences.shareMaterials ? 'checked' : ''}> 检索到的工作资料与附件摘录</label><input type="hidden" name="shareLiveData" value="false"><label class="check"><input type="checkbox" name="shareLiveData" ${preferences.shareLiveData ? 'checked' : ''}> 当前账号有权查看的实时任务数据</label><input type="hidden" name="shareHistory" value="false"><label class="check"><input type="checkbox" name="shareHistory" ${preferences.shareHistory ? 'checked' : ''}> 本对话历史和较早对话摘要</label></section>${formEnd('保存并测试连接')}${settings?.canManageUsage ? '<div class="row wrap"><button type="button" data-action="assistant-quality">查看质量概况</button><button type="button" data-action="assistant-reindex-materials">重新建立资料索引</button></div>' : ''}${personal ? `<button type="button" class="danger assistant-remove-settings" data-action="assistant-remove-settings">${local ? '清除本机配置，恢复服务器模式' : '删除服务器个人配置'}</button>` : ''}</form>`;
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
  streamingAnswer = '';
  streamingStatus = '';
  currentRequest = null;
  entryContext = null;
  returnHash = '#all';
}

export async function handleAssistantAction(action, button) {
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
    modal('小宣模型设置', settingsForm(), true);
    return true;
  }
  if (action === 'assistant-remove-settings') {
    if (settings?.source === 'browser') {
      clearBrowserModel(S.me.id);
      settings = await api('/api/assistant/settings');
      $('#dialog')?.close();
      notify('本机配置已清除，已恢复服务器模式');
      renderAssistantWorkspace();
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
    $('.assistant-workspace')?.classList?.toggle('show-history');
    return true;
  }
  return false;
}

async function submitQuestion(data) {
  const question = String(data.question || '').trim();
  if (!question || pending || settings?.source === 'none') return;
  if (!activeConversation) await ensureConversation();
  messages.push({ role: 'user', content: question });
  pending = true;
  lastError = '';
  lastFailedQuestion = '';
  streamingAnswer = '';
  streamingStatus = '正在连接模型…';
  const request = new AbortController();
  const localConfig = settings?.source === 'browser' ? browserModel(S.me.id) : null;
  currentRequest = request;
  renderAssistantWorkspace();
  try {
    const result = await apiStream(
      '/api/assistant/chat',
      {
        question,
        conversationId: activeConversation.id,
        context: entryContext || { view: 'assistant' },
        stream: true,
        ...(localConfig ? { transport: 'browser', browserModel: localConfig.model } : {}),
      },
      (event) => {
        if (event.type === 'browser-provider-request') {
          void relayBrowserModel(event, localConfig, request.signal);
          return;
        }
        if (event.type === 'status' && typeof event.message === 'string') {
          streamingStatus = event.message;
          if (!streamingAnswer) {
            const output = $('#assistant-stream-output');
            if (output) output.textContent = streamingStatus;
          }
          return;
        }
        if (event.type !== 'delta' || typeof event.content !== 'string') return;
        const conversation = $('.assistant-page-conversation');
        const follow = isNearBottom(conversation);
        streamingAnswer += event.content;
        const output = $('#assistant-stream-output');
        if (output) output.innerHTML = esc(streamingAnswer).replace(/\n/g, '<br>');
        if (conversation && follow) conversation.scrollTop = conversation.scrollHeight;
        const latest = document.getElementById?.('assistant-latest');
        if (latest) latest.hidden = follow;
      },
      { signal: request.signal },
    );
    messages.push({
      id: result.messageId,
      role: 'assistant',
      content: result.answer,
      sources: result.sources,
      actions: result.actions,
      followups: result.followups,
      mode: result.mode,
    });
    activeConversation = { ...activeConversation, title: result.conversationTitle };
    conversations = [
      activeConversation,
      ...conversations.filter((item) => item.id !== activeConversation.id),
    ];
    if (result.usage && settings) settings.usage = result.usage;
    lastFailedQuestion = '';
  } catch (error) {
    if (messages.at(-1)?.role === 'user' && messages.at(-1)?.content === question) messages.pop();
    lastFailedQuestion = question;
    lastError =
      error.name === 'AbortError'
        ? '已停止生成，问题已保留，可以再次尝试'
        : error.message || '小宣暂时无法回答，请稍后重试';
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
    let localConfig;
    if (localMode) {
      localConfig = saveBrowserModel(S.me.id, data, settings?.browserOrigins);
      // Explicit allowlist: the personal Key and provider address never enter the workspace request.
      settings = withBrowserModel(
        await api('/api/assistant/settings', 'PUT', {
          preferencesOnly: true,
          answerStyle: payload.answerStyle,
          customInstructions: payload.customInstructions,
          shareMaterials: payload.shareMaterials,
          shareLiveData: payload.shareLiveData,
          shareHistory: payload.shareHistory,
        }),
        S.me.id,
      );
    } else {
      if (settings?.source === 'browser' && !String(data.apiKey || '').trim())
        throw Error('切换到服务器模式时，请重新填写要交给服务器保存的 Key');
      settings = await api('/api/assistant/settings', 'PUT', payload);
      clearBrowserModel(S.me.id);
    }
    let connection;
    try {
      connection = localMode
        ? await testBrowserModel(localConfig)
        : await api('/api/assistant/settings/test', 'POST', {});
    } catch (error) {
      throw Error(`设置已保存，但连接测试失败：${error.message}`);
    }
    $('#dialog')?.close();
    notify(`模型设置已保存，连接正常（${connection.latencyMs} ms）`);
    renderAssistantWorkspace();
    return;
  }
  if (type === 'assistant-settings-delete') {
    settings = await api('/api/assistant/settings', 'DELETE', {});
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
