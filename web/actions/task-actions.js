import { S } from '../state.js';
import { $, esc, notify, attachmentList } from '../ui.js';
import { api } from '../api.js';
import { renderCards, renderList } from '../views/tasks.js';
import { formDataWithFiles, formEnd, modal, uploadOptions } from './shared.js';

const messages = {
  create: '任务已发布',
  edit: '任务已修改',
  assign: '已指派成员',
  'withdraw-task': '任务已撤回',
  'cancel-claim': '已取消该成员的认领',
  submit: '成果已提交',
};

function claimById(id) {
  return S.detail.slots.flatMap((slot) => slot.claims).find((claim) => claim.id === id);
}

function slotFields(slot = {}) {
  const persisted = Boolean(slot.id),
    deletable = persisted && !slot.claims?.some((claim) => claim.status !== 'withdrawn');
  return `<div class="slot-form">${persisted ? `<input type="hidden" name="slotId" value="${esc(slot.id)}">` : ''}<label>岗位名称<input name="slotName" maxlength="30" required placeholder="如文案、摄影、设计" value="${esc(slot.name || '')}"></label><label>所需人数<input name="capacity" type="number" min="1" max="20" step="1" value="${slot.capacity || 1}" required></label><label>每人预计工时<input name="hours" type="number" min="0.5" max="100" step="0.5" value="${slot.hours || 2}" required></label>${deletable || !persisted ? '<button type="button" class="ghost" data-action="remove-slot" aria-label="移除此岗位">移除</button>' : '<span class="small">当前有人认领，不可删除</span>'}</div>`;
}

function dateTimeValue(value) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(value))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function taskAttachmentFields(task = {}, copying = false) {
  const attachments = task.attachments || [],
    existing = attachments.length
      ? `<section class="form-section"><h3>${copying ? '复制任务附件' : '现有任务附件'}</h3><p class="muted">${copying ? '默认随新任务复用，不会重复存储文件；取消勾选即可不复制。' : '勾选后会在保存时从本任务移除；被其他复制任务使用的文件仍会保留。'}</p>${attachments.map((attachment) => `<label class="check"><input type="checkbox" name="${copying ? 'reuseAttachments' : 'removeAttachments'}" value="${esc(attachment.id)}" ${copying ? 'checked' : ''}> ${copying ? '随新任务复用' : '移除'}：${esc(attachment.original_name)}</label>`).join('')}</section>`
      : '';
  return `${existing}<label>上传任务附件（可选，最多 5 个）<input type="file" name="attachments" accept=".pdf,.docx,.png,.jpg,.jpeg,.gif,.webp" multiple></label><p class="muted">支持 PDF、DOCX、PNG、JPG/JPEG、GIF、WEBP；单个不超过 10 MB。任务总计最多保留 5 个附件，也可直接粘贴截图。</p><p class="small attach-hint" role="status"></p>`;
}

function showCreate(source) {
  const deadline = dateTimeValue(Date.now() + 3 * 86400000),
    copied = source
      ? `<div class="notice">已复制《${esc(source.title)}》的说明、附件与岗位；认领和提交记录不会复制，请确认截止时间后发布。</div>`
      : '',
    slots = source?.slots?.map((slot) => ({
      name: slot.name,
      capacity: slot.capacity,
      hours: slot.hours,
    }));
  modal(
    source ? '复制任务并发布' : '发布新任务',
    `<form data-form="create">${copied}${source ? `<input type="hidden" name="sourceTaskId" value="${esc(source.id)}">` : ''}<label>任务名称<input name="title" maxlength="80" required placeholder="例如：网络安全宣传周科普推送" value="${esc(source?.title || '')}"></label><label>任务说明与验收要求<textarea name="description" maxlength="6000" required placeholder="写清背景、交付格式、参考要求和注意事项…">${esc(source?.description || '')}</textarea></label><div class="split"><label>截止时间（北京时间）<input type="datetime-local" name="deadline" value="${deadline}" required></label><label>参考材料链接（可选）<input type="url" name="reference" maxlength="2000" placeholder="https://…" value="${esc(source?.reference || '')}"></label></div>${taskAttachmentFields(source, Boolean(source))}<section class="form-section"><h3>安排岗位</h3><div id="slots">${(slots?.length ? slots : [{}]).map(slotFields).join('')}</div><button type="button" data-action="add-slot">＋ 添加岗位</button></section>${formEnd('发布，开放认领')}</form>`,
    true,
  );
}

