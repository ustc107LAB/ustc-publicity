import { S } from '../state.js';
import { $, esc, fmt, isMinister, attachmentList } from '../ui.js';

const categories = {
  requirement: '工作要求',
  example: '示例资料',
};

export function materialsTabs(active) {
  return `<nav class="view-tabs" aria-label="工作资料分类"><a href="#materials" ${active === 'materials' ? 'aria-current="page"' : ''}>工作要求与示例</a><a href="#materials/showcase" ${active === 'showcase' ? 'aria-current="page"' : ''}>成果库</a></nav>`;
}

function materialCard(material) {
  const attachments = material.attachments || [];
  const indexed = attachments.filter((attachment) => attachment.index_status === 'ready').length;
  const failed = attachments.filter((attachment) => attachment.index_status === 'failed').length;
  const indexNote = attachments.length
    ? `<p class="small">小宣知识库：${indexed} 个附件可检索${failed ? `，${failed} 个解析失败` : ''}</p>`
    : '';
  return `<article class="card material-card" id="material-${material.id}" tabindex="-1"><div class="row wrap"><span class="tag">${categories[material.category] || '工作资料'}</span>${material.pinned ? '<span class="badge">置顶</span>' : ''}${material.audience ? `<span class="small">适用：${esc(material.audience)}</span>` : ''}<span class="small">更新于 ${fmt(material.updated_at)}</span></div><h2>${esc(material.title)}</h2>${material.description ? `<p class="text">${esc(material.description)}</p>` : ''}<div class="material-resources">${material.link ? `<a href="${esc(material.link)}" target="_blank" rel="noopener noreferrer">打开资料链接 ↗</a>` : ''}${attachments.length ? attachmentList(attachments) : ''}</div>${indexNote}<p class="small">由 ${esc(material.creator_nickname || material.creator_name)} · ${esc(material.creator_position || '部长')} 发布</p>${isMinister(S.me) ? `<div class="actions"><button data-action="edit-material" data-id="${material.id}">编辑资料</button><button class="danger" data-action="delete-material" data-id="${material.id}">删除资料</button></div>` : ''}</article>`;
}

function section(category) {
  const materials = S.materials
    .filter(
      (material) =>
        material.category === category &&
        (!S.materialQuery ||
          [
            material.title,
            material.description,
            material.audience,
            ...material.attachments.map((a) => a.original_name),
          ]
            .join(' ')
            .toLowerCase()
            .includes(S.materialQuery.trim().toLowerCase())) &&
        (!S.materialAudience ||
          material.audience
            .split(/[,，、]/)
            .map((s) => s.trim())
            .includes(S.materialAudience)),
    )
    .sort((a, b) => (b.pinned || 0) - (a.pinned || 0));
  return `<section><div class="row section-title"><h2>${categories[category]}</h2><span class="small">${materials.length} 条</span></div>${materials.length ? `<div class="stack">${materials.map(materialCard).join('')}</div>` : '<div class="empty">暂无资料</div>'}</section>`;
}

export function renderMaterialResults() {
  document.querySelector('.material-sections').innerHTML =
    section('requirement') + section('example');
}
function renderMaterials() {
  const audiences = [
    ...new Set(
      S.materials.flatMap((item) =>
        (item.audience || '')
          .split(/[,，、]/)
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ),
  ];
  $('#main').innerHTML =
    `<div class="page-heading row wrap"><div><h1>工作资料</h1><p class="muted">集中查看工作要求、格式规范和优秀示例。资料链接与附件仅供已审核成员使用。</p></div>${isMinister(S.me) ? '<button class="primary" data-action="create-material">＋ 新增资料</button>' : ''}</div>${materialsTabs('materials')}<div class="notice">部长可以新增、编辑或删除资料；副部长和干事可查看、打开链接及下载附件。</div><div class="toolbar"><input id="material-search" type="search" placeholder="搜索资料、说明或文件名…" aria-label="搜索资料" value="${esc(S.materialQuery)}"><label>适用岗位<select id="material-audience"><option value="">全部岗位</option>${audiences.map((value) => `<option ${value === S.materialAudience ? 'selected' : ''}>${esc(value)}</option>`).join('')}</select></label></div><div class="stack material-sections">${section('requirement')}${section('example')}</div>`;
}

export { renderMaterials };
