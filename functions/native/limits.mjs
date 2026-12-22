import { createConcurrencyLimit } from '../../server/concurrency-limit.mjs';
const documents = createConcurrencyLimit(1, { maxWaiting: 8 });
export function withNativeDocumentSlot(operation, options = {}) {
  return documents.run(operation, {
    signal: options.signal,
    timeoutMs: options.timeoutMs || 60000,
  });
}
