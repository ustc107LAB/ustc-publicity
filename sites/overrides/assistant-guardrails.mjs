// Explicit async surface lets the build adapt all shared guardrail callers.
import { createAssistantGuardrails as create } from '../../sites/limits.mjs';
export function createAssistantGuardrails(options) {
  const guard = create(options);
  async function rateLimit(...args) {
    return guard.rateLimit(...args);
  }
  async function acquireInflight(...args) {
    return guard.acquireInflight(...args);
  }
  async function releaseInflight(...args) {
    return guard.releaseInflight(...args);
  }
  async function hasInflight(...args) {
    return guard.hasInflight(...args);
  }
  async function reserveSharedBudget(...args) {
    return guard.reserveSharedBudget(...args);
  }
  async function releaseSharedBudget(...args) {
    return guard.releaseSharedBudget(...args);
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
