import { taskHash } from '../router.js';
import { saveDraft } from '../drafts.js';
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

const taskTemplates = {
  article: {
    title: '活动推送文案',
    description: '写明活动时间、地点、参与方式和信息来源；提交前核对事实与文字。',
    slots: [
      { name: '撰稿', capacity: 1, hours: 3 },
      { name: '编辑排版', capacity: 1, hours: 2 },
    ],
    checklist: ['完整文案及事实来源', '可编辑源文件或链接', '发布预览'],
  },
  poster: {
    title: '活动宣传海报',
    description: '依据活动信息制作海报，核对时间地点与报名方式。',
    slots: [{ name: '视觉设计', capacity: 1, hours: 4 }],
    checklist: ['成品预览图', '可编辑源文件或链接', '文案与活动信息已核对'],
  },
  photo: {
    title: '活动摄影',
    description: '拍摄活动现场与关键环节，注意肖像授权和图片说明。',
    slots: [{ name: '现场摄影', capacity: 2, hours: 3 }],
    checklist: ['精选照片', '原片或网盘链接', '图片说明和拍摄时间'],
  },
};

function checklistFields(task = {}) {
  return `<label>交付清单（可选，每行一项，最多 10 项）<textarea name="checklistText" rows="4" placeholder="例如：成品图、可编辑源文件、发布预览">${esc((task.checklist || []).join('\n'))}</textarea></label><p class="small">成员提交成果时需逐项确认，历史版本会保留当时的清单。</p>`;
}

function claimById(id) {
  return S.detail.slots.flatMap((slot) => slot.claims).find((claim) => claim.id === id);
}

function slotFields(slot = {}) {
  const persisted = Boolean(slot.id),
    deletable = persisted && !slot.claims?.some((claim) => claim.status !== 'withdrawn');
  return `<div class="slot-form">${persisted ? `<input type="hidden" name="slotId" value="${esc(slot.id)}">` : ''}<label>岗位名称<input name="slotName" maxlength="30" required placeholder="如文案、摄影、设计" value="${esc(slot.name || '')}"></label><label>所需人数<input name="capacity" type="number" min="1" max="20" step="1" value="${slot.capacity || 1}" required></label><label>每人预计工时<input name="hours" type="number" min="0.5" max="100" step="0.5" value="${slot.hours || 2}" required></label><label>阶段时间（可选，北京时间）<input name="stageDeadline" type="datetime-local" value="${slot.stage_deadline ? dateTimeValue(slot.stage_deadline) : ''}"></label>${deletable || !persisted ? '<button type="button" class="ghost" data-action="remove-slot" aria-label="移除此岗位">移除</button>' : '<span class="small">当前有人认领，不可删除</span>'}</div>`;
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
  return `${existing}<label>上传任务附件（可选，最多 5 个）<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple></label><p class="muted">支持 PDF、DOCX、PPTX、XLSX、PNG、JPG/JPEG、GIF、WEBP；单个不超过 10 MB。任务总计最多保留 5 个附件，也可直接粘贴截图。</p><p class="small attach-hint" role="status"></p>`;
}

