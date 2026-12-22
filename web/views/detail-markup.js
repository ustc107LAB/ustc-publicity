import { personalLabels } from '../task-model.js';
import {
  attachmentList,
  badge,
  esc,
  fmt,
  isMinister,
  isTaskManager,
  labels,
  roleLabel,
} from '../ui.js';

function renderHeading(task, context) {
  const {
    me,
    listReturn,
    assistantEnabled,
    withdrawn,
    done,
    late,
    canCopy,
    canManage,
    canWithdraw,
  } = context;
  const managerMenu =
    canCopy || canManage || canWithdraw
      ? `<details class="task-more"><summary>更多操作</summary><div class="actions">
        ${canCopy ? '<button data-action="copy-task">复制任务</button>' : ''}
        ${canManage ? '<button data-action="edit-task">修改任务</button>' : ''}
        ${canWithdraw ? '<button class="danger" data-action="withdraw-task">撤回任务</button>' : ''}
      </div></details>`
      : '';
  const returnLabel =
    {
      mine: '我的工作',
      'mine/month': '我的月历',
      review: '成果审核',
      managed: '我负责的任务',
      materials: '工作资料',
      'materials/showcase': '成果库',
    }[listReturn] || '任务大厅';
  return `<div class="task-heading">
    <button class="ghost back" data-action="nav" data-view="${esc(listReturn || 'all')}">← 返回${returnLabel}</button>
    <div class="task-heading-main"><div>
      <div class="row wrap"><h1>${esc(task.title)}</h1>${withdrawn ? badge('已撤回') : done ? badge('已完成') : late ? badge('', true) : badge('进行中')}</div>
      <p class="muted ${late ? 'late-text' : ''}">${late ? '任务已逾期 · ' : ''}${fmt(task.deadline)} 截止 · 时间均为北京时间</p>
      <p class="small">发布者：${esc(task.original_creator_name || task.currentOwnerName)} · 当前负责人：${esc(task.currentOwnerName)}</p>
    </div><div class="actions task-manager-actions">
      ${assistantEnabled ? '<button class="assistant-context-button" data-action="assistant-open">问小宣这个任务</button>' : ''}
      ${managerMenu}
      ${isMinister(me) ? `<button type="button" data-action="save-task-template">保存为部门模板</button>${!withdrawn && !done ? '<button type="button" data-action="task-handover">交接负责人</button>' : ''}` : ''}
    </div></div>
    ${withdrawn ? '<div class="notice">该任务已被撤回，未完成的认领已归档并不再计入成员在手工作；历史认领、提交与工作记录会保留。</div>' : ''}
  </div>`;
}

function renderActionBar(task, context) {
  const { withdrawn, done, myWork, canManage } = context;
  if (withdrawn || done) return '';
  const pendingReview = task.slots.reduce(
    (count, slot) => count + slot.claims.filter((claim) => claim.status === 'submitted').length,
    0,
  );
  const label = myWork.length
    ? `${myWork.length} 个岗位等待你处理`
    : canManage
      ? '查看和处理岗位进度'
      : '选择适合你的岗位';
  const action =
    myWork.length === 1
      ? `<button class="primary" data-action="submit" data-id="${esc(myWork[0].id)}">${myWork[0].status === 'revision' ? '修改并重交' : '提交我的成果'}</button>`
      : myWork.length
        ? '<button class="primary" data-action="choose-my-work">选择我的岗位</button>'
        : canManage && pendingReview
          ? `<button class="primary" data-action="review-task" data-id="${esc(task.id)}">审核 ${pendingReview} 份成果</button>`
          : '<button class="primary" data-action="focus-slots">查看岗位</button>';
  return `<div class="task-actionbar"><span>${label}</span>${action}</div>`;
}

function renderOverview(task, context) {
  const { late } = context;
  const capacity = task.slots.reduce((total, slot) => total + slot.capacity, 0);
  const filled = task.slots.reduce((total, slot) => total + slot.filled, 0);
  const approved = task.slots.reduce(
    (total, slot) => total + slot.claims.filter((claim) => claim.status === 'approved').length,
    0,
  );
  return `<section class="task-summary" aria-label="任务概览">
    <div><span>截止时间</span><strong class="${late ? 'late-text' : ''}">${late ? '请尽快处理已有认领' : fmt(task.deadline)}</strong></div>
    <div><span>认领进度</span><strong>${filled} <small>/ ${capacity}</small></strong></div>
    <div><span>已验收成果</span><strong>${approved} <small>/ ${capacity}</small></strong></div>
    <div><span>协作岗位</span><strong>${task.slots.length} <small>个</small></strong></div>
  </section>`;
}

