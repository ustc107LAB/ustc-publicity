import { Worker } from 'node:worker_threads';
import { withDocumentWorkerSlot } from './assistant-worker-slots.mjs';

// Release the shared slot only after the worker has actually stopped. This also
// centralizes cancellation and timeout cleanup for expensive document exports.
export function runDocumentWorker(
  file,
  workerData,
  {
    signal,
    timeoutMs = 60000,
    timeoutMessage = '文档处理超时，请减少内容后重试',
    timeoutCode,
    maxOldGenerationSizeMb = 256,
  } = {},
) {
  return withDocumentWorkerSlot(
    () =>
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const worker = new Worker(file, {
          workerData,
          execArgv: [],
          resourceLimits: { maxOldGenerationSizeMb },
        });
        let settled = false;
        const finish = async (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          await worker.terminate().catch(() => {});
          if (error) reject(error);
          else resolve(value);
        };
        const abort = () => {
          void finish(signal.reason || new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          void finish(Object.assign(Error(timeoutMessage), { status: 504, code: timeoutCode }));
        }, timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        worker.once('message', (message) => {
          const details =
            typeof message?.error === 'string' ? { message: message.error } : message?.error;
          void finish(
            message?.ok ? null : Object.assign(Error(details?.message || '文档处理失败'), details),
            message,
          );
        });
        worker.once('error', (error) => {
          void finish(error);
        });
        worker.once('exit', (code) => {
          if (!settled) void finish(Error(`文档工作线程提前结束 (${code})`));
        });
      }),
    { signal },
  );
}
