import {
  MAX_ATTACHMENT_BYTES,
  MAX_JSON_UPLOAD_BYTES,
  MAX_MULTIPART_UPLOAD_BYTES,
  createAttachmentService,
} from '../attachments.mjs';
import { body, isMultipart, multipart } from '../http-body.mjs';
import { id, now, record, transaction } from '../store.mjs';
import { fail, link, str } from '../validation.mjs';
import { requireMinister } from '../permissions.mjs';
import { materialIndexStatus } from '../assistant-material-index.mjs';

const materialId = /^[a-f0-9-]{36}$/;

export function createWorkMaterialRoutes({ db, get, all, run, uploadDir, materialIndexJobs }) {
  const attachmentService = createAttachmentService({ run, uploadDir });
  const attachmentRowsFor = (id) =>
    all(
      `SELECT a.*,f.status AS index_status,f.error AS index_error,f.indexed_at
       FROM work_material_attachments wma JOIN attachments a ON a.id=wma.attachment_id
       LEFT JOIN assistant_material_files f ON f.attachment_id=a.id
       WHERE wma.work_material_id=? ORDER BY wma.position`,
      id,
    );
  const attachmentsFor = (id) =>
    attachmentRowsFor(id).map(
      ({ id, original_name, mime, size, index_status, index_error, indexed_at }) => ({
        id,
        original_name,
        mime,
        size,
        index_status: index_status || 'pending',
        index_error: index_error || '',
        indexed_at: indexed_at || null,
      }),
    );
  const materialExists = (id) => {
    const material = get('SELECT * FROM work_materials WHERE id=?', id);
    if (!material) fail(404, '工作资料不存在');
    return material;
  };
  const attachmentValues = (value) => {
    if (value === undefined || value === null || value === '') return [];
    const values = Array.isArray(value) ? value : [value];
    if (values.length > 5) fail(400, '一次最多上传 5 个附件');
    return values;
  };
  const removeAttachmentIds = (value) => {
    if (value === undefined || value === null || value === '') return [];
    // multipart 只勾选一个附件时字段是字符串而非数组。
    const list = Array.isArray(value) ? value : [value];
    if (list.some((item) => typeof item !== 'string' || !materialId.test(item)))
      fail(400, '待移除附件格式不正确');
    if (new Set(list).size !== list.length) fail(400, '待移除附件不能重复');
    return list;
  };
  const materialInput = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '资料格式不正确');
    const category = value.category;
    if (!['requirement', 'example'].includes(category))
      fail(400, '资料类型只能是工作要求或示例资料');
    return {
      category,
      pinned: value.pinned === true || value.pinned === '1' || value.pinned === 'on' ? 1 : 0,
      audience: str(value.audience, '适用岗位', 100, true),
      title: str(value.title, '资料标题', 80),
      description: str(value.description, '资料说明', 4000, true),
      link: link(value.link),
      attachments: attachmentValues(value.attachments),
      removeAttachments: removeAttachmentIds(value.removeAttachments),
    };
  };
  const linkAttachments = (material, attachments, start = 0) => {
    attachments.forEach((attachment, index) => {
      run(
        'INSERT INTO work_material_attachments VALUES (?,?,?)',
        material.id,
        attachment.id,
        start + index,
      );
    });
  };
  const materialList = () => {
    const attachments = all(
      `SELECT wma.work_material_id,a.*,f.status AS index_status,f.error AS index_error,f.indexed_at
       FROM work_material_attachments wma JOIN attachments a ON a.id=wma.attachment_id
       LEFT JOIN assistant_material_files f ON f.attachment_id=a.id
       ORDER BY wma.work_material_id,wma.position`,
    );
    const byMaterial = new Map();
    for (const attachment of attachments) {
      const values = byMaterial.get(attachment.work_material_id) || [];
      values.push({
        id: attachment.id,
        original_name: attachment.original_name,
        mime: attachment.mime,
        size: attachment.size,
        index_status: attachment.index_status || 'pending',
        index_error: attachment.index_error || '',
        indexed_at: attachment.indexed_at || null,
      });
      byMaterial.set(attachment.work_material_id, values);
    }
    return all(
      `SELECT m.*,u.name AS creator_name,u.nickname AS creator_nickname,u.position AS creator_position FROM work_materials m JOIN users u ON u.id=m.created_by ORDER BY m.pinned DESC,CASE m.category WHEN 'requirement' THEN 0 ELSE 1 END,m.updated_at DESC,m.id DESC`,
    ).map((material) => ({ ...material, attachments: byMaterial.get(material.id) || [] }));
  };
  const readMaterialInput = async (req) => {
    if (!isMultipart(req)) return { input: materialInput(await body(req, MAX_JSON_UPLOAD_BYTES)) };
    const parsed = await multipart(req, {
      uploadDir,
      maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    try {
      return {
        input: materialInput({ ...parsed.fields, attachments: parsed.files }),
        uploaded: parsed.files,
      };
    } catch (error) {
      await attachmentService.removeIncomingUploads(parsed.files);
      throw error;
    }
  };
  const storeAttachments = (uploaded, values, user, write) =>
    (uploaded
      ? attachmentService.withUploadedAttachments
      : attachmentService.withStoredAttachments)(values, user, write);
  const unreferenced = (attachmentId, excludingMaterial) =>
    !get(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM work_material_attachments WHERE attachment_id=? AND work_material_id!=?)
       OR EXISTS(SELECT 1 FROM submission_attachments WHERE attachment_id=?)
       OR EXISTS(SELECT 1 FROM task_attachments WHERE attachment_id=?)
       OR EXISTS(SELECT 1 FROM users WHERE avatar_attachment_id=?)`,
      attachmentId,
      excludingMaterial,
      attachmentId,
      attachmentId,
      attachmentId,
    );

  return async function materials({ req, path, method, user }) {
    if (path === '/api/materials' && method === 'GET') return materialList();
    if (path === '/api/materials/reindex' && method === 'POST') {
      requireMinister(user);
      await materialIndexJobs.run(null, true);
      return { files: materialIndexStatus({ all }) };
    }
    if (path === '/api/materials' && method === 'POST') {
      requireMinister(user);
      const { input, uploaded } = await readMaterialInput(req);
      if (!input.link && !input.attachments.length) fail(400, '请至少提供一个资料链接或附件');
      const material = {
        id: id(),
        category: input.category,
        title: input.title,
        description: input.description,
        link: input.link,
        created_by: user.id,
      };
      const result = await storeAttachments(uploaded, input.attachments, user, (attachments) =>
        transaction(db, () => {
          run(
            'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
            material.id,
            material.category,
            material.title,
            material.description,
            material.link,
            material.created_by,
            now(),
            now(),
          );
          run(
            'UPDATE work_materials SET pinned=?,audience=? WHERE id=?',
            input.pinned,
            input.audience,
            material.id,
          );
          attachmentService.persist(attachments);
          linkAttachments(material, attachments);
          record(db, null, user.id, '新增工作资料', material.title);
          return { id: material.id };
        }),
      );
      await materialIndexJobs.run(material.id);
      return result;
    }

    const materialMatch = path.match(/^\/api\/materials\/([a-f0-9-]{36})$/);
    if (!materialMatch) return;
    const material = materialExists(materialMatch[1]);
    if (method === 'PUT') {
      requireMinister(user);
      const { input, uploaded } = await readMaterialInput(req);
      const result = await storeAttachments(uploaded, input.attachments, user, (appended) =>
        transaction(db, () => {
          // Attachment files move asynchronously before this transaction, so a
          // concurrent edit may have changed the list; re-read and re-validate here.
          if (!get('SELECT 1 FROM work_materials WHERE id=?', material.id))
            fail(404, '工作资料不存在');
          const current = attachmentRowsFor(material.id),
            currentById = new Map(current.map((attachment) => [attachment.id, attachment]));
          if (input.removeAttachments.some((attachmentId) => !currentById.has(attachmentId)))
            fail(400, '待移除附件不属于这条工作资料');
          const remaining = current.length - input.removeAttachments.length;
          if (remaining + appended.length > 5) fail(400, '每条工作资料最多保留 5 个附件');
          if (!input.link && remaining + appended.length === 0)
            fail(400, '请至少保留一个资料链接或附件');
          const removed = input.removeAttachments
            .filter((attachmentId) => unreferenced(attachmentId, material.id))
            .map((attachmentId) => currentById.get(attachmentId));
          run(
            'UPDATE work_materials SET category=?,title=?,description=?,link=?,updated_at=?,pinned=?,audience=? WHERE id=?',
            input.category,
            input.title,
            input.description,
            input.link,
            now(),
            input.pinned,
            input.audience,
            material.id,
          );
          input.removeAttachments.forEach((attachmentId) => {
            run(
              'DELETE FROM work_material_attachments WHERE work_material_id=? AND attachment_id=?',
              material.id,
              attachmentId,
            );
            if (removed.some((attachment) => attachment.id === attachmentId)) {
              run('DELETE FROM attachments WHERE id=?', attachmentId);
            }
          });
          const retained = current.filter(
            (attachment) => !input.removeAttachments.includes(attachment.id),
          );
          // 重新连续编号，否则新附件从 retained.length 开始可能与保留附件的原 position 冲突。
          retained.forEach((attachment, position) =>
            run(
              'UPDATE work_material_attachments SET position=? WHERE work_material_id=? AND attachment_id=?',
              position,
              material.id,
              attachment.id,
            ),
          );
          attachmentService.persist(appended);
          linkAttachments(material, appended, retained.length);
          record(db, null, user.id, '修改工作资料', input.title);
          return { id: material.id, removed };
        }),
      );
      await attachmentService.removeFiles(result.removed);
      await materialIndexJobs.run(material.id);
      return { id: result.id };
    }
    if (method === 'DELETE') {
      requireMinister(user);
      const attachments = all(
        `SELECT a.id,a.stored_name FROM work_material_attachments wma JOIN attachments a ON a.id=wma.attachment_id WHERE wma.work_material_id=?`,
        material.id,
      );
      const result = transaction(db, () => {
        const removed = attachments.filter((attachment) =>
          unreferenced(attachment.id, material.id),
        );
        run('DELETE FROM work_material_attachments WHERE work_material_id=?', material.id);
        removed.forEach((attachment) => run('DELETE FROM attachments WHERE id=?', attachment.id));
        run('DELETE FROM work_materials WHERE id=?', material.id);
        record(db, null, user.id, '删除工作资料', material.title);
        return { ok: true, removed };
      });
      await attachmentService.removeFiles(result.removed);
      return { ok: true };
    }
  };
}
