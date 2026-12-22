import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initializeSqlite } from '../functions/native/sqlite.mjs';
import { initializeNativeRuntime } from '../functions/native/bootstrap.mjs';

test('a rejected SQLite factory is retried by the next request', async () => {
  let attempts = 0;
  const factory = () => {
    attempts += 1;
    return attempts === 1
      ? Promise.reject(new Error('temporary compile failure'))
      : Promise.resolve({ engine: true });
  };
  await assert.rejects(initializeSqlite(factory, new Uint8Array([0])), /temporary compile/);
  await initializeSqlite(factory, new Uint8Array([0]));
  assert.equal(attempts, 2);
});

test('a failed runtime asset read does not brick the isolate', async () => {
  let reads = 0;
  const blobs = {
    async asset() {
      reads += 1;
      throw Error('storage down');
    },
  };
  await assert.rejects(initializeNativeRuntime(blobs), /storage down/);
  await assert.rejects(initializeNativeRuntime(blobs), /storage down/);
  assert.equal(reads, 2);
});
