import { body } from '../http-body.mjs';
import { id, now, transaction } from '../store.mjs';
import { requireMinister, requireTaskManager } from '../permissions.mjs';
import { fail, str } from '../validation.mjs';

export function createTaskTemplateRoutes({ db, get, all, run, domain }) {
  const rows = () =>
    all('SELECT * FROM task_templates ORDER BY updated_at DESC,id DESC').map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      reference: row.reference,
      slots: JSON.parse(row.slots_json),
      checklist: JSON.parse(row.checklist_json),
      materialIds: JSON.parse(row.material_ids_json),
      updatedAt: row.updated_at,
    }));
  return async function templates({ req, path, method, user }) {
    if (path === '/api/task-templates' && method === 'GET') {
      requireTaskManager(user);
      return rows();
    }
    const match = path.match(/^\/api\/task-templates\/([a-f0-9-]{36})$/);
    if (path !== '/api/task-templates' && !match) return;
    requireMinister(user);
    if (match && method === 'DELETE') {
      if (!get('SELECT 1 FROM task_templates WHERE id=?', match[1])) fail(404, '模板不存在');
      run('DELETE FROM task_templates WHERE id=?', match[1]);
      return { ok: true };
    }
    if (
      !['POST', 'PUT'].includes(method) ||
      (method === 'POST' && match) ||
      (method === 'PUT' && !match)
    )
      return;
    const input = await body(req, 4096);
    const title = str(input.title, '模板名称', 80);
    const source = domain.taskExists(input.sourceTaskId);
    const slots = domain.slotsFor(source.id).map((slot) => ({
      name: slot.name,
      capacity: slot.capacity,
      hours: slot.hours,
      stageOffsetMinutes: slot.stage_deadline
        ? Math.max(
            0,
            Math.round((Date.parse(source.deadline) - Date.parse(slot.stage_deadline)) / 60000),
          )
        : null,
    }));
    const materialIds = all(
      'SELECT material_id FROM task_materials WHERE task_id=?',
      source.id,
    ).map((row) => row.material_id);
    return transaction(db, () => {
      const templateId = match?.[1] || id();
      if (match && !get('SELECT 1 FROM task_templates WHERE id=?', templateId))
        fail(404, '模板不存在');
      run(
        `INSERT INTO task_templates (id,title,description,reference,slots_json,checklist_json,material_ids_json,created_by,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,
         reference=excluded.reference,slots_json=excluded.slots_json,checklist_json=excluded.checklist_json,
         material_ids_json=excluded.material_ids_json,updated_at=excluded.updated_at`,
        templateId,
        title,
        source.description,
        source.reference,
        JSON.stringify(slots),
        source.checklist_json || '[]',
        JSON.stringify(materialIds),
        user.id,
        now(),
      );
      return { id: templateId };
    });
  };
}
