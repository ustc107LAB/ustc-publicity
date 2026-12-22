import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { withNativeContext } from '../functions/native/context.mjs';
import { createAssistantGuardrails } from '../functions/native/guardrails.mjs';

test('原生小宣占用按会话区分，短租约自动过期并清理旧的 30 分钟记录', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    await withNativeContext({ db }, async () => {
      db.exec(
        'CREATE TABLE native_assistant_inflight (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,expires_at INTEGER NOT NULL)',
      );
      db.prepare('INSERT INTO native_assistant_inflight VALUES (?,?,?)').run(
        'legacy-row',
        'user-1',
        Date.now() + 30 * 60000,
      );
      const guardrails = createAssistantGuardrails({
        sharedUsageForToday: () => ({ totalTokens: 0 }),
        toolDefinitions: [],
        dailyTokenLimit: 10000000,
      });
      assert.equal(guardrails.hasInflight('user-1'), false);
      guardrails.acquireInflight('user-1', 'conversation-a');
      assert.equal(guardrails.hasInflight('user-1', 'conversation-a'), true);
      assert.equal(guardrails.hasInflight('user-1', 'conversation-b'), false);
      const row = db
        .prepare('SELECT conversation_id,expires_at FROM native_assistant_inflight WHERE user_id=?')
        .get('user-1');
      assert.equal(row.conversation_id, 'conversation-a');
      assert.ok(row.expires_at - Date.now() <= 90000);
      guardrails.releaseInflight('user-1');
      assert.equal(guardrails.hasInflight('user-1'), false);
      guardrails.acquireInflight('user-1', 'conversation-a');
      guardrails.acquireInflight('user-1', 'conversation-b');
      guardrails.releaseInflight('user-1', 'conversation-a');
      assert.equal(guardrails.hasInflight('user-1', 'conversation-a'), false);
      assert.equal(guardrails.hasInflight('user-1', 'conversation-b'), true);
      assert.deepEqual(
        db
          .prepare('SELECT conversation_id FROM native_assistant_inflight WHERE user_id=?')
          .all('user-1')
          .map((entry) => entry.conversation_id),
        ['conversation-b'],
      );
      guardrails.releaseInflight('user-1', 'conversation-b');
      assert.equal(guardrails.hasInflight('user-1'), false);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n, 0);
    });
  } finally {
    db.close();
  }
});

test('原生小宣每分钟限流与共享额度预留、释放和过期在主库里生效', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    await withNativeContext({ db }, async () => {
      let used = 0;
      const guardrails = createAssistantGuardrails({
        sharedUsageForToday: () => ({ totalTokens: used }),
        toolDefinitions: [{ name: 'query_my_work' }],
        dailyTokenLimit: 10000,
      });
      for (let index = 0; index < 12; index++) guardrails.rateLimit('user-1');
      assert.throws(
        () => guardrails.rateLimit('user-1'),
        (error) => error.status === 429 && /频繁/.test(error.message),
      );
      db.prepare('UPDATE native_assistant_rates SET reset_at=? WHERE user_id=?').run(
        Date.now() - 1,
        'user-1',
      );
      guardrails.rateLimit('user-1');

      const first = guardrails.reserveSharedBudget(
        [{ role: 'user', content: '问题' }],
        1000,
        false,
      );
      const second = guardrails.reserveSharedBudget(
        [{ role: 'user', content: '问题' }],
        1000,
        false,
      );
      assert.equal(first.amount, 4096);
      assert.equal(second.amount, 4096);
      assert.equal(guardrails.sharedBudgetSnapshot().reservedTokens, 8192);
      assert.throws(
        () => guardrails.reserveSharedBudget([{ role: 'user', content: '问题' }], 1000, false),
        (error) => error.status === 429 && /额度/.test(error.message),
      );
      guardrails.releaseSharedBudget(first);
      assert.equal(guardrails.sharedBudgetSnapshot().reservedTokens, 4096);
      guardrails.releaseSharedBudget(second);
      assert.equal(guardrails.sharedBudgetSnapshot().reservedTokens, 0);

      used = 5000;
      const unlimited = guardrails.reserveSharedBudget([], null, false);
      assert.equal(unlimited.unlimited, true);
      assert.equal(unlimited.amount, 5000);
      assert.equal(guardrails.sharedBudgetSnapshot().unlimitedInFlight, true);
      assert.throws(
        () => guardrails.reserveSharedBudget([], 10, false),
        (error) => error.status === 429 && /不限长度/.test(error.message),
      );
      guardrails.releaseSharedBudget(unlimited);
      assert.equal(guardrails.sharedBudgetSnapshot().unlimitedInFlight, false);

      // Expired reservations and inflight rows are purged on the next guard read.
      db.prepare('INSERT INTO native_assistant_reservations VALUES (?,?,?,?,?)').run(
        'stale',
        4096,
        0,
        new Date().toISOString(),
        Date.now() - 1,
      );
      assert.equal(guardrails.sharedBudgetSnapshot().reservedTokens, 0);
    });
  } finally {
    db.close();
  }
});
