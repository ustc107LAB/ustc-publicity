import { context } from '../../sites/context.mjs';
import { SitesStore, createStatements } from '../../sites/store.mjs';
import { ensureMaterialIndexes } from './assistant-material-index.mjs';
export function createMaterialIndexJobs(database, uploadDir) {
  async function run(materialId = null, force = false) {
    const store = new SitesStore(context().env.DB);
    return ensureMaterialIndexes(
      { db: store, ...createStatements(store) },
      uploadDir,
      materialId,
      force,
    );
  }
  function schedule(materialId = null, force = false) {
    context().ctx.waitUntil(
      run(materialId, force).catch((error) =>
        console.error('Sites indexing failed:', error.message),
      ),
    );
  }
  return { run, schedule };
}
