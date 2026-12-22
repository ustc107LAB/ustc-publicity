import { S } from '../state.js';
import { apiUrl } from '../api-url.js';
import { avatar, esc, fmt, isTaskManager } from '../ui.js';
import { assistantState, questionDrafts, operationMode } from '../assistant-state.js';
import { currentSemester } from '../semester.js';

export const isNearBottom = (element) =>
  !element ||
  !Number.isFinite(element.clientHeight) ||
  element.scrollHeight - element.scrollTop - element.clientHeight < 80;

export function safeHash(value) {
  const hash = String(value || '');
  return /^#(?:all|mine(?:\/(?:month|history))?|managed|week|materials(?:\/showcase)?|showcase|notifications|review|team|account|assistant|task\/[a-f0-9-]{36}(?:\/claim\/[a-f0-9-]{36})?(?:\/submission\/[a-f0-9-]{36})?|materials\/[a-f0-9-]{36})$/i.test(
    hash,
  )
    ? hash
    : '';
}

function safeSourceHref(value) {
  const hash = safeHash(value);
  if (hash) return hash;
  const path = String(value || '');
  if (/^\/api\/reports\/my-semester\?semester=20\d{2}-(spring|autumn)$/.test(path))
    return apiUrl(path);
  return /^\/api\/attachments\/[a-f0-9-]{36}\?preview=1$/i.test(path) ? apiUrl(path) : '';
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
            ? `<a href="${apiUrl('/api/attachments/' + encodeURIComponent(file.id))}" target="_blank" rel="noopener">📎 ${esc(file.original_name)}</a>`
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

export function selectedFileMarkup() {
  return assistantState.selectedAssistantFiles
    .map(
      (file, index) =>
        `<span class="assistant-selected-file">📎 ${esc(file.name)}<button type="button" data-action="assistant-remove-file" data-index="${index}" aria-label="移除附件 ${esc(file.name)}" ${assistantState.pending ? 'disabled' : ''}>×</button></span>`,
    )
    .join('');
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

export function assistantWorkspaceMarkup() {
  const work = operationMode() === 'work';
  const semester = currentSemester();
  const semesterEntry = `<div class="assistant-semester-entry"><div><strong>${esc(semester.label)}</strong><span>${esc(semester.from)} 至 ${esc(semester.to)}（不含结束日）${assistantState.settings?.preferences?.shareLiveData === false ? ' · 需在模型设置中允许实时任务数据' : ' · 只总结我的协作台记录'}</span></div><button type="button" data-action="assistant-semester-summary" ${assistantState.pending || assistantState.semesterStarting || assistantState.settings?.preferences?.shareLiveData === false ? 'disabled' : ''}>${assistantState.semesterStarting ? '正在生成总结…' : '一键总结本学期'}</button></div>`;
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
    : `<button class="primary" type="submit" ${assistantState.semesterStarting || assistantState.settings?.source === 'none' ? 'disabled' : ''}>发送</button>`;
  return `<div class="assistant-workspace"><aside class="assistant-history-panel"><div class="assistant-history-brand"><button type="button" data-action="assistant-back" aria-label="返回协作台">←</button><div class="assistant-avatar" aria-hidden="true">${xiaoxuanPortrait()}</div><div><strong>问问小宣</strong><span>宣传部协作助手</span></div></div><button type="button" class="assistant-new-conversation" data-action="assistant-new-conversation" ${assistantState.pending ? 'disabled' : ''}>＋ 开启新对话</button><div class="assistant-history-list">${visibleConversations.length ? visibleConversations.map(conversationItem).join('') : '<div class="assistant-history-empty">还没有历史对话</div>'}</div><div class="assistant-provider-summary"><span>${esc(settingsStatus())}</span>${usageLabel ? `<small>${esc(usageLabel)}</small>` : ''}<button type="button" data-action="assistant-settings">模型设置</button></div></aside><button type="button" class="assistant-history-backdrop" data-action="assistant-toggle-history" aria-label="关闭对话记录"></button>${modeSwitch}<main class="assistant-chat-panel"><header class="assistant-chat-header"><button type="button" class="assistant-mobile-history" data-action="assistant-toggle-history" aria-label="打开对话记录" aria-expanded="false">☰</button><div><span>当前对话</span><h1>${esc(assistantState.activeConversation?.title || '新对话')}</h1></div><div class="assistant-chat-header-actions"><span>${esc(assistantState.settings?.model || '未配置模型')}</span><button type="button" data-action="assistant-settings">⚙ 设置</button></div></header>${assistantState.entryContext?.taskId ? `<div class="assistant-task-context">当前关联任务：<button data-action="assistant-navigate" data-hash="#task/${assistantState.entryContext.taskId}">${esc(S.detail?.id === assistantState.entryContext.taskId ? S.detail.title : '查看任务')}</button></div>` : ''}${configurationNotice}${semesterEntry}<div class="sr-only" id="assistant-reader-status" role="status" aria-live="polite" aria-atomic="true">${esc(assistantState.announcement)}</div><div class="assistant-conversation assistant-page-conversation" role="log" aria-live="off">${conversation}${pendingMessage}</div><button type="button" id="assistant-latest" class="assistant-latest" data-action="assistant-latest" hidden>查看最新回答 ↓</button><form class="assistant-form assistant-page-form" data-form="assistant"><label class="sr-only" for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="${work ? '描述任务操作，或告诉小宣要写的推文、新闻稿' : '输入问题，或添加附件后发送'}" ${assistantState.pending || assistantState.semesterStarting || assistantState.settings?.source === 'none' ? 'disabled' : ''}>${assistantState.pending ? '' : esc(questionDrafts.get(assistantState.activeConversation?.id) ?? assistantState.lastFailedQuestion)}</textarea>${sendButton}</div><div class="assistant-attachment-controls"><label class="assistant-attach-button">＋ 添加附件<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple ${assistantState.pending || assistantState.semesterStarting || assistantState.settings?.source === 'none' ? 'disabled' : ''}></label><span>附件最多 5 个，单个不超过 10 MiB；${assistantState.settings?.preferences?.visionEnabled ? '识图已开启，图片和扫描件会发送给当前模型（需模型支持）' : '识图未开启，图片和扫描件无法读取内容'}${work ? '；文稿可下载 Word、PDF 草稿，任务或成果附件在确认操作后提交' : ''}</span></div><div class="assistant-selected-files">${selectedFileMarkup()}</div><div class="form-error" role="alert">${esc(assistantState.lastError)}${retry}</div></form></main></div>`;
}
