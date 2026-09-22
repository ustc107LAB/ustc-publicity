import { personalLabels } from '../task-model.js';
import { S } from '../state.js';
import {
  $,
  esc,
  fmt,
  labels,
  badge,
  isMinister,
  isTaskManager,
  roleLabel,
  attachmentList,
} from '../ui.js';

function renderDetail() {
  const task = S.detail,
    myWork = task.slots.flatMap((slot) =>
      slot.claims
        .filter(
          (claim) => claim.user_id === S.me.id && ['active', 'revision'].includes(claim.status),
        )
        .map((claim) => ({ ...claim, slotName: slot.name })),
    ),
    done =
      task.complete ||
      task.slots.every(
        (slot) =>
          slot.claims.filter((claim) => claim.status === 'approved').length >= slot.capacity,
      ),
    withdrawn = task.status === 'withdrawn',
    late = !withdrawn && !done && Date.parse(task.deadline) < Date.now(),
    canManage =
      isTaskManager(S.me) &&
      (isMinister(S.me) || task.created_by === S.me.id) &&
      !withdrawn &&
      !done,
    canWithdraw = isMinister(S.me) && !withdrawn && !done,
    canCopy = isTaskManager(S.me) && (isMinister(S.me) || task.created_by === S.me.id),
    totalCapacity = task.slots.reduce((total, slot) => total + slot.capacity, 0),
    totalFilled = task.slots.reduce((total, slot) => total + slot.filled, 0),
    totalApproved = task.slots.reduce(
      (total, slot) => total + slot.claims.filter((claim) => claim.status === 'approved').length,
      0,
    ),
    deadlineMessage = late ? '请尽快处理已有认领' : fmt(task.deadline);
  const managerMenu =
    canCopy || canManage || canWithdraw
      ? `<details class="task-more"><summary>更多操作</summary><div class="actions">${canCopy ? '<button data-action="copy-task">复制任务</button>' : ''}${canManage ? '<button data-action="edit-task">修改任务</button>' : ''}${canWithdraw ? '<button class="danger" data-action="withdraw-task">撤回任务</button>' : ''}</div></details>`
      : '';
  const pendingReview = task.slots.reduce(
    (n, slot) => n + slot.claims.filter((claim) => claim.status === 'submitted').length,
    0,
  );
  const overview = `<section class="task-summary" aria-label="任务概览"><div><span>截止时间</span><strong class="${late ? 'late-text' : ''}">${deadlineMessage}</strong></div><div><span>认领进度</span><strong>${totalFilled} <small>/ ${totalCapacity}</small></strong></div><div><span>已验收成果</span><strong>${totalApproved} <small>/ ${totalCapacity}</small></strong></div><div><span>协作岗位</span><strong>${task.slots.length} <small>个</small></strong></div></section>`;
  $('#main').innerHTML =
    `<div class="task-heading"><button class="ghost back" data-action="nav" data-view="${S.listReturn || 'all'}">← 返回${{ mine: '我的工作', review: '成果审核', managed: '我负责的任务' }[S.listReturn] || '任务大厅'}</button><div class="task-heading-main"><div><div class="row wrap"><h1>${esc(task.title)}</h1>${withdrawn ? badge('已撤回') : done ? badge('已完成') : late ? badge('', true) : badge('进行中')}</div><p class="muted ${late ? 'late-text' : ''}">${late ? '任务已逾期 · ' : ''}${fmt(task.deadline)} 截止 · 时间均为北京时间</p></div><div class="actions task-manager-actions">${S.config.assistantEnabled ? '<button class="assistant-context-button" data-action="assistant-open">问小宣这个任务</button>' : ''}${managerMenu}</div></div>${withdrawn ? '<div class="notice">该任务已被撤回，未完成的认领已归档并不再计入成员在手工作；历史认领、提交与工作记录会保留。</div>' : ''}</div>${!withdrawn && !done ? `<div class="task-actionbar"><span>${myWork.length ? `${myWork.length} 个岗位等待你处理` : canManage ? '查看和处理岗位进度' : '选择适合你的岗位'}</span>${myWork.length === 1 ? `<button class="primary" data-action="submit" data-id="${myWork[0].id}">${myWork[0].status === 'revision' ? '修改并重交' : '提交我的成果'}</button>` : myWork.length ? '<button class="primary" data-action="choose-my-work">选择我的岗位</button>' : canManage && pendingReview ? `<button class="primary" data-action="review-task" data-id="${task.id}">审核 ${pendingReview} 份成果</button>` : '<button class="primary" data-action="focus-slots">查看岗位</button>'}</div>` : ''}<div class="detail-layout">${overview}<div class="detail-body"><section class="card task-requirements"><div class="section-heading"><div><h2>工作要求</h2></div>${task.reference ? `<a class="resource-link" href="${esc(task.reference)}" target="_blank" rel="noopener noreferrer">打开参考材料 <span>↗</span></a>` : ''}</div><p class="text">${esc(task.description)}</p>${task.materials?.length ? `<div class="linked-resources"><h3>相关规范与示例</h3>${task.materials.map((item) => `<a href="#materials/${item.id}">${esc(item.title)} ↗</a>`).join('')}</div>` : ''}${task.attachments?.length ? `<div class="task-attachments"><h3>任务附件</h3>${attachmentList(task.attachments)}</div>` : ''}</section><div class="section-heading slots-heading" id="task-slots" tabindex="-1"><div><h2>岗位与协作进度</h2></div><span class="small">共 ${totalCapacity} 个协作名额</span></div>${task.slots
      .map((slot, index) => {
        const mine = slot.claims.some(
            (claim) => claim.user_id === S.me.id && claim.status !== 'withdrawn',
          ),
          canClaim = !withdrawn && !done && !late && !mine && slot.filled < slot.capacity,
          canAssign = canManage && !late && slot.filled < slot.capacity;
        return `<section class="card slot-card"><div class="row slot-header wrap"><div class="slot-title"><span class="slot-index">${String(index + 1).padStart(2, '0')}</span><div><h2>${esc(slot.name)}</h2><p class="muted">预计每人 ${slot.hours} 小时</p></div></div><div class="slot-actions">${canClaim ? `<button class="primary" data-action="claim" data-id="${slot.id}" data-name="${esc(slot.name)}">认领这个岗位</button>` : !mine && !withdrawn ? `<span class="badge ${late ? 'late' : 'cancelled'}">${late ? '已截止认领' : slot.filled >= slot.capacity ? '名额已满' : '任务已结项'}</span>` : ''}${canAssign ? `<button data-action="assign" data-id="${slot.id}" data-name="${esc(slot.name)}">指派成员</button>` : ''}</div></div><div class="slot-progress"><div class="row progress-label"><span>当前认领</span><strong>${slot.filled} / ${slot.capacity}</strong></div><progress value="${slot.filled}" max="${slot.capacity}" aria-label="${esc(slot.name)}已认领 ${slot.filled} 共 ${slot.capacity} 人"></progress></div>${slot.claims
          .filter((claim) => claim.status !== 'withdrawn' || canManage || claim.user_id === S.me.id)
          .map((claim) => renderClaim(claim, withdrawn, canManage, canWithdraw))
          .join('')}</section>`;
      })
      .join(
        '',
      )}</div><aside class="detail-sidebar"><section class="card audit-card"><h2 class="section-title">工作记录</h2>${task.events.map((event) => `<div class="audit"><strong>${esc(event.action)} · ${esc(event.name)}</strong><p>${esc(event.detail)}</p><time class="small">${fmt(event.created_at)}</time></div>`).join('') || '<p class="muted">暂无记录</p>'}</section></aside></div>`;
}

