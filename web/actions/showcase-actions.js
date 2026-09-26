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
  if (S.showcaseCategory) params.set('category', S.showcaseCategory);
  if (S.showcaseActivity) params.set('activity', S.showcaseActivity);
  if (S.showcaseTag) params.set('tag', S.showcaseTag);
  if (S.showcaseFavorites) params.set('favorites', '1');
  if (cursor) params.set('cursor', cursor);
  return '/api/showcase?' + params;
}

export async function handleShowcaseAction(action, button) {
  if (action === 'showcase-preview') {
    const card = button.closest('.showcase-card');
    card.querySelector('.showcase-preview')?.remove();
    card
      .querySelector('h2')
      ?.insertAdjacentHTML(
        'afterend',
        `<div class="showcase-preview"><img src="/api/attachments/${encodeURIComponent(button.dataset.id)}?preview=1" alt="成果图片预览"></div>`,
      );
    return true;
  }
  if (action === 'showcase-favorite') {
    const item = S.showcaseItems.find((entry) => entry.submissionId === button.dataset.id);
    if (!item) throw Error('成果已变化，请刷新');
    const result = await api(
      `/api/showcase/${encodeURIComponent(item.submissionId)}/favorite`,
      'PUT',
      { favorite: !item.favorite },
    );
    item.favorite = result.favorite;
    renderShowcase();
    return true;
  }
  if (action === 'showcase-new-task') {
    const item = S.showcaseItems.find((entry) => entry.submissionId === button.dataset.id);
    if (!item?.featured) throw Error('请先选择优秀示例');
    const { draftTaskFromShowcase } = await import('./task-actions.js');
    await draftTaskFromShowcase(item);
    return true;
  }
  if (action === 'showcase-more') {
    if (!S.showcaseCursor) return true;
    const page = await api(showcasePath(S.showcaseCursor));
    S.showcaseItems.push(...page.items);
    S.showcaseCursor = page.nextCursor;
    renderShowcase();
    return true;
  }
  if (action === 'showcase-promote') {
    const item = S.showcaseItems.find((entry) => entry.submissionId === button.dataset.id);
    if (!item?.featured || item.promotedMaterialId) throw Error('成果状态已变化，请刷新');
    modal(
      '整理为部门示例',
      `<form data-form="showcase-promote" data-id="${esc(item.submissionId)}"><p class="small">保留原作者、任务与验收版本；原附件会复用。请补充可供新成员学习的说明。</p><label>示例标题<input name="title" maxlength="80" required value="${esc(item.taskTitle + ' · ' + item.slotName)}"></label><label>优秀之处与使用说明<textarea name="description" maxlength="4000" required placeholder="说明值得借鉴的做法、适用场景和注意事项"></textarea></label><label>适用岗位<input name="audience" maxlength="100" value="${esc(item.slotName)}"></label>${formEnd('加入工作资料')}</form>`,
    );
    return true;
  }
  if (action !== 'showcase-edit') return false;
  const item = S.showcaseItems.find((entry) => entry.submissionId === button.dataset.id);
  if (!item || !item.canManage) throw Error('成果已更新，请刷新页面');
  modal(
    '成果发布记录',
    `<form data-form="showcase-save" data-id="${esc(item.submissionId)}"><p class="small">${esc(item.taskTitle)} · ${esc(item.slotName)} · 第 ${item.version} 版</p><label>发布渠道<input name="channel" maxlength="80" placeholder="如学院公众号" value="${esc(item.channel || '')}"></label><label>发布链接<input name="url" type="url" maxlength="2000" placeholder="https://…" value="${esc(item.publishedUrl || '')}"></label><label>发布时间<input name="publishedAt" type="date" value="${esc(item.publishedAt?.slice(0, 10) || '')}"></label><label>备注<textarea name="note" maxlength="500" placeholder="如原文件位置、授权说明…">${esc(item.publicationNote || '')}</textarea></label><label class="check"><input type="checkbox" name="featured" value="1" ${item.featured ? 'checked' : ''}>设为优秀示例</label>${formEnd('保存发布记录')}</form>`,
  );
  document
    .querySelector('#dialog form[data-form="showcase-save"] label.check')
    ?.insertAdjacentHTML(
      'beforebegin',
      `<label>作品类型<select name="category">${['', '推文', '海报', '摄影', '视频', '其他'].map((value) => `<option value="${value}" ${item.category === value ? 'selected' : ''}>${value || '未分类'}</option>`).join('')}</select></label><label>活动类型<select name="activityType">${['', '迎新', '科普', '节庆', '日常', '其他'].map((value) => `<option value="${value}" ${item.activityType === value ? 'selected' : ''}>${value || '未分类'}</option>`).join('')}</select></label><label>主题标签（逗号分隔，最多 5 个）<input name="tags" maxlength="120" value="${esc((item.tags || []).join('，'))}" placeholder="如迎新，科普"></label><label>素材来源与署名<input name="sourceCredit" maxlength="200" value="${esc(item.sourceCredit || '')}"></label><label>使用范围<input name="useScope" maxlength="200" value="${esc(item.useScope || '')}" placeholder="如部门内部复用，公开发布须再次确认"></label>`,
    );
  return true;
}

export async function submitShowcaseForm(type, form, data) {
  if (type === 'showcase-promote') {
    const result = await api(
      '/api/showcase/' + encodeURIComponent(form.dataset.id) + '/promote',
      'POST',
      data,
    );
    return { result, message: result.existing ? '这份成果已在工作资料中' : '已加入工作资料' };
  }
  if (type !== 'showcase-save') return null;
  await api('/api/showcase/' + encodeURIComponent(form.dataset.id), 'PUT', {
    channel: data.channel,
    url: data.url,
    publishedAt: data.publishedAt || null,
    note: data.note,
    featured: data.featured === '1',
    category: data.category,
    activityType: data.activityType,
    tags: (data.tags || '')
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter(Boolean),
    sourceCredit: data.sourceCredit,
    useScope: data.useScope,
  });
  return { message: '发布记录已保存' };
}
