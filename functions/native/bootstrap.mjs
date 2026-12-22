import sqliteFactory from '@sqlite.org/sqlite-wasm';
import { nativeAsset } from './assets.mjs';
import { initializeSqlite } from './sqlite.mjs';

let ready;
export function initializeNativeRuntime(blobs) {
  if (!ready) {
    // A transient Storage failure must not brick the whole isolate: clear the
    // cached rejection so the next request can retry the asset download.
    const attempt = (async () => {
      await initializeSqlite(sqliteFactory, await nativeAsset('sqlite', blobs));
    })();
    ready = attempt;
    attempt.catch(() => {
      if (ready === attempt) ready = undefined;
    });
  }
  return ready;
}