function renderClaim(claim, taskWithdrawn, canManage, canCancel) {
  const own = claim.user_id === S.me.id,
    canSubmit = !taskWithdrawn && own && ['active', 'revision'].includes(claim.status),
    displayName = claim.nickname || claim.name || '成员';
  return `<div class="claim" id="claim-${claim.id}" tabindex="-1"><div class="claim-header row wrap"><div class="claim-member"><span class="claim-avatar" aria-hidden="true">${esc(displayName.slice(0, 1))}</span><div><strong>${esc(displayName)}${own ? '（我）' : ''}</strong><p class="small">${own ? '这是你的当前认领' : '岗位认领成员'}</p></div></div>${badge(claim.cancelled_by_task ? '任务撤回' : claim.cancelled_by_manager ? '部长取消' : own ? personalLabels[claim.status] || labels[claim.status] : labels[claim.status])}</div>${claim.submissions.map((version, index) => `<${index ? 'details' : 'div'} class="version" id="submission-${version.id}" tabindex="-1">${index ? `<summary>第 ${version.version} 版 · ${fmt(version.created_at)} · ${labels[version.decision] || '待审核'}</summary>` : `<div class="row wrap"><strong>第 ${version.version} 版</strong><span class="small">${fmt(version.created_at)}</span></div>`}${version.note ? `<p class="text">${esc(version.note)}</p>` : ''}<div class="row wrap">${version.link ? `<a href="${esc(version.link)}" target="_blank" rel="noopener noreferrer">打开作品链接 ↗</a>` : '<span class="muted">未提交作品链接</span>'}<span class="muted">累计 ${version.hours} 小时</span></div>${version.attachments?.length ? attachmentList(version.attachments) : ''}${version.reviewer_name ? `<div class="review-note text"><span class="small">审核人：${esc(version.reviewer_nickname || version.reviewer_name)} · ${esc(roleLabel({ access_role: version.reviewer_access_role, position: version.reviewer_position }))}</span>${version.review_note ? `<br>审核意见：${esc(version.review_note)}` : ''}</div>` : ''}</${index ? 'details' : 'div'}>`).join('')}<div class="actions">${canSubmit ? `<button class="primary" data-action="submit" data-id="${claim.id}">${claim.status === 'revision' ? '修改并重新提交' : '提交成果'}</button><details class="task-more"><summary>更多</summary><button class="ghost" data-action="withdraw" data-id="${claim.id}">退出岗位</button></details>` : ''}${canCancel && claim.status === 'active' ? `<button class="danger" data-action="cancel-claim" data-id="${claim.id}">取消该成员认领</button>` : ''}${!taskWithdrawn && canManage && claim.status === 'submitted' ? `<button class="primary" data-action="review" data-id="${claim.id}">审核最新成果</button>` : ''}</div></div>`;
}

export { renderDetail };
