import { S } from '../state.js';
import { $, attachmentList, esc, fmt, isMinister } from '../ui.js';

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
    `<div class="page-heading"><h1>成果库</h1><p class="muted">查找已验收作品、可编辑源文件和正式发布记录。</p></div><form data-form="showcase-search" class="toolbar showcase-toolbar"><label>搜索任务、岗位或作者<input name="query" maxlength="100" value="${esc(S.showcaseQuery || '')}" placeholder="输入关键词"></label><label>学期<select name="semester">${semesterOptions()}</select></label><label class="check"><input type="checkbox" name="featured" value="1" ${S.showcaseFeatured ? 'checked' : ''}>只看优秀示例</label><div class="form-error" role="alert"></div><button type="submit">筛选</button></form><div class="showcase-grid">${S.showcaseItems.map(card).join('') || '<div class="empty">当前条件下还没有已验收成果。</div>'}</div>${S.showcaseCursor ? '<div class="actions"><button data-action="showcase-more">加载更多成果</button></div>' : ''}`;
}