function materialFields(task = {}) {
  return `<fieldset class="linked-materials"><legend>关联工作资料</legend><p class="small">把已有规范放到任务里，成员可直接查看。</p><div class="material-picker">${(task.materials || []).map((item) => `<label class="check"><input type="checkbox" name="materialIds" value="${esc(item.id)}" checked>${esc(item.title)}</label>`).join('')}</div><button type="button" data-action="choose-materials">选择部门资料</button></fieldset>`;
}
export function showReview(item) {
  const comparison =
    item.previousNote || item.changeSummary
      ? `<div class="review-comparison"><section><h3>上次修改要求</h3><p class="text">${esc(item.previousNote || '首次提交')}</p></section><section><h3>本次修改说明</h3><p class="text">${esc(item.changeSummary || '未单独填写')}</p></section></div>`
      : '';
  modal(
    '审核成果',
    `<form data-form="review" data-id="${item.claimId}" data-submission="${item.submissionId}"><h3>${esc(item.taskTitle || S.detail?.title || '')}</h3><p>${esc(item.slotName || '')} · ${esc(item.nickname || item.name)} · 第 ${item.version} 版 · 累计 ${item.hours} 小时</p>${comparison}<section class="review-preview"><h3>本次完成说明</h3><p class="text">${esc(item.note || '未填写文字说明')}</p>${item.link ? `<a href="${esc(item.link)}" target="_blank" rel="noopener noreferrer">打开作品链接 ↗</a>` : ''}${attachmentList(item.attachments)}</section><label>审核结果<select name="decision"><option value="approved">验收通过</option><option value="revision">退回修改</option></select></label><div class="quick-review-notes">${['请补充事实来源', '请按规范调整排版', '请补充可编辑源文件'].map((note) => `<button type="button" data-action="review-phrase" data-note="${note}">${note}</button>`).join('')}</div><label>审核意见<textarea name="note" maxlength="2000" placeholder="退回时必须说明具体修改要求"></textarea></label><label class="check"><input type="checkbox" name="reviewNext" value="1" checked>处理后继续审核下一份</label>${formEnd('提交审核结果')}</form>`,
    true,
  );
}
export async function continueReview() {
  S.reviews = await api('/api/reviews');
  const next = S.reviews.find((item) => !S.reviewTask || item.taskId === S.reviewTask);
  if (next) showReview(next);
  else notify('待审核成果已全部处理');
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
    `<form data-form="create">${copied}${source ? `<input type="hidden" name="sourceTaskId" value="${esc(source.id)}">` : '<div class="row wrap"><label>常用任务模板<select name="taskTemplate"><option value="">从空白开始</option><option value="article">推送文案</option><option value="poster">宣传海报</option><option value="photo">活动摄影</option></select></label><button type="button" data-action="apply-task-template">套用模板</button></div>'}<section class="form-section"><h3>基本信息</h3><label>任务名称<input name="title" maxlength="80" required placeholder="例如：网络安全宣传周科普推送" value="${esc(source?.title || '')}"></label><label>任务说明与验收要求<textarea name="description" maxlength="6000" required placeholder="写清背景、交付格式、参考要求和注意事项…">${esc(source?.description || '')}</textarea></label><div class="split"><label>截止时间（北京时间）<input type="datetime-local" name="deadline" value="${deadline}" required></label><label>参考材料链接（可选）<input type="url" name="reference" maxlength="2000" placeholder="https://…" value="${esc(source?.reference || '')}"></label></div>${checklistFields(source)}</section><section class="form-section"><h3>附件与参考资料</h3>${taskAttachmentFields(source, Boolean(source))}${materialFields(source)}</section><section class="form-section"><h3>安排岗位</h3><div id="slots">${(slots?.length ? slots : [{}]).map(slotFields).join('')}</div><button type="button" data-action="add-slot">＋ 添加岗位</button></section>${formEnd('发布，开放认领')}</form>`,
    true,
  );
}

function showEdit() {
  const task = S.detail;
  modal(
    '修改已发布任务',
    `<form data-form="edit" data-id="${esc(task.id)}"><input type="hidden" name="revision" value="${task.revision}"><div class="notice">已结项任务不可修改；当前无人认领的岗位可以删除，已取消或退出的认领不占用岗位；所需人数不能少于当前已认领人数。</div><section class="form-section"><h3>基本信息</h3><label>任务名称<input name="title" maxlength="80" required value="${esc(task.title)}"></label><label>任务说明与验收要求<textarea name="description" maxlength="6000" required>${esc(task.description)}</textarea></label><div class="split"><label>截止时间（北京时间）<input type="datetime-local" name="deadline" value="${dateTimeValue(task.deadline)}" required></label><label>参考材料链接（可选）<input type="url" name="reference" maxlength="2000" value="${esc(task.reference || '')}"></label></div>${checklistFields(task)}</section><section class="form-section"><h3>附件与参考资料</h3>${taskAttachmentFields(task)}${materialFields(task)}</section><section class="form-section"><h3>岗位与人数</h3><div id="slots">${task.slots.map(slotFields).join('')}</div><button type="button" data-action="add-slot">＋ 添加岗位</button></section>${formEnd('保存修改')}</form>`,
    true,
  );
}

