import { S } from './state.js';
import { esc } from './ui.js';
const types = new Set(['create', 'edit', 'submit', 'material']);
const memory = new Map();
const prefix = 'publicity-draft:';
function storageGet(key) {
  try {
    return sessionStorage.getItem(key) || memory.get(key);
  } catch {
    return memory.get(key);
  }
}
function storageSet(key, value) {
  memory.set(key, value);
  try {
    sessionStorage.setItem(key, value);
  } catch {}
}
function storageRemove(key) {
  memory.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {}
}
export function draftKey(form, userId = S.me?.id) {
  if (!userId || !types.has(form?.dataset.form)) return null;
  const source = form.querySelector('[name="sourceTaskId"]')?.value || '';
  return `${prefix}${userId}:${form.dataset.form}:${form.dataset.id || source || 'new'}`;
}
export function snapshotForm(form) {
  const fields = {};
  for (const field of [...(form.elements || [])]) {
    if (
      !field.name ||
      ['file', 'password', 'submit', 'button'].includes(field.type) ||
      field.closest('.slot-form')
    )
      continue;
    if (['checkbox', 'radio'].includes(field.type) && !field.checked) continue;
    (fields[field.name] ||= []).push(field.value);
  }
  const slots = [...form.querySelectorAll('.slot-form')].map((row) =>
    Object.fromEntries(
      [...row.querySelectorAll('input')].map((field) => [field.name, field.value]),
    ),
  );
  const files = [...form.querySelectorAll('input[type="file"]')].flatMap((input) =>
    [...input.files].map((file) => file.name),
  );
  return { fields, slots, files };
}
export function saveDraft(form) {
  if (!form?._draftKey || !form._draftReady) return;
  const snapshot = snapshotForm(form);
  const serialized = JSON.stringify(snapshot);
  form._dirty = serialized !== form._initialDraft;
  if (form._dirty) storageSet(form._draftKey, JSON.stringify({ ...snapshot, savedAt: Date.now() }));
  else storageRemove(form._draftKey);
  const status = form.querySelector('.draft-status');
  if (status)
    status.textContent = form._dirty
      ? '草稿已保存在当前浏览器标签页；附件需在重新打开后选择。'
      : '填写内容会自动保存为草稿。';
}
export function attachDraft(form) {
  if (!form?.querySelectorAll || !form.elements) return;
  const key = draftKey(form);
  if (!key) return;
  form._draftKey = key;
  form._initialDraft = JSON.stringify(snapshotForm(form));
  let saved;
  try {
    saved = JSON.parse(storageGet(key) || 'null');
  } catch {}
  if (saved?.savedAt && Date.now() - saved.savedAt < 7 * 86400000) {
    form._restoredFields = saved.fields;
    const picker = form.querySelector('.material-picker');
    if (picker)
      for (const id of saved.fields?.materialIds || []) {
        if (![...picker.querySelectorAll('input')].some((input) => input.value === id)) {
          const label = document.createElement('label');
          label.className = 'check';
          label.innerHTML = `<input type="checkbox" name="materialIds" value="${esc(id)}" checked>草稿关联资料（点击选择部门资料查看标题）`;
          picker.append(label);
        }
      }
    if (saved.slots?.length && form.querySelector('#slots')) {
      form.querySelector('#slots').innerHTML = saved.slots
        .map(
          (slot) =>
            `<div class="slot-form">${slot.slotId ? `<input type="hidden" name="slotId" value="${esc(slot.slotId)}">` : ''}<label>岗位名称<input name="slotName" maxlength="30" required value="${esc(slot.slotName)}"></label><label>所需人数<input name="capacity" type="number" min="1" max="20" required value="${esc(slot.capacity)}"></label><label>每人预计工时<input name="hours" type="number" min="0.5" max="100" step="0.5" required value="${esc(slot.hours)}"></label><button type="button" class="ghost" data-action="remove-slot">移除</button></div>`,
        )
        .join('');
    }
    for (const field of [...form.elements]) {
      if (
        !field.name ||
        field.closest('.slot-form') ||
        ['file', 'password', 'submit', 'button'].includes(field.type)
      )
        continue;
      const values = saved.fields?.[field.name] || [];
      if (['checkbox', 'radio'].includes(field.type)) field.checked = values.includes(field.value);
      else if (values.length) field.value = values[0];
    }
  } else if (saved) {
    storageRemove(key);
    saved = null;
  }
  form._draftReady = true;
  form._dirty = Boolean(saved);
  const status = document.createElement('p');
  status.className = 'small draft-status';
  status.setAttribute('role', 'status');
  status.textContent = saved
    ? `已恢复草稿${saved.files?.length ? '；请重新选择附件：' + saved.files.join('、') : ''}。`
    : '填写内容会自动保存为草稿。';
  form.prepend(status);
}
export function clearDraft(form) {
  if (form?._draftKey) storageRemove(form._draftKey);
  if (form) {
    form._dirty = false;
    form._draftReady = false;
  }
}
export function clearUserDrafts(userId) {
  const start = `${prefix}${userId}:`;
  for (const key of [...memory.keys()]) if (key.startsWith(start)) storageRemove(key);
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(start)) storageRemove(key);
  } catch {}
}
export function closeDialog({ force = false } = {}) {
  const dialog = document.querySelector('#dialog');
  if (!dialog?.open) return true;
  const form = dialog.querySelector?.('form');
  if (form?._controller && !force) {
    form.querySelector('.form-error').textContent =
      '操作正在进行。上传可点“取消上传”；保存完成前请稍候。';
    return false;
  }
  saveDraft(form);
  if (
    !force &&
    form?._dirty &&
    typeof window.confirm === 'function' &&
    !window.confirm('关闭填写窗口？文字草稿会保留，附件需要重新选择。')
  )
    return false;
  dialog.close();
  return true;
}
export function preserveExpiredSession() {
  const dialog = document.querySelector('#dialog');
  const form = dialog?.querySelector?.('form');
  saveDraft(form);
  const sourceId = form?.querySelector('[name="sourceTaskId"]')?.value;
  S.resume = {
    sourceId,
    userId: S.me?.id,
    hash: location.hash,
    action: types.has(form?.dataset.form)
      ? { edit: 'edit-task', material: form.dataset.id ? 'edit-material' : 'create-material' }[
          form.dataset.form
        ] || (form.dataset.form === 'create' && sourceId ? 'copy-task' : form.dataset.form)
      : '',
    id: form?.dataset.id,
  };
  closeDialog({ force: true });
}
export function registerDraftEvents() {
  for (const type of ['input', 'change'])
    document.addEventListener(type, (event) => saveDraft(event.target.closest?.('form')));
  document.querySelector('#dialog')?.addEventListener?.('cancel', (event) => {
    event.preventDefault();
    closeDialog();
  });
  window.addEventListener('beforeunload', (event) => {
    const form = document.querySelector('#dialog')?.querySelector?.('form');
    saveDraft(form);
    if (form?._dirty || form?._controller) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}
