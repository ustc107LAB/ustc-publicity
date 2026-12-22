import { S } from './state.js';
import { apiUrl } from './api-url.js';
import { esc, notify } from './ui.js';
const types = new Set(['create', 'edit', 'submit', 'material']);
const memory = new Map();
const prefix = 'publicity-draft:';
const remoteQueues = new Map();
const remoteTimers = new Map();
const remoteSnapshots = new Map();
const remoteVersions = new Map();
const remoteConflicts = new Map();
const remoteWriteGenerations = new Map();
function remoteKey(form) {
  const source = form.querySelector('[name="sourceTaskId"]')?.value || '';
  return `${form.dataset.form}:${form.dataset.id || source || 'new'}`;
}
function remoteUrl(key) {
  return apiUrl(`/api/drafts?key=${encodeURIComponent(key)}`);
}
function queueRemote(key, method, content) {
  const [owner, draft] = key.split('|');
  const previous = remoteQueues.get(key) || Promise.resolve();
  const pending = previous
    .catch(() => {})
    .then(async () => {
      if (S.me?.id !== owner) return;
      // Queued saves must also stop after a conflict, including queued deletes.
      if (remoteConflicts.has(key)) throw Error('draft_conflict');
      remoteWriteGenerations.set(key, (remoteWriteGenerations.get(key) || 0) + 1);
      const version = remoteVersions.get(key) ?? 0;
      const response = await fetch(
        remoteUrl(draft) + (method === 'DELETE' ? `&revision=${version}` : ''),
        {
          method,
          credentials: 'same-origin',
          keepalive: true,
          // The backend validates Content-Type on every write, including empty DELETEs.
          headers: { 'Content-Type': 'application/json' },
          body:
            method === 'PUT' ? JSON.stringify({ content, expectedRevision: version }) : undefined,
        },
      );
      if (response.status === 409) {
        // Freeze writes even if reading the conflicting version fails.
        remoteConflicts.set(key, { unavailable: true });
        try {
          const current = await fetch(remoteUrl(draft), { credentials: 'same-origin' });
          if (current.ok) remoteConflicts.set(key, await current.json());
        } catch {
          // The conflicting version is still unresolved; keep writes frozen.
        }
        throw Error('draft_conflict');
      }
      if (!response.ok) throw Error('草稿同步失败');
      if (method === 'PUT') remoteVersions.set(key, (await response.json()).revision);
      else remoteVersions.set(key, 0);
      remoteConflicts.delete(key);
    });
  remoteQueues.set(key, pending);
  pending.then(
    () => {
      if (remoteQueues.get(key) === pending) remoteQueues.delete(key);
    },
    () => {
      if (remoteQueues.get(key) === pending) remoteQueues.delete(key);
    },
  );
  return pending;
}
function showConflict(form) {
  const status = form?._draftReady && form.querySelector('.draft-status');
  if (!status) return;
  const markup = remoteConflicts.get(form._remoteDraftKey)?.unavailable
    ? '账号草稿发生冲突，暂时无法读取。填写已保存在本机；请重新打开表单后选择版本。'
    : '账号草稿已在其他设备修改。本机填写仍保留。 <button type="button" data-draft-choice="local">用本机版本覆盖</button> <button type="button" data-draft-choice="remote">使用账号版本</button>';
  // A field's blur/change fires between mousedown and click on a choice button.
  // Replacing identical buttons here would remove the click target mid-gesture.
  if (status.innerHTML !== markup) status.innerHTML = markup;
}
function scheduleRemote(key, content, immediate = false, form) {
  clearTimeout(remoteTimers.get(key));
  remoteSnapshots.set(key, content);
  const flush = () => {
    remoteTimers.delete(key);
    const latest = remoteSnapshots.get(key);
    remoteSnapshots.delete(key);
    queueRemote(key, latest ? 'PUT' : 'DELETE', latest)
      .then(() => {
        const status = form?._draftReady && form.querySelector('.draft-status');
        if (status && JSON.stringify(snapshotForm(form)) === JSON.stringify(latest))
          status.textContent = '草稿已同步到账号；附件需在重新打开后选择。';
      })
      .catch((error) => {
        const status = form?._draftReady && form.querySelector('.draft-status');
        if (!status) return;
        if (error.message === 'draft_conflict') {
          showConflict(form);
        } else status.textContent = '草稿已保存在本机，账号同步失败；请检查网络。';
      });
  };
  if (immediate) flush();
  else remoteTimers.set(key, setTimeout(flush, 500));
}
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
export function saveDraft(form, immediate = false) {
  if (!form?._draftKey || !form._draftReady) return;
  const snapshot = snapshotForm(form);
  const serialized = JSON.stringify(snapshot);
  form._dirty = serialized !== form._initialDraft;
  form._draftTouched = true;
  if (form._dirty) storageSet(form._draftKey, JSON.stringify({ ...snapshot, savedAt: Date.now() }));
  else storageRemove(form._draftKey);
  if (form._dirty || form._remoteLoaded)
    scheduleRemote(form._remoteDraftKey, form._dirty ? snapshot : null, immediate, form);
  const status = form.querySelector('.draft-status');
  if (remoteConflicts.has(form._remoteDraftKey)) {
    showConflict(form);
    return;
  }
  if (status)
    status.textContent = form._dirty
      ? '草稿已保存在本机，正在同步到账号；附件需在重新打开后选择。'
      : '填写内容会自动保存为草稿。';
}
function restoreDraft(form, saved) {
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
          `<div class="slot-form">${slot.slotId ? `<input type="hidden" name="slotId" value="${esc(slot.slotId)}">` : ''}<label>岗位名称<input name="slotName" maxlength="30" required value="${esc(slot.slotName)}"></label><label>所需人数<input name="capacity" type="number" min="1" max="20" required value="${esc(slot.capacity)}"></label><label>每人预计工时<input name="hours" type="number" min="0.5" max="100" step="0.5" required value="${esc(slot.hours)}"></label><label>阶段时间（可选，北京时间）<input name="stageDeadline" type="datetime-local" value="${esc(slot.stageDeadline || '')}"></label><button type="button" class="ghost" data-action="remove-slot">移除</button></div>`,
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
    else field.value = values[0] ?? '';
  }
}
export function attachDraft(form) {
  if (!form?.querySelectorAll || !form.elements) return;
  const key = draftKey(form);
  if (!key) return;
  form._draftKey = key;
  form._remoteDraftKey = `${S.me.id}|${remoteKey(form)}`;
  form._initialDraft = JSON.stringify(snapshotForm(form));
  let saved;
  try {
    saved = JSON.parse(storageGet(key) || 'null');
  } catch {}
  if (saved?.savedAt && Date.now() - saved.savedAt < 7 * 86400000) restoreDraft(form, saved);
  else if (saved) {
    storageRemove(key);
    saved = null;
  }
  form._draftReady = true;
  form._dirty = Boolean(saved);
  form._remoteLoaded = false;
  const status = document.createElement('p');
  status.className = 'small draft-status';
  status.setAttribute('role', 'status');
  status.textContent = saved
    ? `已恢复草稿${saved.files?.length ? '；请重新选择附件：' + saved.files.join('、') : ''}。`
    : '填写内容会自动保存为草稿。';
  form.prepend(status);
  const restoredSnapshot = JSON.stringify(snapshotForm(form));
  const userId = S.me?.id;
  const readGeneration = remoteWriteGenerations.get(form._remoteDraftKey) || 0;
  fetch(remoteUrl(remoteKey(form)), { credentials: 'same-origin' })
    .then(async (response) => {
      if (!response.ok) throw Error('草稿读取失败');
      return response.json();
    })
    .then((remote) => {
      if (!form._draftReady || S.me?.id !== userId) return;
      form._remoteLoaded = true;
      // The opening GET may describe the state before a save, deletion or conflict.
      // Only that write's response can update its revision and conflict snapshot.
      if ((remoteWriteGenerations.get(form._remoteDraftKey) || 0) !== readGeneration) return;
      if (remoteConflicts.has(form._remoteDraftKey)) {
        remoteConflicts.set(form._remoteDraftKey, remote);
        showConflict(form);
        return;
      }
      remoteVersions.set(form._remoteDraftKey, remote.revision || 0);
      if (form._draftTouched) return;
      if (JSON.stringify(snapshotForm(form)) !== restoredSnapshot) return;
      const remoteTime = Date.parse(remote.updatedAt || '') || 0;
      if (remote.content && remoteTime > (saved?.savedAt || 0)) {
        restoreDraft(form, remote.content);
        form._dirty = true;
        status.textContent = `已从账号恢复草稿${remote.content.files?.length ? '；请重新选择附件：' + remote.content.files.join('、') : ''}。`;
        storageSet(key, JSON.stringify({ ...remote.content, savedAt: remoteTime }));
      } else if (saved && remoteTime < saved.savedAt) {
        scheduleRemote(form._remoteDraftKey, {
          fields: saved.fields,
          slots: saved.slots,
          files: saved.files,
        });
      }
    })
    .catch(() => {
      if (!form._draftReady || form._draftTouched) return;
      status.textContent = saved
        ? '已恢复本机草稿；账号同步暂不可用，请保持此标签页。'
        : '账号草稿暂不可用，填写内容仍会保存在本机标签页。';
    });
}
export function clearDraft(form) {
  if (form?._draftKey) storageRemove(form._draftKey);
  if (form?._remoteDraftKey) scheduleRemote(form._remoteDraftKey, null, true);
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
  saveDraft(form, true);
  if (
    !force &&
    form?._dirty &&
    typeof window.confirm === 'function' &&
    !window.confirm('关闭填写窗口？文字草稿会保留，附件需要重新选择。')
  )
    return false;
  dialog.close();
  if (form) form._draftReady = false;
  return true;
}
export function preserveExpiredSession() {
  const dialog = document.querySelector('#dialog');
  const form = dialog?.querySelector?.('form');
  saveDraft(form, true);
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
  document.querySelector('#dialog')?.addEventListener?.('click', (event) => {
    const choice = event.target.closest?.('[data-draft-choice]');
    if (!choice) return;
    const form = choice.closest?.('form');
    const key = form?._remoteDraftKey;
    const remote = remoteConflicts.get(key);
    if (!form?._draftReady || !remote || remote.unavailable) return;
    clearTimeout(remoteTimers.get(key));
    remoteTimers.delete(key);
    remoteSnapshots.delete(key);
    remoteVersions.set(key, remote.revision || 0);
    remoteConflicts.delete(key);
    form._draftTouched = true;
    const status = form.querySelector('.draft-status');
    if (choice.dataset.draftChoice === 'remote') {
      if (!remote.content) {
        storageRemove(form._draftKey);
        form._draftReady = false;
        remoteConflicts.delete(key);
        document.querySelector('#dialog')?.close();
        notify('账号草稿已删除；重新打开表单可从原始内容开始。');
        return;
      }
      restoreDraft(form, remote.content);
      storageSet(form._draftKey, JSON.stringify({ ...remote.content, savedAt: Date.now() }));
      form._dirty = true;
      remoteConflicts.delete(key);
      if (status) status.textContent = '已使用账号版本；附件仍需重新选择。';
    } else {
      scheduleRemote(key, snapshotForm(form), true, form);
      if (status) status.textContent = '正在保存本机版本…';
    }
  });
  for (const type of ['input', 'change'])
    document.addEventListener(type, (event) => saveDraft(event.target.closest?.('form')));
  document.querySelector('#dialog')?.addEventListener?.('cancel', (event) => {
    event.preventDefault();
    closeDialog();
  });
  window.addEventListener('beforeunload', (event) => {
    const form = document.querySelector('#dialog')?.querySelector?.('form');
    saveDraft(form, true);
    if (form?._dirty || form?._controller) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}
