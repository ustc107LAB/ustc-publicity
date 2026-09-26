import { S } from '../state.js';
import { api } from '../api.js';
import { esc } from '../ui.js';
import { renderShowcase } from '../views/showcase.js';
import { formEnd, modal } from './shared.js';

export function showcasePath(cursor = '') {
  const params = new URLSearchParams({ limit: '24' });
  if (S.showcaseQuery) params.set('q', S.showcaseQuery);
  if (S.showcaseSemester) params.set('semester', S.showcaseSemester);
  if (S.showcaseFeatured) params.set('featured', '1');
  if (cursor) params.set('cursor', cursor);
  return '/api/showcase?' + params;
}

export async function handleShowcaseAction(action, button) {
  if (action === 'showcase-more') {
    if (!S.showcaseCursor) return true;
    const page = await api(showcasePath(S.showcaseCursor));
    S.showcaseItems.push(...page.items);
    S.showcaseCursor = page.nextCursor;
    renderShowcase();
    return true;
  }
  if (action !== 'showcase-edit') return false;
  const item = S.showcaseItems.find((entry) => entry.submissionId === button.dataset.id);
  if (!item || !item.canManage) throw Error('成果已更新，请刷新页面');
  modal(
    '成果发布记录',
    `<form data-form="showcase-save" data-id="${esc(item.submissionId)}"><p class="small">${esc(item.taskTitle)} · ${esc(item.slotName)} · 第 ${item.version} 版</p><label>发布渠道<input name="channel" maxlength="80" placeholder="如学院公众号" value="${esc(item.channel || '')}"></label><label>发布链接<input name="url" type="url" maxlength="2000" placeholder="https://…" value="${esc(item.publishedUrl || '')}"></label><label>发布时间<input name="publishedAt" type="date" value="${esc(item.publishedAt?.slice(0, 10) || '')}"></label><label>备注<textarea name="note" maxlength="500" placeholder="如原文件位置、授权说明…">${esc(item.publicationNote || '')}</textarea></label><label class="check"><input type="checkbox" name="featured" value="1" ${item.featured ? 'checked' : ''}>设为优秀示例</label>${formEnd('保存发布记录')}</form>`,
  );
  return true;
}

export async function submitShowcaseForm(type, form, data) {
  if (type !== 'showcase-save') return null;
  await api('/api/showcase/' + encodeURIComponent(form.dataset.id), 'PUT', {
    channel: data.channel,
    url: data.url,
    publishedAt: data.publishedAt || null,
    note: data.note,
    featured: data.featured === '1',
  });
  return { message: '发布记录已保存' };
}