function showEdit() {
  const task = S.detail;
  modal(
    '修改已发布任务',
    `<form data-form="edit" data-id="${esc(task.id)}"><div class="notice">已结项任务不可修改；当前无人认领的岗位可以删除，已取消或退出的认领不占用岗位；所需人数不能少于当前已认领人数。</div><label>任务名称<input name="title" maxlength="80" required value="${esc(task.title)}"></label><label>任务说明与验收要求<textarea name="description" maxlength="6000" required>${esc(task.description)}</textarea></label><div class="split"><label>截止时间（北京时间）<input type="datetime-local" name="deadline" value="${dateTimeValue(task.deadline)}" required></label><label>参考材料链接（可选）<input type="url" name="reference" maxlength="2000" value="${esc(task.reference || '')}"></label></div>${taskAttachmentFields(task)}<section class="form-section"><h3>岗位与人数</h3><div id="slots">${task.slots.map(slotFields).join('')}</div><button type="button" data-action="add-slot">＋ 添加岗位</button></section>${formEnd('保存修改')}</form>`,
    true,
  );
}

export async function handleTaskAction(action, button) {
  if (action === 'task') {
    location.hash = 'task/' + button.dataset.id;
    return true;
  }
  if (action === 'filter') {
    S.filter = button.dataset.filter;
    renderList();
    return true;
  }
  if (action === 'create') {
    showCreate();
    return true;
  }
  if (action === 'copy-task') {
    showCreate(S.detail);
    return true;
  }
  if (action === 'edit-task') {
    showEdit();
    return true;
  }
  if (action === 'add-slot') {
    if ($('#slots').children.length >= 10) notify('最多设置 10 个岗位');
    else $('#slots').insertAdjacentHTML('beforeend', slotFields());
    return true;
  }
  if (action === 'remove-slot') {
    if ($('#slots').children.length === 1) notify('至少保留一个岗位');
    else button.closest('.slot-form').remove();
    return true;
  }
  if (action === 'claim') {
    modal(
      '认领岗位',
      `<form data-form="claim" data-id="${button.dataset.id}"><p class="text">认领「${esc(button.dataset.name)}」后，请在截止时间前提交成果。如时间冲突，可以填写原因退出。</p>${formEnd('确认认领')}</form>`,
    );
    return true;
  }
  if (action === 'assign') {
    const members = await api(
      '/api/tasks/' + encodeURIComponent(S.detail.id) + '/assignable-members',
    );
    if (!members.length) throw Error('暂无可指派的已审核成员');
    modal(
      '指派岗位',
      `<form data-form="assign" data-id="${esc(button.dataset.id)}"><p class="muted">将“${esc(button.dataset.name)}”指派给指定学号的成员；指派后会占用一个岗位名额。</p><label>成员学号<select name="studentId">${members.map((member) => `<option value="${esc(member.studentId)}">${esc(member.studentId)} · ${esc(member.nickname || member.name)} · ${esc(member.position || '干事')}</option>`).join('')}</select></label>${formEnd('确认指派')}</form>`,
    );
    return true;
  }
  if (action === 'withdraw-task') {
    modal(
      '撤回任务',
      `<form data-form="withdraw-task" data-id="${esc(S.detail.id)}"><div class="notice">撤回后不再允许认领、提交或审核，已有历史记录会保留；该操作不能用于已结项任务。</div><label>撤回说明（可选）<textarea name="reason" maxlength="500" placeholder="如活动取消、需求调整…"></textarea></label>${formEnd('确认撤回')}</form>`,
    );
    return true;
  }
  if (action === 'submit') {
    const claim = claimById(button.dataset.id),
      version = claim.submissions[0];
    modal(
      '提交成果',
      `<form data-form="submit" data-id="${claim.id}"><div class="notice">文字说明和附件可以同时提交，也可以只提交其中一种；至少提供一种。支持 PDF、DOCX、PNG、JPG/JPEG、GIF、WEBP，单个附件不超过 10 MB。</div><label>完成说明（可选）<textarea name="note" maxlength="4000" placeholder="完成内容、修改说明、需要关注的问题…">${esc(version?.note || '')}</textarea></label><label>作品链接（可选）<input type="url" name="link" maxlength="2000" placeholder="https://…" value="${esc(version?.link || '')}"></label><p class="muted">链接、文字和附件可以一起提交。请确保负责该任务的部长或副部长有权限打开链接；验收通过后，成果会向所有已审核成员公开。</p><label>附件（可选，最多 5 个，支持直接粘贴截图）<input type="file" name="attachments" accept=".pdf,.docx,.png,.jpg,.jpeg,.gif,.webp" multiple></label><p class="small attach-hint" role="status"></p><label>累计实际工时（包含修改）<input type="number" name="hours" min="0.1" max="200" step="0.1" required value="${version?.hours || ''}"></label>${formEnd('提交审核')}</form>`,
    );
    return true;
  }
  if (action === 'withdraw') {
    modal(
      '退出岗位',
      `<form data-form="withdraw" data-id="${button.dataset.id}"><p class="muted">确认后立即释放名额。原因将保留在工作记录中。</p><label>退出原因<textarea name="reason" maxlength="500" required placeholder="说明情况，方便负责人重新安排"></textarea></label>${formEnd('确认退出')}</form>`,
    );
    return true;
  }
  if (action === 'cancel-claim') {
    const claim = claimById(button.dataset.id);
    modal(
      '取消成员认领',
      `<form data-form="cancel-claim" data-id="${claim.id}"><div class="notice">仅能取消尚未提交成果的认领。取消后会释放岗位名额、保留认领历史，并通知该成员。</div><p><strong>${esc(claim.nickname || claim.name)}</strong> · ${esc(claim.name)}</p><label>取消说明（可选）<textarea name="reason" maxlength="500" placeholder="如工作安排调整、成员无法继续参与…"></textarea></label>${formEnd('确认取消认领')}</form>`,
    );
    return true;
  }
  if (action === 'review') {
    const claim = claimById(button.dataset.id),
      version = claim.submissions[0];
    modal(
      '审核成果',
      `<form data-form="review" data-id="${claim.id}" data-submission="${version.id}"><p><strong>${esc(claim.name)}</strong> · 第 ${version.version} 版</p>${version.link ? `<a href="${esc(version.link)}" target="_blank" rel="noopener noreferrer">打开作品链接 ↗</a>` : ''}${version.attachments?.length ? attachmentList(version.attachments) : ''}<label>审核结果<select name="decision"><option value="approved">验收通过</option><option value="revision">退回修改</option></select></label><label>审核意见<textarea name="note" maxlength="2000" placeholder="退回时必须说明具体修改要求"></textarea></label>${formEnd('提交审核结果')}</form>`,
    );
    return true;
  }
  return false;
}

