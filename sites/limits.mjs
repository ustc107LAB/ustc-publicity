import { createHash, randomUUID } from 'node:crypto';
import { context } from './context.mjs';
import { fail } from '../server/validation.mjs';
import { estimatedPromptUnits } from '../server/assistant-provider.mjs';

export async function persistentLimit(db, key, limit) {
  const bucket = Math.floor(Date.now() / 60000);
  const digest = createHash('sha256').update(key).digest('hex');
  const row = await db
    .prepare(
      `INSERT INTO sites_throttle (key,bucket,count) VALUES (?,?,1)
    ON CONFLICT(key,bucket) DO UPDATE SET count=count+1 RETURNING count`,
    )
    .bind(digest, bucket)
    .first();
  if (row.count > limit) fail(429, '操作过于频繁，请一分钟后重试');
}

// Reservations live in D1 across isolates. Expiring leases survive cancelled
// requests and prevent shared quota from being reserved twice concurrently.
export function createAssistantGuardrails({ toolDefinitions, dailyTokenLimit }) {
  const db = context().env.DB;
  let lease;
  const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  async function rateLimit(userId) {
    await persistentLimit(db, 'assistant:' + userId, 12);
  }
  async function acquireInflight(userId) {
    lease = randomUUID();
    const result = await db
      .prepare(
        `INSERT INTO sites_inflight (id,user_id,amount,day,unlimited,expires)
      SELECT ?,?,0,?,0,? WHERE (SELECT COUNT(*) FROM sites_inflight WHERE user_id=? AND expires>?)<2`,
      )
      .bind(lease, userId, today(), Date.now() + 120000, userId, Date.now())
      .run();
    if (!result.meta.changes) {
      lease = null;
      fail(429, '小宣正在处理你的请求，请等待完成');
    }
  }
  async function releaseInflight() {
    if (lease) await db.prepare('DELETE FROM sites_inflight WHERE id=?').bind(lease).run();
  }
  async function hasInflight(userId) {
    return Boolean(
      await db
        .prepare('SELECT 1 FROM sites_inflight WHERE user_id=? AND expires>? LIMIT 1')
        .bind(userId, Date.now())
        .first(),
    );
  }
  async function reserveSharedBudget(messages, completionLimit, mayUseTools) {
    const day = today(),
      time = Date.now();
    const minimum = Math.max(
      4096,
      estimatedPromptUnits(messages) * 2 +
        (completionLimit ?? 0) +
        (mayUseTools
          ? 60000 + Math.min(512, completionLimit ?? 512) + JSON.stringify(toolDefinitions).length
          : 0),
    );
    const usedSql =
      "COALESCE((SELECT SUM(total_tokens) FROM assistant_usage WHERE provider_source='shared' AND substr(datetime(created_at,'+8 hours'),1,10)=?),0)";
    const reservedSql =
      'COALESCE((SELECT SUM(amount) FROM sites_inflight WHERE day=? AND expires>?),0)';
    const unlimited = completionLimit === null;
    const amount = unlimited ? `?-${usedSql}-${reservedSql}` : '?';
    const values = unlimited ? [dailyTokenLimit, day, day, time] : [minimum];
    const result = await db
      .prepare(
        `UPDATE sites_inflight SET amount=${amount},unlimited=? WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM sites_inflight WHERE unlimited=1 AND expires>?)
      AND ${usedSql}+${reservedSql}+?<=?`,
      )
      .bind(...values, Number(unlimited), lease, time, day, day, time, minimum, dailyTokenLimit)
      .run();
    if (!result.meta.changes)
      fail(429, '共享模型额度不足或正在处理不限长度的请求，请稍后再试或使用个人 API Key');
    return { lease, unlimited };
  }
  async function releaseSharedBudget() {
    if (lease)
      await db
        .prepare('UPDATE sites_inflight SET amount=0,unlimited=0 WHERE id=?')
        .bind(lease)
        .run();
  }
  return {
    rateLimit,
    acquireInflight,
    releaseInflight,
    hasInflight,
    reserveSharedBudget,
    releaseSharedBudget,
  };
}
