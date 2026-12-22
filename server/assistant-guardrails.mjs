import { fail } from './validation.mjs';
import { estimatedPromptUnits } from './assistant-provider.mjs';

const REQUESTS_PER_MINUTE = 12;
const MAX_INFLIGHT_PER_USER = 2;

export function createAssistantGuardrails({
  sharedUsageForToday,
  toolDefinitions,
  dailyTokenLimit,
}) {
  const limits = new Map();
  const inflight = new Map(); // userId -> [{ conversationId }]
  let sharedReservedTokens = 0;
  let unlimitedSharedInFlight = false;
  let unlimitedStartedAt = null;

  function rateLimit(userId) {
    const time = Date.now();
    for (const [key, bucket] of limits) if (bucket.resetAt <= time) limits.delete(key);
    const bucket = limits.get(userId) || { count: 0, resetAt: time + 60000 };
    if (bucket.count >= REQUESTS_PER_MINUTE) fail(429, '提问过于频繁，请稍后再问小宣');
    bucket.count += 1;
    limits.set(userId, bucket);
  }

  function acquireInflight(userId, conversationId = '') {
    const entries = inflight.get(userId) || [];
    if (
      entries.filter((entry) => entry.conversationId === conversationId).length >=
      MAX_INFLIGHT_PER_USER
    )
      fail(429, '小宣还在回答你的上一个问题，请等回答结束后再提问');
    inflight.set(userId, [...entries, { conversationId }]);
  }

  function releaseInflight(userId, conversationId = null) {
    const entries = inflight.get(userId) || [];
    const index = conversationId
      ? entries.findIndex((entry) => entry.conversationId === conversationId)
      : entries.length - 1;
    if (index >= 0) entries.splice(index, 1);
    if (entries.length) inflight.set(userId, entries);
    else inflight.delete(userId);
  }

  function hasInflight(userId, conversationId = null) {
    const entries = inflight.get(userId) || [];
    return conversationId
      ? entries.some((entry) => entry.conversationId === conversationId)
      : entries.length > 0;
  }

  function reserveSharedBudget(messages, completionLimit, mayUseTools) {
    if (unlimitedSharedInFlight) fail(429, '共享模型正在生成不限长度的回答，请稍后再试');
    const used = Number(sharedUsageForToday().totalTokens || 0);
    const promptCharacters = estimatedPromptUnits(messages);
    const minimum = Math.max(
      4096,
      promptCharacters * 2 +
        (completionLimit ?? 0) +
        (mayUseTools
          ? 60000 + Math.min(512, completionLimit ?? 512) + JSON.stringify(toolDefinitions).length
          : 0),
    );
    const unlimited = completionLimit === null;
    const requested = unlimited ? dailyTokenLimit - used - sharedReservedTokens : minimum;
    if (requested < minimum)
      fail(429, '共享模型今天已达到 1000 万 token 额度，请填写个人 API Key 后继续使用');
    if (used + sharedReservedTokens + requested > dailyTokenLimit)
      fail(429, '共享模型今天已达到 1000 万 token 额度，请填写个人 API Key 后继续使用');
    sharedReservedTokens += requested;
    if (unlimited) {
      unlimitedSharedInFlight = true;
      unlimitedStartedAt = new Date().toISOString();
    }
    return { amount: requested, unlimited };
  }

  function releaseSharedBudget(reservation) {
    sharedReservedTokens = Math.max(0, sharedReservedTokens - Number(reservation?.amount || 0));
    if (reservation?.unlimited) {
      unlimitedSharedInFlight = false;
      unlimitedStartedAt = null;
    }
  }

  function sharedBudgetSnapshot() {
    return {
      reservedTokens: sharedReservedTokens,
      unlimitedInFlight: unlimitedSharedInFlight,
      unlimitedStartedAt,
    };
  }

  return {
    rateLimit,
    acquireInflight,
    releaseInflight,
    hasInflight,
    reserveSharedBudget,
    releaseSharedBudget,
    sharedBudgetSnapshot,
  };
}