export async function submitTaskForm(type, form, data) {
  if (type === 'create' || type === 'edit') {
    data.deadline = data.deadline + ':00+08:00';
    delete data.attachments;
    delete data.removeAttachments;
    delete data.reuseAttachments;
    const removed = [...form.querySelectorAll('[name="removeAttachments"]:checked')].map(
        (input) => input.value,
      ),
      reused = [...form.querySelectorAll('[name="reuseAttachments"]:checked')].map(
        (input) => input.value,
      ),
      fileInput = form.querySelector('input[type="file"]');
    const retainedCount =
      type === 'edit'
        ? Math.max(0, (S.detail?.attachments?.length || 0) - removed.length)
        : reused.length;
    if (retainedCount + (fileInput?.files?.length || 0) > 5)
      throw Error('每个任务最多保留 5 个附件，请先减少现有或新选文件');
    if (removed.length) data.removeAttachments = removed;
    if (reused.length) data.reuseAttachments = reused;
    data.slots = [...form.querySelectorAll('.slot-form')].map((element) => ({
      id: element.querySelector('[name="slotId"]')?.value || undefined,
      name: element.querySelector('[name="slotName"]').value,
      capacity: Number(element.querySelector('[name="capacity"]').value),
      hours: Number(element.querySelector('[name="hours"]').value),
    }));
    if (fileInput?.files?.length) {
      data.slots = JSON.stringify(data.slots);
      data = formDataWithFiles(data, [...fileInput.files]);
    }
    const result =
      type === 'create'
        ? await api(
            '/api/tasks',
            'POST',
            data,
            data instanceof FormData ? uploadOptions(form) : undefined,
          )
        : await api(
            '/api/tasks/' + encodeURIComponent(form.dataset.id),
            'PUT',
            data,
            data instanceof FormData ? uploadOptions(form) : undefined,
          );
    return { result, message: messages[type] };
  }
  if (type === 'claim') {
    await api('/api/slots/' + form.dataset.id + '/claim', 'POST', {});
    return { message: '已认领岗位' };
  }
  if (type === 'assign') {
    const result = await api('/api/slots/' + form.dataset.id + '/assign', 'POST', data);
    return { result, message: messages.assign };
  }
  if (type === 'withdraw-task') {
    const result = await api('/api/tasks/' + form.dataset.id + '/withdraw', 'POST', data);
    return { result, message: messages['withdraw-task'] };
  }
  if (['submit', 'withdraw', 'cancel-claim', 'review'].includes(type)) {
    if (type === 'submit') {
      data.hours = Number(data.hours);
      const fileInput = form.querySelector('input[type="file"]');
      delete data.attachments;
      if (fileInput?.files?.length) data = formDataWithFiles(data, [...fileInput.files]);
    }
    if (type === 'review') data.submissionId = form.dataset.submission;
    const action = type === 'cancel-claim' ? 'cancel' : type;
    const result = await api(
      '/api/claims/' + form.dataset.id + '/' + action,
      'POST',
      data,
      data instanceof FormData ? uploadOptions(form) : undefined,
    );
    return { result, message: messages[type] || '已保存' };
  }
  return null;
}

export function updateTaskCards() {
  renderCards();
}
