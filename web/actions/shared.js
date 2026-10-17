import { attachDraft, saveDraft } from '../drafts.js';
import { $, esc } from '../ui.js';

export function modal(title, content, wide = false, className = '') {
  const dialog = $('#dialog');
  dialog.className = [wide ? 'dialog-wide' : '', className].filter(Boolean).join(' ');
  dialog.innerHTML = `<header class="row"><h2 id="dialog-title">${title}</h2><button class="ghost" data-action="close" aria-label="关闭对话框">✕</button></header>${content}`;
  if (!dialog.open) dialog.showModal();
  const form = dialog.querySelector?.('form');
  attachDraft(form);
  if (form) renderSelectedFiles(form);
}

export const formEnd = (text = '保存') =>
  `<div class="upload-progress" hidden><progress max="100" value="0"></progress><span>正在上传 0%</span><button type="button" data-action="cancel-upload">取消上传</button></div><div class="form-error" role="alert"></div><div class="actions"><button class="primary" type="submit">${text}</button><button type="button" class="ghost" data-action="close">取消</button></div>`;

export function uploadOptions(form) {
  return {
    signal: form._controller?.signal,
    onUploadProgress(loaded, total) {
      const container = form.querySelector('.upload-progress');
      const progress = container?.querySelector('progress');
      const label = container?.querySelector('span');
      if (!container || !progress || !label || !total) return;
      const percent = Math.min(100, Math.round((loaded / total) * 100));
      container.hidden = false;
      const cancel = container.querySelector('[data-action="cancel-upload"]');
      if (cancel) cancel.hidden = percent >= 100;
      progress.value = percent;
      label.textContent = percent >= 100 ? '上传完成，正在保存…' : `正在上传 ${percent}%`;
    },
  };
}

export function formDataWithFiles(data, files) {
  if (files.length > 5) throw Error('一次最多上传 5 个附件');
  const result = new FormData();
  for (const [key, value] of Object.entries(data)) {
    // Empty strings can explicitly clear a field. Only absent values are omitted.
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) result.append(key, String(item));
  }
  for (const file of files) {
    if (file.size > 10 * 1024 * 1024) throw Error(`附件 ${file.name} 超过 10 MB`);
    result.append('attachments', file, file.name);
  }
  return result;
}

const pastedImageTypes = {
  'image/png': { extension: 'png', pattern: /\.png$/i },
  'image/jpeg': { extension: 'jpg', pattern: /\.jpe?g$/i },
  'image/gif': { extension: 'gif', pattern: /\.gif$/i },
  'image/webp': { extension: 'webp', pattern: /\.webp$/i },
};

// Merges pasted clipboard images into the form's file input; returns false when nothing was pasted.
export function attachPastedImages(form, clipboard) {
  const input = form.querySelector('input[type="file"]'),
    items = [...(clipboard?.items || [])].filter(
      (item) => item.kind === 'file' && pastedImageTypes[item.type],
    );
  if (!input || !items.length) return false;
  const hint = form.querySelector('.attach-hint');
  let skipped = 0;
  try {
    const transfer = new DataTransfer();
    for (const file of input.files) transfer.items.add(file);
    items.forEach((item, index) => {
      const file = item.getAsFile(),
        rule = pastedImageTypes[item.type];
      if (transfer.files.length >= 5 || !file || file.size > 10 * 1024 * 1024) {
        skipped += 1;
        return;
      }
      const name = rule.pattern.test(file.name || '')
        ? file.name
        : `粘贴图片-${index + 1}.${rule.extension}`;
      transfer.items.add(new File([file], name, { type: item.type }));
    });
    input.files = transfer.files;
  } catch {
    if (hint) hint.textContent = '当前浏览器不支持粘贴上传，请改用文件选择。';
    return false;
  }
  if (hint)
    hint.textContent =
      `已选择 ${input.files.length} 个附件` +
      (skipped ? `，${skipped} 个图片未加入（超过 5 个或大于 10 MB）` : '') +
      '，提交时会一并上传。';
  return true;
}

export function renderSelectedFiles(form) {
  const input = form.querySelector('input[type="file"]');
  if (!input || typeof document.createElement !== 'function') return;
  let list = form.querySelector('.selected-files');
  if (!list) {
    list = document.createElement('div');
    list.className = 'selected-files';
    input.closest('label').after(list);
  }
  const files = [...input.files];
  const max = input.name === 'avatar' ? 2 : 10;
  const allowed = (input.accept || '').split(',').map((value) => value.trim().toLowerCase());
  const error =
    files.length > 5
      ? '一次最多选择 5 个附件'
      : files
          .map((file) =>
            file.size > max * 1024 * 1024
              ? `${file.name} 超过 ${max} MB`
              : allowed.length &&
                  allowed[0] &&
                  !allowed.some((ext) =>
                    ext.startsWith('.') ? file.name.toLowerCase().endsWith(ext) : file.type === ext,
                  )
                ? `${file.name} 的文件类型不支持`
                : '',
          )
          .filter(Boolean)
          .join('；');
  input.setCustomValidity?.(error);
  list.innerHTML =
    files
      .map(
        (file, index) =>
          `<div class="selected-file"><span>${esc(file.name)} <small>${(file.size / 1024 / 1024).toFixed(2)} MB · 待上传</small></span><button type="button" class="ghost" data-action="remove-file" data-index="${index}" aria-label="移除 ${esc(file.name)}">移除</button></div>`,
      )
      .join('') + (error ? `<p role="alert" class="form-error">${esc(error)}</p>` : '');
}
export function removeSelectedFile(button) {
  const form = button.closest('form'),
    input = form.querySelector('input[type="file"]');
  const transfer = new DataTransfer();
  [...input.files].forEach((file, index) => {
    if (index !== Number(button.dataset.index)) transfer.items.add(file);
  });
  input.files = transfer.files;
  renderSelectedFiles(form);
  saveDraft(form);
}
