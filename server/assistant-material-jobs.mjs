import { ensureMaterialIndexes } from './assistant-material-index.mjs';

export function createMaterialIndexJobs(database, uploadDir) {
  let queue = null;
  function run(materialId = null, force = false) {
    const result = queue
      ? queue.then(() => ensureMaterialIndexes(database, uploadDir, materialId, force))
      : ensureMaterialIndexes(database, uploadDir, materialId, force);
    const settled = result
      .catch((error) =>
        console.error(
          JSON.stringify({
            type: 'material_index',
            status: 'failed',
            materialId,
            error: error?.message || String(error),
          }),
        ),
      )
      .finally(() => {
        if (queue === settled) queue = null;
      });
    queue = settled;
    return result;
  }
  function schedule(materialId = null, force = false) {
    void run(materialId, force).catch(() => {});
  }
  return { run, schedule };
}
