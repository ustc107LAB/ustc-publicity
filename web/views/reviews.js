import { S } from '../state.js';
import { $, esc, fmt } from '../ui.js';
export function renderReviews() {
  const items = S.reviews.filter((item) => !S.reviewTask || item.taskId === S.reviewTask);
  $('#main').innerHTML =
    `<div class="page-heading"><h1>待审核成果</h1><p class="muted">按提交时间排列，先处理等待最久的成果。</p>${S.reviewTask ? '<button data-action="review-clear">查看全部待审核成果</button>' : ''}</div><div class="review-queue">${items.map((item) => `<article class="card review-item"><div><h2>${esc(item.taskTitle)}</h2><p>${esc(item.slotName)} · ${esc(item.nickname || item.name)} · 第 ${item.version} 版</p><p class="small">${fmt(item.submittedAt)} 提交 · 已等待 ${Math.max(1, Math.ceil((Date.now() - Date.parse(item.submittedAt)) / 3600000))} 小时</p><p class="card-description">${esc(item.note || '请查看作品链接或附件')}</p>${item.previousNote ? `<p class="review-note">上次修改要求：${esc(item.previousNote)}</p>` : ''}</div><div class="actions"><button class="primary" data-action="queue-review" data-id="${item.claimId}">审核这份成果</button><button data-action="task" data-id="${item.taskId}" data-claim="${item.claimId}" data-submission="${item.submissionId}">查看任务上下文</button></div></article>`).join('') || '<div class="empty">待审核成果已处理完毕。</div>'}</div>`;
}