export async function handleTaskAction(action, button) {
  if (action === 'apply-task-template') {
    const form = button.closest('form');
    const template = taskTemplates[form.elements.taskTemplate.value];
    if (!template) return true;
    form.elements.title.value = template.title;
    form.elements.description.value = template.description;
    form.elements.checklistText.value = template.checklist.join('\n');
    form.querySelector('#slots').innerHTML = template.slots.map(slotFields).join('');
    saveDraft(form);
    return true;
  }
  if (action === 'task') {
    location.hash = taskHash(button.dataset.id, button.dataset.claim, button.dataset.submission);
    return true;
  }
  if (action === 'choose-materials') {
    const form = button.closest('form');
    const selected = new Set(
      [...form.querySelectorAll('[name="materialIds"]:checked')].map((input) => input.value),
    );
    for (const id of form._restoredFields?.materialIds || []) selected.add(id);
    const materials = await api('/api/materials');
    form.querySelector('.material-picker').innerHTML =
      materials
        .map(
          (item) =>
            `<label class="check"><input type="checkbox" name="materialIds" value="${item.id}" ${selected.has(item.id) ? 'checked' : ''}>${esc(item.title)}${item.audience ? ` · ${esc(item.audience)}` : ''}</label>`,
        )
        .join('') || '<p class="small">暂无工作资料。</p>';
    button.hidden = true;
    saveDraft(form);
    return true;
  }
  if (action === 'queue-review') {
    const item = S.reviews.find((item) => item.claimId === button.dataset.id);
    if (!item) throw Error('成果已更新，请刷新审核队列');
    showReview(item);
    return true;
  }
  if (action === 'review-phrase') {
    const form = button.closest('form');
    form.elements.decision.value = 'revision';
    const field = form.elements.note;
    field.value += (field.value ? '；' : '') + button.dataset.note;
    field.required = true;
    field.focus();
    return true;
  }
  if (action === 'filter') {
    S.filter = button.dataset.filter;
    renderList();
    return true;
  }
  if (action === 'tasks-more') {
    S.taskVisibleCount += 24;
    renderCards();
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
    const revisionField =
      claim.status === 'revision'
        ? '<label>本次修改了什么<textarea name="changeSummary" maxlength="1000" required placeholder="逐项说明如何处理上次退回意见"></textarea></label>'
        : '';
    modal(
      claim.status === 'revision' ? '修改并重新提交' : '提交成果',
      `<form data-form="submit" data-id="${claim.id}">${claim.status === 'revision' && version?.review_note ? `<div class="review-note">修改要求：${esc(version.review_note)}</div>` : ''}${version?.attachments?.length ? '<p class="small">历史版本附件仍保留；本次成果的附件请重新选择。</p>' : ''}<div class="notice">文字说明和附件可以同时提交，也可以只提交其中一种；至少提供一种。支持 PDF、DOCX、PPTX、XLSX、PNG、JPG/JPEG、GIF、WEBP，单个附件不超过 10 MB。</div>${revisionField}<label>完成说明（可选）<textarea name="note" maxlength="4000" placeholder="完成内容、修改说明、需要关注的问题…">${esc(version?.note || '')}</textarea></label><label>作品链接（可选）<input type="url" name="link" maxlength="2000" placeholder="https://…" value="${esc(version?.link || '')}"></label><p class="muted">链接、文字和附件可以一起提交。请确保负责该任务的部长或副部长有权限打开链接；验收通过后，成果会向所有已审核成员公开。</p><label>附件（可选，最多 5 个，支持直接粘贴截图）<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple></label><p class="small attach-hint" role="status"></p>${(S.detail.checklist || []).length ? `<fieldset><legend>交付清单 · 请逐项确认</legend>${S.detail.checklist.map((item) => `<label class="check"><input type="checkbox" name="checklistDone" value="${esc(item)}" required>${esc(item)}</label>`).join('')}</fieldset>` : ''}<label>累计实际工时（包含修改）<input type="number" name="hours" min="0.1" max="200" step="0.1" required value="${version?.hours || ''}"></label>${formEnd('提交审核')}</form>`,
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
    const slot = S.detail.slots.find((slot) => slot.claims.some((item) => item.id === claim.id));
    showReview({
      ...version,
      changeSummary: version.change_summary,
      claimId: claim.id,
      submissionId: version.id,
      name: claim.name,
      nickname: claim.nickname,
      slotName: slot?.name,
      taskTitle: S.detail.title,
      previousNote: claim.submissions.slice(1).find((item) => item.decision === 'revision')
        ?.review_note,
    });
    return true;
  }
  return false;
}

export async function submitTaskForm(type, form, data) {
  if (type === 'task-comment') {
    await api('/api/tasks/' + encodeURIComponent(form.dataset.id) + '/comments', 'POST', data);
    return { message: '留言已发送' };
  }
  if (type === 'create' || type === 'edit') {
    data.deadline = data.deadline + ':00+08:00';
    data.checklist = (form.elements?.checklistText?.value || '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    delete data.checklistText;
    delete data.taskTemplate;
    data.materialIds = [...form.querySelectorAll('[name="materialIds"]:checked')].map(
      (input) => input.value,
    );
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
    data.slots = [...form.querySelectorAll('.slot-form')].map((element) => {
      const stageInput = element.querySelector('[name="stageDeadline"]');
      return {
        id: element.querySelector('[name="slotId"]')?.value || undefined,
        name: element.querySelector('[name="slotName"]').value,
        capacity: Number(element.querySelector('[name="capacity"]').value),
        hours: Number(element.querySelector('[name="hours"]').value),
        ...(stageInput
          ? { stageDeadline: stageInput.value ? stageInput.value + ':00+08:00' : '' }
          : {}),
      };
    });
    if (fileInput?.files?.length) {
      data.slots = JSON.stringify(data.slots);
      data.checklist = JSON.stringify(data.checklist);
      if (!data.materialIds.length) data.materialIds = '';
      data = formDataWithFiles(data, [...fileInput.files]);
    }
    let result;
    try {
      result =
        type === 'create'
          ? await api('/api/tasks', 'POST', data, uploadOptions(form))
          : await api(
              '/api/tasks/' + encodeURIComponent(form.dataset.id),
              'PUT',
              data,
              uploadOptions(form),
            );
    } catch (error) {
      if (type === 'edit' && error.message?.includes('任务已有新的修改')) {
        const latest = await api('/api/tasks/' + encodeURIComponent(form.dataset.id));
        const names = {
          title: '名称',
          description: '说明',
          deadline: '截止时间',
          reference: '参考链接',
          checklist_json: '交付清单',
        };
        const changed = Object.keys(names)
          .filter((key) => S.detail?.[key] !== latest[key])
          .map((key) => names[key]);
        throw Error(
          `任务已有新版本，变更涉及${changed.join('、') || '此任务'}。当前填写仍在窗口中，请先复制需要保留的内容，再刷新核对。`,
        );
      }
      throw error;
    }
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
      data.checklistDone = [...form.querySelectorAll('[name="checklistDone"]:checked')].map(
        (input) => input.value,
      );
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
      uploadOptions(form),
    );
    return { result, message: messages[type] || '已保存' };
  }
  return null;
}

export function updateTaskCards() {
  renderCards();
}
