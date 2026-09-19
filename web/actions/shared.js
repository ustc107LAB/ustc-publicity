import { $ } from '../ui.js';

export function modal(title, content, wide = false) {
  const dialog = $('#dialog');
  dialog.className = wide ? 'dialog-wide' : '';
  dialog.innerHTML = `<header class="row"><h2 id="dialog-title">${title}</h2><button class="ghost" data-action="close" aria-label="关闭对话框">✕</button></header>${content}`;
  if (!dialog.open) dialog.showModal();
}

export const formEnd = (text = '保存') =>
  `<div class="upload-progress" hidden><progress max="100" value="0"></progress><span>正在上传 0%</span></div><div class="form-error" role="alert"></div><div class="actions"><button class="primary" type="submit">${text}</button><button type="button" class="ghost" data-action="close">取消</button></div>`;

export function uploadOptions(form) {
  return {
    onUploadProgress(loaded, total) {
      const container = form.querySelector('.upload-progress');
      const progress = container?.querySelector('progress');
      const label = container?.querySelector('span');
      if (!container || !progress || !label || !total) return;
      const percent = Math.min(100, Math.round((loaded / total) * 100));
      container.hidden = false;
      progress.value = percent;
      label.textContent = percent >= 100 ? '上传完成，正在保存…' : `正在上传 ${percent}%`;
    },
  };
}

export function formDataWithFiles(data, files) {
  if (files.length > 5) throw Error('一次最多上传 5 个附件');
  const result = new FormData();
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null || value === '') continue;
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
