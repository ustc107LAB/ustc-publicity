import { S } from '../state.js';
import { api } from '../api.js';
import { esc } from '../ui.js';
import { renderShowcaseResults } from '../views/showcase.js';
import { formEnd, modal } from './shared.js';

let filterController = null;
let moreRequest = null;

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

export async function refreshShowcaseFilters(form) {
  if (!form.isConnected || S.currentHash !== '#materials/showcase') return;
  const data = Object.fromEntries(new FormData(form));
  S.showcaseQuery = data.query?.trim() || '';
  S.showcaseSemester = data.semester || '';
  S.showcaseFeatured = data.featured === '1';
  S.showcaseCategory = data.category || '';
  S.showcaseActivity = data.activity || '';
  S.showcaseTag = data.tag?.trim() || '';
  S.showcaseFavorites = data.favorites === '1';
  filterController?.abort();
  moreRequest?.controller.abort();
  const controller = new AbortController();
  filterController = controller;
  const status = form.querySelector('.showcase-filter-status');
  const results = form.parentElement.querySelector('.showcase-grid');
  const more = form.parentElement.querySelector('.showcase-more button');
  status.textContent = '正在筛选…';
  results?.setAttribute('aria-busy', 'true');
  if (more) more.disabled = true;
  try {
    const page = await api(showcasePath(), 'GET', undefined, { signal: controller.signal });
    if (filterController !== controller || !form.isConnected) return;
    S.showcaseItems = page.items;
    S.showcaseCursor = page.nextCursor;
    renderShowcaseResults();
    status.textContent = `已显示 ${page.items.length} 项成果${page.nextCursor ? '，可加载更多' : ''}`;
  } catch (error) {
    if (error.name !== 'AbortError' && form.isConnected) status.textContent = error.message;
  } finally {
    if (filterController === controller) {
      filterController = null;
      results?.removeAttribute('aria-busy');
      const currentMore = form.parentElement?.querySelector('.showcase-more button');
      if (currentMore) currentMore.disabled = false;
    }
  }
}

export function formatPublishedDate(value) {
  const date = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? `${date.slice(0, 4)}年${date.slice(5, 7)}月${date.slice(8, 10)}日`
    : '';
}

export function parsePublishedDate(value) {
  if (!String(value || '').trim()) return null;
  const match = String(value)
    .trim()
    .match(/^(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*日?$/);
  if (!match) throw Error('发布时间请按“2026年09月27日”填写');
  const iso = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  const date = new Date(iso + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso)
    throw Error('发布时间不是有效日期');
  return iso;
}

export async function handleShowcaseAction(action, button) {
  if (action === 'showcase-pick-date') {
    const picker = button.closest('form')?.querySelector('.published-date-picker');
    if (picker?.showPicker) picker.showPicker();
    else picker?.focus();
    return true;
  }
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
    if (S.showcaseFavorites && !result.favorite)
      await refreshShowcaseFilters(document.querySelector('form[data-form="showcase-search"]'));
    else renderShowcaseResults();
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
    const path = showcasePath(S.showcaseCursor);
    if (moreRequest?.path === path) return true;
    moreRequest?.controller.abort();
    const request = { path, controller: new AbortController() };
    moreRequest = request;
    const items = S.showcaseItems,
      user = S.me,
      hash = S.currentHash;
    button.disabled = true;
    try {
      const page = await api(path, 'GET', undefined, { signal: request.controller.signal });
      if (
        moreRequest !== request ||
        request.controller.signal.aborted ||
        S.me !== user ||
        S.currentHash !== hash ||
        S.showcaseItems !== items ||
        showcasePath(S.showcaseCursor) !== path
      )
        return true;
      S.showcaseItems.push(...page.items);
      S.showcaseCursor = page.nextCursor;
      renderShowcaseResults();
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    } finally {
      if (moreRequest === request) moreRequest = null;
      if (button.isConnected) button.disabled = false;
    }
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
    `<form data-form="showcase-save" data-id="${esc(item.submissionId)}"><p class="small">${esc(item.taskTitle)} · ${esc(item.slotName)} · 第 ${item.version} 版</p><label>发布渠道<input name="channel" maxlength="80" placeholder="如学院公众号" value="${esc(item.channel || '')}"></label><label>发布链接<input name="url" type="url" maxlength="2000" placeholder="https://…" value="${esc(item.publishedUrl || '')}"></label><label>发布时间（年/月/日）<span class="published-date-control"><input name="publishedAt" type="text" maxlength="12" placeholder="年/月/日" value="${esc(formatPublishedDate(item.publishedAt))}" autocomplete="off"><button type="button" class="published-date-button" data-action="showcase-pick-date" aria-label="从日历选择发布时间">📅</button><input class="published-date-picker" type="date" value="${esc(item.publishedAt?.slice(0, 10) || '')}" tabindex="-1" aria-hidden="true"></span></label><label>备注<textarea name="note" maxlength="500" placeholder="如原文件位置、授权说明…">${esc(item.publicationNote || '')}</textarea></label><label class="check"><input type="checkbox" name="featured" value="1" ${item.featured ? 'checked' : ''}>设为优秀示例</label>${formEnd('保存发布记录')}</form>`,
  );
  document
    .querySelector('#dialog form[data-form="showcase-save"] label.check')
    ?.insertAdjacentHTML(
      'beforebegin',
      `<label>作品类型<select name="category">${['', '推文', '新闻稿', '海报', '摄影', '其他', ...(item.category === '视频' ? ['视频'] : [])].map((value) => `<option value="${value}" ${item.category === value ? 'selected' : ''}>${value || '未分类'}${value === '视频' ? '（旧记录）' : ''}</option>`).join('')}</select></label><label>活动类型<select name="activityType">${['', '德', '智', '体', '美', '劳', '其他', ...(['迎新', '科普', '节庆', '日常'].includes(item.activityType) ? [item.activityType] : [])].map((value) => `<option value="${value}" ${item.activityType === value ? 'selected' : ''}>${value || '未分类'}${['迎新', '科普', '节庆', '日常'].includes(value) ? '（旧记录）' : ''}</option>`).join('')}</select></label><label>主题标签（逗号分隔，最多 5 个）<input name="tags" maxlength="120" value="${esc((item.tags || []).join('，'))}" placeholder="如迎新，科普"></label><label>素材来源与署名<input name="sourceCredit" maxlength="200" value="${esc(item.sourceCredit || '')}"></label><label>使用范围<input name="useScope" maxlength="200" value="${esc(item.useScope || '')}" placeholder="如部门内部复用，公开发布须再次确认"></label>`,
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
    publishedAt: parsePublishedDate(data.publishedAt),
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
