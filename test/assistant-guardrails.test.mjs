import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantGuardrails } from '../server/assistant-guardrails.mjs';

test('共享模型不限长度回答预留剩余额度，结束后释放并发占用', () => {
  const guardrails = createAssistantGuardrails({
    sharedUsageForToday: () => ({ totalTokens: 100 }),
    toolDefinitions: [],
    dailyTokenLimit: 10000000,
  });
  const reservation = guardrails.reserveSharedBudget([{ content: '问题' }], null, false);
  assert.equal(reservation.unlimited, true);
  assert.equal(reservation.amount, 9999900);
  const active = guardrails.sharedBudgetSnapshot();
  assert.equal(active.reservedTokens, reservation.amount);
  assert.equal(active.unlimitedInFlight, true);
  assert.ok(Number.isFinite(Date.parse(active.unlimitedStartedAt)));
  assert.throws(
    () => guardrails.reserveSharedBudget([{ content: '第二个问题' }], 2000, false),
    /正在生成不限长度的回答/,
  );
  guardrails.releaseSharedBudget(reservation);
  const next = guardrails.reserveSharedBudget([{ content: '第二个问题' }], 2000, false);
  assert.equal(next.unlimited, false);
  guardrails.releaseSharedBudget(next);
  assert.deepEqual(guardrails.sharedBudgetSnapshot(), {
    reservedTokens: 0,
    unlimitedInFlight: false,
    unlimitedStartedAt: null,
  });
});

test('小宣请求占用按会话区分，新对话不会被另一会话的回答阻塞', () => {
  const guardrails = createAssistantGuardrails({
    sharedUsageForToday: () => ({ totalTokens: 0 }),
    toolDefinitions: [],
    dailyTokenLimit: 10000000,
  });
  guardrails.acquireInflight('user-1', 'conversation-a');
  assert.equal(guardrails.hasInflight('user-1'), true);
  assert.equal(guardrails.hasInflight('user-1', 'conversation-a'), true);
  assert.equal(guardrails.hasInflight('user-1', 'conversation-b'), false);
  guardrails.acquireInflight('user-1', 'conversation-a');
  assert.throws(() => guardrails.acquireInflight('user-1', 'conversation-a'), /还在回答/);
  guardrails.acquireInflight('user-1', 'conversation-b');
  guardrails.releaseInflight('user-1', 'conversation-a');
  assert.equal(guardrails.hasInflight('user-1'), true);
  guardrails.releaseInflight('user-1', 'conversation-a');
  guardrails.releaseInflight('user-1', 'conversation-b');
  assert.equal(guardrails.hasInflight('user-1'), false);
});

test('共享识图请求会为图片预留额度而不按占位符长度估算', () => {
  const guardrails = createAssistantGuardrails({
    sharedUsageForToday: () => ({ totalTokens: 0 }),
    toolDefinitions: [],
    dailyTokenLimit: 10000000,
  });
  const reservation = guardrails.reserveSharedBudget(
    [
      {
        content: [
          { type: 'text', text: '请描述图片' },
          { type: 'image_url', image_url: { url: 'assistant-upload:0' } },
        ],
      },
    ],
    2000,
    false,
  );
  assert.ok(reservation.amount >= 40000);
  guardrails.releaseSharedBudget(reservation);
});