function renderRequirements(task) {
  return `<section class="card task-requirements">
    <div class="section-heading"><div><h2>工作要求</h2></div>
      ${task.reference ? `<a class="resource-link" href="${esc(task.reference)}" target="_blank" rel="noopener noreferrer">打开参考材料 <span>↗</span></a>` : ''}
    </div>
    <p class="text">${esc(task.description)}</p>
    ${task.materials?.length ? `<div class="linked-resources"><h3>相关规范与示例</h3>${task.materials.map((item) => `<a href="#materials/${item.id}">${esc(item.title)} ↗</a>`).join('')}</div>` : ''}
    ${task.attachments?.length ? `<div class="task-attachments"><h3>任务附件</h3>${attachmentList(task.attachments)}</div>` : ''}
    ${task.checklist?.length ? `<div class="delivery-checklist"><h3>交付清单</h3><ul>${task.checklist.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></div>` : ''}
  </section>`;
}

function renderSubmission(version, index) {
  const tag = index ? 'details' : 'div';
  const heading = index
    ? `<summary>第 ${version.version} 版 · ${fmt(version.created_at)} · ${labels[version.decision] || '待审核'}</summary>`
    : `<div class="row wrap"><strong>第 ${version.version} 版</strong><span class="small">${fmt(version.created_at)}</span></div>`;
  return `<${tag} class="version" id="submission-${esc(version.id)}" tabindex="-1">
    ${heading}
    ${version.note ? `<p class="text">${esc(version.note)}</p><button type="button" data-action="annotation-select" data-submission="${esc(version.id)}">选中文字添加批注</button>` : ''}
    <div class="row wrap">${version.link ? `<a href="${esc(version.link)}" target="_blank" rel="noopener noreferrer">打开作品链接 ↗</a>` : '<span class="muted">未提交作品链接</span>'}<span class="muted">累计 ${version.hours} 小时</span></div>
    ${version.attachments?.length ? attachmentList(version.attachments) : ''}
    ${version.reviewer_name ? `<div class="review-note text"><span class="small">审核人：${esc(version.reviewer_nickname || version.reviewer_name)} · ${esc(roleLabel({ access_role: version.reviewer_access_role, position: version.reviewer_position }))}</span>${version.review_note ? `<br>审核意见：${esc(version.review_note)}` : ''}</div>` : ''}
    ${version.checklist?.length ? `<p class="small">本版已确认交付：${version.checklist.map(esc).join('、')}</p>` : ''}
    ${version.change_summary ? `<p class="review-note">本次修改：${esc(version.change_summary)}</p>` : ''}
  </${tag}>`;
}

function renderClaim(claim, context) {
  const { me, withdrawn, canManage, canWithdraw } = context;
  const own = claim.user_id === me.id;
  const canSubmit = !withdrawn && own && ['active', 'revision'].includes(claim.status);
  const displayName = claim.nickname || claim.name || '成员';
  const status = claim.cancelled_by_task
    ? '任务撤回'
    : claim.cancelled_by_manager
      ? '部长取消'
      : own
        ? personalLabels[claim.status] || labels[claim.status]
        : labels[claim.status];
  return `<div class="claim" id="claim-${esc(claim.id)}" tabindex="-1">
    <div class="claim-header row wrap"><div class="claim-member"><span class="claim-avatar" aria-hidden="true">${esc(displayName.slice(0, 1))}</span><div><strong>${esc(displayName)}${own ? '（我）' : ''}</strong><p class="small">${own ? '这是你的当前认领' : '岗位认领成员'}</p></div></div>${badge(status)}</div>
    ${claim.submissions.map(renderSubmission).join('')}
    <div class="actions">
      ${canSubmit ? `<button class="primary" data-action="submit" data-id="${esc(claim.id)}">${claim.status === 'revision' ? '修改并重新提交' : '提交成果'}</button><details class="task-more"><summary>更多</summary><button class="ghost" data-action="withdraw" data-id="${esc(claim.id)}">退出岗位</button></details>` : ''}
      ${canWithdraw && claim.status === 'active' ? `<button class="danger" data-action="cancel-claim" data-id="${esc(claim.id)}">取消该成员认领</button>` : ''}
      ${!withdrawn && canManage && claim.status === 'submitted' ? `<button class="primary" data-action="review" data-id="${esc(claim.id)}">审核最新成果</button>` : ''}
    </div>
    ${renderBlocker(claim, context)}
  </div>`;
}

function renderBlocker(claim, context) {
  const active = ['active', 'revision'].includes(claim.status);
  const canEdit = active && (claim.user_id === context.me.id || context.canManage);
  if (!claim.blocker_reason && !canEdit) return '';
  return `<div class="claim-blocker">${claim.blocker_reason ? `<p class="review-note">当前受阻：${esc(claim.blocker_reason)}</p>` : ''}${canEdit ? `<button type="button" data-action="claim-blocker" data-id="${esc(claim.id)}">${claim.blocker_reason ? '更新或解除阻塞' : '报告受阻'}</button>` : ''}</div>`;
}

function renderSlot(slot, index, task, context) {
  const mine = slot.claims.some(
    (claim) => claim.user_id === context.me.id && claim.status !== 'withdrawn',
  );
  const canClaim =
    !context.withdrawn && !context.done && !context.late && !mine && slot.filled < slot.capacity;
  const canAssign = context.canManage && !context.late && slot.filled < slot.capacity;
  const predecessor = slot.predecessorName
    ? `<p class="small review-note">前置岗位：${esc(slot.predecessorName)} · ${slot.handoffReady ? (slot.handoffSubmissionId ? `<a href="#task/${encodeURIComponent(task.id)}/submission/${encodeURIComponent(slot.handoffSubmissionId)}">查看已验收交付 ↗</a>` : '已完成') : '等待验收交付'}</p>`
    : '';
  const dependency = context.canManage
    ? `<button type="button" data-action="slot-dependency" data-id="${esc(slot.id)}">设置前置岗位</button>`
    : '';
  return `<section class="card slot-card">
    <div class="row slot-header wrap">
      <div class="slot-title"><span class="slot-index">${String(index + 1).padStart(2, '0')}</span><div><h2>${esc(slot.name)}</h2><p class="muted">预计每人 ${slot.hours} 小时${slot.stage_deadline ? ` · 阶段目标 ${fmt(slot.stage_deadline)}` : ''}</p></div></div>
      <div class="slot-actions">
        ${canClaim ? `<button class="primary" data-action="claim" data-id="${esc(slot.id)}" data-name="${esc(slot.name)}">认领这个岗位</button>` : !mine && !context.withdrawn ? `<span class="badge ${context.late ? 'late' : 'cancelled'}">${context.late ? '已截止认领' : slot.filled >= slot.capacity ? '名额已满' : '任务已结项'}</span>` : ''}
        ${canAssign ? `<button data-action="assign" data-id="${esc(slot.id)}" data-name="${esc(slot.name)}">指派成员</button>` : ''}
      </div>
    </div>
    <div class="slot-handoff">${predecessor}${dependency}</div>
    <div class="slot-progress"><div class="row progress-label"><span>当前认领</span><strong>${slot.filled} / ${slot.capacity}</strong></div><progress value="${slot.filled}" max="${slot.capacity}" aria-label="${esc(slot.name)}已认领 ${slot.filled} 共 ${slot.capacity} 人"></progress></div>
    ${slot.claims
      .filter(
        (claim) =>
          claim.status !== 'withdrawn' || context.canManage || claim.user_id === context.me.id,
      )
      .map((claim) => renderClaim(claim, context))
      .join('')}
  </section>`;
}

function renderAudit(task) {
  return `<aside class="detail-sidebar"><section class="card audit-card"><h2 class="section-title">工作记录</h2>
    ${task.events.map((event) => `<div class="audit"><strong>${esc(event.action)} · ${esc(event.name)}</strong><p>${esc(event.detail)}</p><time class="small">${fmt(event.created_at)}</time></div>`).join('') || '<p class="muted">暂无记录</p>'}
  </section></aside>`;
}

export function renderTaskLayout(task, context) {
  return `${renderHeading(task, context)}${renderActionBar(task, context)}
    <div class="detail-layout">${renderOverview(task, context)}<div class="detail-body">
      ${renderRequirements(task)}
      <div class="section-heading slots-heading" id="task-slots" tabindex="-1"><div><h2>岗位与协作进度</h2></div><span class="small">共 ${task.slots.reduce((total, slot) => total + slot.capacity, 0)} 个协作名额</span></div>
      ${task.slots.map((slot, index) => renderSlot(slot, index, task, context)).join('')}
    </div>${renderAudit(task)}</div>`;
}

function renderComment(comment, task, me) {
  const anchor =
    comment.anchorType === 'text'
      ? `<p class="small">引用原文：“${esc(comment.anchorText)}”</p>`
      : ['image', 'pdf'].includes(comment.anchorType)
        ? `<p class="small">${comment.anchorType === 'pdf' ? `PDF 第 ${comment.anchorPage} 页` : '图片'} · 横向 ${comment.anchorX}% · 纵向 ${comment.anchorY}% ${comment.anchorAttachmentId ? `<button data-action="annotation-view" data-id="${esc(comment.id)}">查看位置</button>` : ''}</p>`
        : '';
  const status = comment.resolutionStatus || (comment.resolvedAt ? 'confirmed' : 'pending');
  const manager = isMinister(me) || (isTaskManager(me) && task.created_by === me.id);
  const author = comment.submissionAuthorId === me.id;
  const controls = [
    author && status === 'pending'
      ? `<button data-action="annotation-status" data-id="${esc(comment.id)}" data-status="revised">标记已修改</button>`
      : '',
    manager && status !== 'confirmed'
      ? `<button data-action="annotation-status" data-id="${esc(comment.id)}" data-status="confirmed">确认已修改</button>`
      : '',
    manager && status !== 'pending'
      ? `<button data-action="annotation-status" data-id="${esc(comment.id)}" data-status="pending">重新打开</button>`
      : '',
  ].join('');
  return `<article class="task-comment"><div class="row wrap"><strong>${esc(comment.nickname || comment.name)}</strong><time class="small">${fmt(comment.createdAt)}</time></div>
    ${comment.submissionId ? `<p class="small">${esc(comment.slotName)} · 第 ${comment.version} 版</p>` : ''}${anchor}<p class="text">${esc(comment.content)}</p>
    ${comment.anchorType !== 'general' ? `<div class="row wrap"><span class="badge ${status === 'confirmed' ? 'done' : 'review'}">${{ pending: '待处理', revised: '已修改', confirmed: '已确认' }[status] || '待处理'}</span>${controls}</div>` : ''}
  </article>`;
}

export function renderTaskDiscussion(task, me, participants, versions) {
  return `<section class="card task-discussion" id="task-discussion"><h2>任务讨论</h2>
    <p class="small">围绕任务或具体成果版本留言；未验收版本仅提交人和任务负责人可见。</p>
    <div class="task-comments">${(task.comments || []).map((comment) => renderComment(comment, task, me)).join('') || '<p class="muted">暂无留言</p>'}</div>
    <form data-form="task-comment" data-id="${esc(task.id)}"><div class="split">
      <label>关联成果版本（可选）<select name="submissionId"><option value="">讨论整个任务</option>${versions.map((version) => `<option value="${esc(version.id)}">${esc(version.slotName)} · ${esc(version.author)} · 第 ${version.version} 版</option>`).join('')}</select></label>
      <label>提醒成员（可选）<select name="recipientId"><option value="">无需提醒</option>${[
        ...participants,
      ]
        .filter(([id]) => id !== me.id)
        .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`)
        .join('')}</select></label>
    </div><label>留言<textarea name="content" maxlength="1000" required placeholder="写下需要沟通的事项…"></textarea></label><div class="form-error" role="alert"></div><button type="submit" class="primary">发送留言</button></form>
    ${versions.length ? '<button data-action="annotation-new">添加定位意见</button>' : ''}
  </section>`;
}
