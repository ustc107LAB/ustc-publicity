import { ensureMaterialIndexes } from '../../server/assistant-material-index.mjs';
import { nativeContext } from './context.mjs';
export function createMaterialIndexJobs(database, uploadDir) {
  const context = nativeContext();
  let queue = Promise.resolve();
  function run(materialId = null, force = false) {
    const result = queue.then(() => ensureMaterialIndexes(database, uploadDir, materialId, force));
    queue = result.catch(() => {});
    context.jobs ??= new Set();
    // Request commits wait for background work to settle, but a failed optional
    // index job must not fail an unrelated request's save.
    const tracked = result.catch(() => {});
    context.jobs.add(tracked);
    void tracked.finally(() => context.jobs.delete(tracked));
    return result;
  }
  return {
    run,
    schedule(materialId, force) {
      void run(materialId, force).catch(() => {});
    },
  };
}
