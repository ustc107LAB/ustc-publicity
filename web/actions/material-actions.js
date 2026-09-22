import { S } from '../state.js';
import { esc } from '../ui.js';
import { api } from '../api.js';
import { formDataWithFiles, formEnd, modal, uploadOptions } from './shared.js';

function materialForm(material = {}) {
  const attachments = material.attachments || [];
  return `<form data-form="material"${material.id ? ` data-id="${esc(material.id)}"` : ''}><label>资料类型<select name="category"><option value="requirement" ${material.category === 'requirement' ? 'selected' : ''}>工作要求</option><option value="example" ${material.category === 'example' ? 'selected' : ''}>示例资料</option></select></label><label>适用岗位（可选，逗号分隔）<input name="audience" maxlength="100" placeholder="如文案、摄影、设计" value="${esc(material.audience || '')}"></label><label class="check"><input type="checkbox" name="pinned" value="1" ${material.pinned ? 'checked' : ''}>置顶这条资料</label><label>资料标题<input name="title" maxlength="80" required placeholder="例如：推送排版规范" value="${esc(material.title || '')}"></label><label>资料说明／供小宣参考的文字（可选）<textarea name="description" maxlength="4000" placeholder="填写适用场景、交付标准、正文要点或阅读提示…">${esc(material.description || '')}</textarea></label><p class="muted">小宣会检索资料说明，并自动学习 PDF、Word、PowerPoint 和 Excel 附件中的文字。</p><label>资料链接（可选）<input type="url" name="link" maxlength="2000" placeholder="https://…" value="${esc(material.link || '')}"></label>${attachments.length ? `<section class="form-section"><h3>现有附件</h3><p class="muted">勾选后会在保存时移除；至少保留一个链接或附件。</p>${attachments.map((attachment) => `<label class="check"><input type="checkbox" name="removeAttachments" value="${attachment.id}"> 移除：${esc(attachment.original_name)}</label>`).join('')}</section>` : ''}<label>上传附件（可选，最多 5 个）<input type="file" name="attachments" accept=".pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.gif,.webp" multiple></label><p class="muted">支持 PDF、DOCX、PPTX、XLSX 和常见图片；单个不超过 10 MB。文字型文档会自动进入小宣知识库，扫描件和图片暂不进行 OCR。</p>${formEnd(material.id ? '保存资料' : '发布资料')}</form>`;
}

function materialById(id) {
  const material = S.materials.find((item) => item.id === id);
  if (!material) throw Error('资料信息已过期，请刷新后重试');
  return material;
}

export function handleMaterialAction(action, button) {
  if (action === 'create-material') {
    modal('新增工作资料', materialForm(), true);
    return true;
  }
  if (action === 'edit-material') {
    modal('编辑工作资料', materialForm(materialById(button.dataset.id)), true);
    return true;
  }
  if (action === 'delete-material') {
    const material = materialById(button.dataset.id);
    modal(
      '删除工作资料',
      `<form data-form="material-delete" data-id="${esc(material.id)}"><div class="notice">删除后，资料链接和附件将不再对成员提供；该操作不可撤销。</div><p><strong>${esc(material.title)}</strong></p>${formEnd('确认删除')}</form>`,
    );
    return true;
  }
  return false;
}

export async function submitMaterialForm(type, form, data) {
  if (type === 'material') {
    const fileInput = form.querySelector('input[type="file"]');
    delete data.attachments;
    delete data.removeAttachments;
    const removed = [...form.querySelectorAll('[name="removeAttachments"]:checked')].map(
      (input) => input.value,
    );
    if (removed.length) data.removeAttachments = removed;
    if (fileInput?.files?.length) data = formDataWithFiles(data, [...fileInput.files]);
    const result = form.dataset.id
      ? await api(
          '/api/materials/' + encodeURIComponent(form.dataset.id),
          'PUT',
          data,
          uploadOptions(form),
        )
      : await api('/api/materials', 'POST', data, uploadOptions(form));
    return { result, message: '工作资料已保存' };
  }
  if (type === 'material-delete') {
    const result = await api('/api/materials/' + encodeURIComponent(form.dataset.id), 'DELETE', {});
    return { result, message: '工作资料已删除' };
  }
  return null;
}
