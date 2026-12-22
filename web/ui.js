import { apiUrl, resourceUrl } from './api-url.js';

export const $ = (s) => document.querySelector(s);
export const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const labels = {
  active: '进行中',
  submitted: '待审核',
  revision: '需修改',
  approved: '已完成',
  withdrawn: '已退出',
};
export const roleLabels = { minister: '部长', vice_minister: '副部长', staff: '干事' };
export const roleLabel = (user) =>
  user?.position === '离任部长'
    ? '离任部长'
    : roleLabels[user?.accessRole || user?.access_role] || user?.position || '干事';
export const isMinister = (user) => (user?.accessRole || user?.access_role) === 'minister';
export const isTaskManager = (user) =>
  ['minister', 'vice_minister'].includes(user?.accessRole || user?.access_role);
export function avatar(user, className = 'avatar') {
  const name = String(user?.nickname || user?.name || '成员');
  return user?.avatarUrl
    ? `<span class="${className} has-image"><img src="${esc(resourceUrl(user.avatarUrl))}" alt="${esc(name)}的头像"></span>`
    : `<span class="${className}" aria-label="${esc(name)}的默认头像">${esc(name.slice(0, 1))}</span>`;
}
// Keep in sync with previewableMimes in server/routes/downloads.mjs.
const canPreview = (mime) =>
  ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'].includes(mime);
export function attachmentList(attachments = []) {
  return `<div class="attachments">${attachments
    .map((attachment) => {
      const file = apiUrl(`/api/attachments/${attachment.id}`),
        name = esc(attachment.original_name),
        preview = canPreview(attachment.mime),
        type =
          attachment.mime === 'application/pdf'
            ? 'PDF'
            : attachment.mime?.startsWith('image/')
              ? '图片'
              : '文档';
      // Keep previews opt-in: these links do not request the original attachment
      // until the member clicks them, which avoids loading multi-megabyte images
      // while rendering a task or material list.
      return `<div class="attachment"><div class="attachment-meta"><span class="attachment-name"><span class="file-type">${type}</span>${name}</span><span class="attachment-actions">${preview ? `<a href="${file}?preview=1" target="_blank" rel="noopener noreferrer">预览</a>` : ''}<a href="${file}">下载</a></span></div></div>`;
    })
    .join('')}</div>`;
}
export const fmt = (s) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(s));
export function notify(text) {
  const toast = $('#toast');
  if (!toast) return;

  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => toast.classList.remove('show'), 3500);
  notify.timer?.unref?.();
}
export function badge(status, late = false) {
  const tone = late
    ? 'late'
    : ['已完成', '已验收'].includes(status)
      ? 'done'
      : status === '待审核' || status === '需修改'
        ? 'review'
        : status === '已撤回' || status === '任务撤回' || status === '部长取消'
          ? 'cancelled'
          : status === '待认领'
            ? 'available'
            : 'active';
  return `<span class="badge ${tone}">${esc(late ? '已逾期' : status)}</span>`;
}
