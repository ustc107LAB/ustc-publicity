import { body } from '../http-body.mjs';
import { now } from '../store.mjs';
import { fail } from '../validation.mjs';

const draftKey = /^(create|edit|submit|material):(new|[a-f0-9-]{36})$/;

function validateContent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '草稿内容无效');
  const { fields, slots, files } = value;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail(400, '草稿字段无效');
  if (
    Object.keys(fields).length > 80 ||
    Object.keys(fields).some((name) => /password|secret|token|credential|api.?key/i.test(name)) ||
    Object.values(fields).some(
      (entries) =>
        !Array.isArray(entries) ||
        entries.length > 100 ||
        entries.some((entry) => typeof entry !== 'string'),
    ) ||
    !Array.isArray(slots) ||
    slots.length > 10 ||
    slots.some(
      (slot) =>
        !slot ||
        typeof slot !== 'object' ||
        Array.isArray(slot) ||
        Object.keys(slot).some(
          (name) => !['slotId', 'slotName', 'capacity', 'hours', 'stageDeadline'].includes(name),
        ) ||
        Object.values(slot).some((entry) => typeof entry !== 'string'),
    ) ||
    !Array.isArray(files) ||
    files.length > 10 ||
    files.some((file) => typeof file !== 'string')
  )
    fail(400, '草稿内容无效');
  return { fields, slots, files };
}

export function createDraftRoutes({ get, run }) {
  return async function drafts({ req, path, method, user, requestUrl }) {
    if (path !== '/api/drafts') return;
    const key = requestUrl.searchParams.get('key') || '';
    if (!draftKey.test(key)) fail(400, '草稿标识无效');
    if (method === 'GET') {
      const row = get(
        'SELECT content_json,updated_at FROM account_drafts WHERE user_id=? AND draft_key=?',
        user.id,
        key,
      );
      return row
        ? { content: JSON.parse(row.content_json), updatedAt: row.updated_at }
        : { content: null };
    }
    if (method === 'PUT') {
      const input = await body(req, 65536);
      const content = validateContent(input.content);
      const updatedAt = now();
      run(
        `INSERT INTO account_drafts (user_id,draft_key,content_json,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(user_id,draft_key) DO UPDATE SET content_json=excluded.content_json,updated_at=excluded.updated_at`,
        user.id,
        key,
        JSON.stringify(content),
        updatedAt,
      );
      return { ok: true, updatedAt };
    }
    if (method === 'DELETE') {
      run('DELETE FROM account_drafts WHERE user_id=? AND draft_key=?', user.id, key);
      return { ok: true };
    }
  };
}
