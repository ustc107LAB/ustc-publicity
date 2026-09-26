import { now } from './store.mjs';
import { fail } from './validation.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function requestKey(req) {
  const key = req.headers['idempotency-key'];
  if (key === undefined) return null;
  if (typeof key !== 'string' || !uuid.test(key)) fail(400, '请求标识无效');
  return key.toLowerCase();
}

export function replay(get, userId, operation, key) {
  if (!key) return null;
  const row = get(
    'SELECT result_json FROM idempotency_records WHERE user_id=? AND operation=? AND request_key=?',
    userId,
    operation,
    key,
  );
  return row ? JSON.parse(row.result_json) : null;
}

// Call from the same transaction as the business write.
export function remember(run, userId, operation, key, result) {
  if (key)
    run(
      'INSERT INTO idempotency_records (user_id,operation,request_key,result_json,created_at) VALUES (?,?,?,?,?)',
      userId,
      operation,
      key,
      JSON.stringify(result),
      now(),
    );
  return result;
}
