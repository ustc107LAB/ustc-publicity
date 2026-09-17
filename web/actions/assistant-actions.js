import { api } from '../api.js';
import { $, esc } from '../ui.js';
import { modal } from './shared.js';

const suggestions = ['怎么认领任务？', '提交成果时需要填写什么？', '副部长可以做哪些操作？'];
let messages = [];
let pending = false;
let lastError = '';

function messageMarkup(message) {
  return `<div class="assistant-message assistant-message-${message.role}"><span>${message.role === 'assistant' ? '小宣' : '我'}</span><p>${esc(message.content).replace(/\n/g, '<br>')}</p></div>`;
}

function assistantContent() {
  const conversation = messages.length
    ? messages.map(messageMarkup).join('')
    : '<div class="assistant-empty"><strong>你好，我是小宣！</strong><p>我可以回答协作台的使用方法、任务规则、账号权限和附件要求。基础版暂时看不到你的实时任务。</p></div>';
  return `<section class="assistant-shell"><div class="assistant-heading"><div class="assistant-avatar" aria-hidden="true">宣</div><div><span class="section-kicker">PUBLICITY HELPER</span><h3>协作台基础问答</h3><p>回答仅供操作参考，涉及当前任务状态请以页面记录为准。</p></div><button type="button" class="ghost assistant-clear" data-action="assistant-clear" ${pending || (!messages.length && !lastError) ? 'disabled' : ''}>清空对话</button></div><div class="assistant-suggestions" aria-label="推荐问题">${suggestions.map((question) => `<button type="button" data-action="assistant-fill" data-question="${esc(question)}" ${pending ? 'disabled' : ''}>${esc(question)}</button>`).join('')}</div><div class="assistant-conversation" role="log" aria-live="polite">${conversation}${pending ? '<div class="assistant-message assistant-message-assistant assistant-thinking"><span>小宣</span><p>正在认真想一想…</p></div>' : ''}</div><form class="assistant-form" data-form="assistant"><label for="assistant-question">向小宣提问</label><div class="assistant-input-row"><textarea id="assistant-question" name="question" maxlength="800" rows="2" placeholder="例如：退回修改后应该怎么重新提交？" required ${pending ? 'disabled' : ''}></textarea><button class="primary" type="submit" ${pending ? 'disabled' : ''}>发送</button></div><div class="form-error" role="alert">${esc(lastError)}</div></form></section>`;
}

export function showAssistant() {
  modal('问问小宣', assistantContent(), true);
  if (!pending) $('#assistant-question')?.focus();
}

export function resetAssistant() {
  messages = [];
  pending = false;
  lastError = '';
}

export function handleAssistantAction(action, button) {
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
  return false;
}

export async function submitAssistantForm(form, data) {
  const question = String(data.question || '').trim();
  if (!question || pending) return;
  const history = messages.slice(-8);
  messages.push({ role: 'user', content: question });
  pending = true;
  lastError = '';
  showAssistant();
  try {
    const result = await api('/api/assistant/chat', 'POST', { question, history });
    messages.push({ role: 'assistant', content: result.answer });
  } catch (error) {
    lastError = error.message || '小宣暂时无法回答，请稍后重试';
  } finally {
    pending = false;
    showAssistant();
  }
}
