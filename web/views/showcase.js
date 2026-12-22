import { S } from '../state.js';
import { apiUrl } from '../api-url.js';
import { $, attachmentList, esc, fmt, isMinister } from '../ui.js';
import { materialsTabs } from './materials.js';

function semesterOptions() {
  const year = new Date().getFullYear();
  const options = ['<option value="">全部学期</option>'];
  for (let y = year; y >= year - 4; y--)
    for (const [value, name] of [
      ['autumn', '秋'],
      ['spring', '春'],
    ]) {
      const key = `${y}-${value}`;
      options.push(
        `<option value="${key}" ${S.showcaseSemester === key ? 'selected' : ''}>${y} ${name}</option>`,
      );
    }
  return options.join('');
}

function card(item) {
  const publication =
    item.channel || item.publishedUrl || item.publishedAt
      ? `<p class="showcase-publication">${esc(item.channel || '发布记录')}${item.publishedAt ? ` · ${fmt(item.publishedAt)} 发布` : ' · 待填写发布时间'}${item.publishedUrl ? ` · <a href="${esc(item.publishedUrl)}" target="_blank" rel="noopener noreferrer">查看发布内容 ↗</a>` : ''}</p>`
      : '';
  return `<article class="card showcase-card"><div class="row wrap"><span class="badge">${esc(item.slotName)}</span>${item.featured ? '<span class="badge showcase-featured">优秀示例</span>' : ''}</div><h2>${esc(item.taskTitle)}</h2><p class="small">${esc(item.nickname || item.name)} · 第 ${item.version} 版 · ${fmt(item.approvedAt)} 验收</p>${item.submissionNote ? `<p class="text">${esc(item.submissionNote)}</p>` : ''}${item.link ? `<p><a href="${esc(item.link)}" target="_blank" rel="noopener noreferrer">打开成果链接 ↗</a></p>` : ''}${attachmentList(item.attachments)}${publication}${item.publicationNote ? `<p class="small">${esc(item.publicationNote)}</p>` : ''}<div class="actions"><a href="#task/${encodeURIComponent(item.taskId)}">查看任务</a>${item.promotedMaterialId ? `<a href="#materials/${encodeURIComponent(item.promotedMaterialId)}">查看部门示例</a>` : isMinister(S.me) && item.featured && (item.link || item.attachments.length) ? `<button data-action="showcase-promote" data-id="${esc(item.submissionId)}">整理为部门示例</button>` : ''}${item.canManage ? `<button data-action="showcase-edit" data-id="${esc(item.submissionId)}">${item.channel || item.publishedUrl || item.publishedAt || item.publicationNote ? '修改发布记录' : '记录发布信息'}</button>` : ''}</div></article>`;
}

export function renderShowcase() {
  $('#main').innerHTML =
    `<div class="page-heading"><h1>工作资料</h1><p class="muted">查找已验收作品、可编辑源文件和正式发布记录。</p></div>${materialsTabs('showcase')}<form data-form="showcase-search" class="toolbar showcase-toolbar"><label>搜索任务、岗位或作者<input name="query" maxlength="100" value="${esc(S.showcaseQuery || '')}" placeholder="输入关键词"></label><label>学期<select name="semester">${semesterOptions()}</select></label><label class="check"><input type="checkbox" name="featured" value="1" ${S.showcaseFeatured ? 'checked' : ''}>只看优秀示例</label><span class="small showcase-filter-status" role="status" aria-live="polite"></span></form><div class="showcase-grid"></div><div class="showcase-more"></div>`;
  const main = $('#main');
  main
    .querySelector?.('.showcase-toolbar')
    ?.insertAdjacentHTML(
      'afterbegin',
      `<label>作品类型<select name="category">${['', '推文', '新闻稿', '海报', '摄影', '其他'].map((value) => `<option value="${value}" ${S.showcaseCategory === value ? 'selected' : ''}>${value || '全部类型'}</option>`).join('')}</select></label><label>活动类型<select name="activity">${['', '德', '智', '体', '美', '劳', '其他'].map((value) => `<option value="${value}" ${S.showcaseActivity === value ? 'selected' : ''}>${value || '全部活动'}</option>`).join('')}</select></label><label>主题标签<input name="tag" maxlength="20" value="${esc(S.showcaseTag)}" placeholder="输入完整标签"></label><label class="check"><input type="checkbox" name="favorites" value="1" ${S.showcaseFavorites ? 'checked' : ''}>只看我的收藏</label>`,
    );
  renderShowcaseResults();
}

export function renderShowcaseResults() {
  const main = $('#main');
  const grid = main.querySelector?.('.showcase-grid');
  if (!grid) return;
  grid.innerHTML =
    S.showcaseItems.map(card).join('') || '<div class="empty">当前条件下还没有已验收成果。</div>';
  const more = main.querySelector?.('.showcase-more');
  if (more)
    more.innerHTML = S.showcaseCursor
      ? '<div class="actions"><button data-action="showcase-more">加载更多成果</button></div>'
      : '';
  [...grid.querySelectorAll('.showcase-card')].forEach((element, index) => {
    const item = S.showcaseItems[index];
    if (!item) return;
    const sourceFiles = item.attachments.filter((file) =>
      /\.(docx|pptx|xlsx)$/i.test(file.original_name),
    );
    const finalFiles = item.attachments.length - sourceFiles.length;
    const image = item.attachments.find((file) => file.mime.startsWith('image/'));
    const thumbnail = item.attachments.find((file) =>
      ['image/png', 'image/jpeg', 'image/webp'].includes(file.mime),
    );
    if (thumbnail)
      element
        .querySelector('h2')
        ?.insertAdjacentHTML(
          'beforebegin',
          `<img class="showcase-thumb" loading="lazy" decoding="async" src="${apiUrl('/api/attachments/' + encodeURIComponent(thumbnail.id) + '?thumbnail=1')}" alt="${esc(item.taskTitle)}的缩略图">`,
        );
    element
      .querySelector('h2')
      ?.insertAdjacentHTML(
        'beforebegin',
        `<p class="small">${esc(item.activityType || '活动未分类')} · ${esc(item.category || '作品未分类')}${item.tags?.length ? ` · ${item.tags.map(esc).join(' · ')}` : ''}</p>`,
      );
    element
      .querySelector('.actions')
      ?.insertAdjacentHTML(
        'beforebegin',
        `<p class="small">附件：可编辑源文件 ${sourceFiles.length} 份，成品 ${finalFiles} 份</p>${item.sourceCredit ? `<p class="small">来源与署名：${esc(item.sourceCredit)}</p>` : ''}${item.useScope ? `<p class="small">使用范围：${esc(item.useScope)}</p>` : ''}`,
      );
    element
      .querySelector('.actions')
      ?.insertAdjacentHTML(
        'beforeend',
        `${image ? `<button data-action="showcase-preview" data-id="${esc(image.id)}">查看原图</button>` : ''}<button data-action="showcase-favorite" data-id="${esc(item.submissionId)}">${item.favorite ? '取消收藏' : '收藏'}</button>${item.featured && ['minister', 'vice_minister'].includes(S.me?.accessRole) ? `<button data-action="showcase-new-task" data-id="${esc(item.submissionId)}">参考此例创建任务</button>` : ''}`,
      );
  });
}
