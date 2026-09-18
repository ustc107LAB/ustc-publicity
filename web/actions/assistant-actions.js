import { api } from '../api.js';
import { navigate } from '../router.js';
import { S } from '../state.js';
import { $, esc } from '../ui.js';
import { modal } from './shared.js';

let messages = [];
let pending = false;
let lastError = '';

function safeHash(value) {
  const hash = String(value || '');
  return /^#(?:all|mine|materials|notifications|review|team|account|task\/[a-f0-9-]{36})$/i.test(
    hash,
  )
    ? hash
    : '';
}

function currentContext() {
  return {
    view: S.view,
    ...(S.view === 'task' && S.detail?.id ? { taskId: S.detail.id } : {}),
  };
}

function suggestions() {
  if (S.view === 'task' && S.detail?.id)
    return ['这个任务还缺几人？', '我在这个任务中的进度是什么？', '这个任务什么时候截止？'];
  return ['我有哪些待办？', '帮我润色一段通知', '为什么天空是蓝色的？'];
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
        .map(
          (item) =>
            `<span class="assistant-source ${item.kind === 'live' ? 'is-live' : ''}" title="${esc(item.id)} · ${item.kind === 'live' ? '查询于' : '更新于'} ${esc(item.updatedAt || '')}">${item.kind === 'live' ? '实时' : '规则'} · ${esc(item.title)}</span>`,
        )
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
  return `<div class="assistant-message assistant-message-${message.role}"><span>${message.role === 'assistant' ? '小宣' : '我'}</span><p>${esc(message.content).replace(/\n/g, '<br>')}</p>${message.role === 'assistant' ? generalNote + evidence + links : ''}</div>`;
}

function assistantContent() {
  const recommended = suggestions();
  const conversation = messages.length
    ? messages.map(messageMarkup).join('')
    : '<div class="assistant-empty"><strong>你好，我是小宣！</strong><p>我既能回答协作台问题、查询你有权查看的工作状态，也能陪你聊常识、计算和简单写作。协作台能力仍然只读。</p></div>';
  const context =
    S.view === 'task' && S.detail?.title
      ? `<div class="assistant-context"><span>正在结合当前任务</span><strong>${esc(S.detail.title)}</strong></div>`
      : '';
  return `<section class="assistant-shell"><div class="assistant-heading"><div class="assistant-avatar" aria-hidden="true">宣</div><div><span class="section-kicker">PUBLICITY HELPER</span><h3>小宣智能助手</h3><p>协作台回答会标注规则或实时来源，普通问题会标注为通用回答。</p></div><button type="button" class="ghost assistant-clear" data-action="assistant-clear" ${pending || (!messages.length && !lastError) ? 'disabled' : ''}>清空对话</button></div>${context}<div class="assistant-suggestions" aria-label="推荐问题">${recommended.map((question) => `<button type="button" data-action="assistant-fill" data-question="${esc(question)}" ${pending ? 'disabled' : ''}>${esc(question)}</button>`).join('')}</div><div class="assistant-conversation" role="log" aria-live="polite">${conversation}${pending ? '<div class="assistant-message assistant-message-assistant assistant-thinking"><span>小宣</span><p>正在查询并整理…</p></div>' : ''}</div><form class="assistant-form" data-form="assistant"><label for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="可以问协作台，也可以问简单的日常问题" required ${pending ? 'disabled' : ''}></textarea><button class="primary" type="submit" ${pending ? 'disabled' : ''}>发送</button></div><div class="form-error" role="alert">${esc(lastError)}</div></form></section>`;
}

export function showAssistant() {
  modal('问问小宣', assistantContent(), true);
  const conversation = $('.assistant-conversation');
  if (conversation) conversation.scrollTop = conversation.scrollHeight;
  if (!pending) $('#assistant-question')?.focus();
}

export function resetAssistant() {
  messages = [];
  pending = false;
  lastError = '';
}

export async function handleAssistantAction(action, button) {
  if (action === 'assistant-open') {
    showAssistant();
    return true;
  }
  if (action === 'assistant-clear') {
    resetAssistant();
    showAssistant();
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
  if (action === 'assistant-navigate') {
    const hash = safeHash(button.dataset.hash);
    if (!hash) return true;
    $('#dialog')?.close();
    if (location.hash === hash) await navigate();
    else location.hash = hash;
    return true;
  }
  return false;
}

export async function submitAssistantForm(form, data) {
  const question = String(data.question || '').trim();
  if (!question || pending) return;
  const history = messages.slice(-8).map(({ role, content }) => ({ role, content }));
  messages.push({ role: 'user', content: question });
  pending = true;
  lastError = '';
  showAssistant();
  try {
    const result = await api('/api/assistant/chat', 'POST', {
      question,
      history,
      context: currentContext(),
    });
    messages.push({
      role: 'assistant',
      content: result.answer,
      sources: result.sources,
      actions: result.actions,
      mode: result.mode,
    });
  } catch (error) {
    lastError = error.message || '小宣暂时无法回答，请稍后重试';
  } finally {
    pending = false;
    showAssistant();
  }
}
