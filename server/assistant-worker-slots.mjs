import { createConcurrencyLimit } from './concurrency-limit.mjs';

// Document parsing runs in Worker threads that are allowed a 128–256 MB old-generation cap
// each. The indexing queue serializes its own work, but the request path (chat attachments,
// work-mode uploads) used to spawn one Worker per file with no global limit, so N members
// uploading a few documents each could exhaust the single-process server. Every Worker spawn
// in assistant-material-index.mjs, assistant-docx-images.mjs and assistant-pdf-pages.mjs now
// shares this small budget.
export const MAX_CONCURRENT_DOCUMENT_WORKERS = 2;

const documentWorkers = createConcurrencyLimit(MAX_CONCURRENT_DOCUMENT_WORKERS);

// Resolves to a release function once a slot is held; call it from a `finally` block.
export const acquireDocumentWorkerSlot = (options) => documentWorkers.acquire(options);
export const withDocumentWorkerSlot = (task, options) => documentWorkers.run(task, options);
export const documentWorkerSlots = () => documentWorkers.snapshot();
