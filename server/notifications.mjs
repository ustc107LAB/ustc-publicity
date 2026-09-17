import { id, now } from './store.mjs';

export function notify(run, { userId, taskId = null, type, title, content, dedupeKey }) {
  run(
    'INSERT OR IGNORE INTO notifications (id,user_id,task_id,type,title,content,dedupe_key,read_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    userId,
    taskId,
    type,
    title,
    content,
    dedupeKey,
    null,
    now(),
  );
}
