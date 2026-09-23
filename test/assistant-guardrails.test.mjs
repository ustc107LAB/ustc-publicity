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
  assert.throws(
    () => guardrails.reserveSharedBudget([{ content: '第二个问题' }], 2000, false),
    /正在生成不限长度的回答/,
  );
  guardrails.releaseSharedBudget(reservation);
  const next = guardrails.reserveSharedBudget([{ content: '第二个问题' }], 2000, false);
  assert.equal(next.unlimited, false);
  guardrails.releaseSharedBudget(next);
});
