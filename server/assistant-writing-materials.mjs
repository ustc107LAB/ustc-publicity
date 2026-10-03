import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parseInWorker } from './assistant-material-index.mjs';
import { fail } from './validation.mjs';

function currentMaterials(database, ids) {
  return ids.map((id) => ({
    material:
      database.get(
        'SELECT id,category,title,description,link,updated_at FROM work_materials WHERE id=?',
        id,
      ) || null,
    files: database.all(
      `SELECT a.id,a.original_name,a.stored_name,a.sha256,a.size FROM work_material_attachments m JOIN attachments a ON a.id=m.attachment_id WHERE m.work_material_id=? ORDER BY m.position`,
      id,
    ),
  }));
}

export function writingCatalog(database) {
  return database
    .all(
      `SELECT id,category,title,description,link,updated_at FROM work_materials ORDER BY pinned DESC,CASE category WHEN 'requirement' THEN 0 ELSE 1 END,updated_at DESC,id DESC LIMIT 80`,
    )
    .map((material) => ({
      id: material.id,
      category: material.category,
      title: material.title,
      description: material.description.slice(0, 1000),
      updatedAt: material.updated_at,
      requiresReading: material.description.length > 1000 || Boolean(material.link),
      attachments: database.all(
        `SELECT a.original_name AS name FROM work_material_attachments m JOIN attachments a ON a.id=m.attachment_id WHERE m.work_material_id=? ORDER BY m.position`,
        material.id,
      ),
    }));
}

export async function writingMaterials(database, uploadDir, ids, signal) {
  if (
    !Array.isArray(ids) ||
    ids.length > 8 ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (id) =>
        typeof id !== 'string' || !database.get('SELECT id FROM work_materials WHERE id=?', id),
    )
  )
    fail(502, '模型选择的工作资料无效，每轮最多读取 8 条');
  const snapshot = currentMaterials(database, ids);
  const guides = [];
  let total = 0;
  for (const { material, files } of snapshot) {
    if (signal?.aborted) fail(504, '读取工作资料已停止');
    if (!material) fail(409, '工作资料已变化，请重新生成');
    const excerpts = [];
    for (const file of files) {
      if (
        !['.docx', '.pdf', '.pptx', '.xlsx'].includes(extname(file.original_name).toLowerCase())
      ) {
        fail(
          409,
          `工作资料「${material.title}」的附件「${file.original_name}」无法提取格式要求，请提供有文字的文档或填写资料说明`,
        );
      }
      let bytes, chunks;
      try {
        bytes = await readFile(join(uploadDir, file.stored_name));
        if (
          bytes.length !== file.size ||
          createHash('sha256').update(bytes).digest('hex') !== file.sha256
        )
          throw Error('changed');
        chunks = await parseInWorker(
          join(uploadDir, file.stored_name),
          extname(file.original_name).toLowerCase(),
          { signal },
        );
      } catch (error) {
        if (signal?.aborted) fail(504, '读取工作资料已停止');
        if (error.status === 503) throw error;
        fail(409, `工作资料「${material.title}」的附件无法读取或已变化，请检查资料后重试`);
      }
      const text = chunks.map((c) => `${c.location}：${c.content}`).join('\n');
      if (!text.trim())
        fail(409, `工作资料「${material.title}」没有可提取文字，扫描件需先补充文字版格式要求`);
      total += text.length;
      if (text.length > 24000 || total > 60000)
        fail(409, '格式资料内容过长，请将文稿要求整理为单独资料后重试');
      excerpts.push({ sourceName: file.original_name, content: text });
    }
    total += material.description.length;
    if (total > 60000) fail(409, '格式资料内容过长，请整理后重试');
    guides.push({
      id: material.id,
      category: material.category,
      title: material.title,
      description: material.description,
      link: material.link,
      linkNotice: material.link ? '外部链接未读取；只能依据资料说明和可提取的附件内容。' : '',
      updatedAt: material.updated_at,
      excerpts,
    });
  }
  const serialized = JSON.stringify(snapshot);
  return {
    guides,
    assertCurrent() {
      if (JSON.stringify(currentMaterials(database, ids)) !== serialized)
        fail(409, '本轮使用的工作资料已更新或删除，请重新生成文稿');
    },
  };
}
