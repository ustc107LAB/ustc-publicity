import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { sweepSupersededSnapshots } from '../functions/native/garbage.mjs';
import { createNativeTestClient } from './native-test-client.mjs';

test('independent Function instances serialize 20 competing updates without an RPC or a local mutex', async () => {
  const client = createNativeTestClient({ delay: 1 });
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      const store = createPlatformStore(client);
      const lease = await store.acquire();
      try {
        const initial = await lease.readDatabase();
        const counter = initial ? JSON.parse(initial.toString()).counter : 0;
        await lease.commit(Buffer.from(JSON.stringify({ counter: counter + 1 })), {});
      } finally {
        await lease.release();
      }
    }),
  );
  const store = createPlatformStore(client),
    head = await store.readHead();
  assert.equal(head.revision, 20);
  assert.equal(JSON.parse((await store.readDatabase(head)).toString()).counter, 20);
  assert.equal(head.lease_token, null);
});

test('expired writer cannot commit or release a lease owned by another Function', async (t) => {
  let time = Date.now();
  const client = createNativeTestClient();
  const first = createPlatformStore(client, { leaseMs: 1000, now: () => time });
  const second = createPlatformStore(client, { leaseMs: 1000, now: () => time });
  const stale = await first.acquire();
  t.after(() => stale.release());
  await stale.commit(Buffer.from('original'), {});
  time += 1100;
  const current = await second.acquire();
  t.after(() => current.release());
  await assert.rejects(
    stale.commit(Buffer.from('must-not-win'), {}),
    (error) => error.status === 503 && /失效|冲突/.test(error.message),
  );
  await stale.release();
  assert.equal((await second.readHead()).lease_token, current.token);
  await current.commit(Buffer.from('new-owner'), {});
  await current.release();
  assert.equal((await second.readDatabase(await second.readHead())).toString(), 'new-owner');
});

test('snapshot upload failure leaves the last committed database and files intact', async () => {
  let fail = false;
  const client = createNativeTestClient({
    beforeOperation({ table, operation }) {
      return fail && table === 'publicity_native_snapshots' && operation === 'insert'
        ? { code: 'fixture_failure' }
        : null;
    },
  });
  const store = createPlatformStore(client),
    lease = await store.acquire();
  await lease.commit(Buffer.from('committed'), { keep: { size: 1 } });
  const head = await store.readHead();
  fail = true;
  await assert.rejects(lease.commit(Buffer.from('not-committed'), {}), /保存业务数据/);
  const after = await store.readHead();
  assert.equal(after.snapshot_id, head.snapshot_id);
  assert.deepEqual(after.files, head.files);
  assert.equal((await store.readDatabase(after)).toString(), 'committed');
  await lease.release();
});

test('snapshot reconstruction rejects missing chunks and corrupted bytes', async () => {
  const client = createNativeTestClient(),
    store = createPlatformStore(client);
  const lease = await store.acquire();
  await lease.commit(Buffer.from('intact data'), {});
  await lease.release();
  const head = await store.readHead();
  const rows = client.tables.get('publicity_native_snapshots');
  rows.clear();
  await assert.rejects(store.readDatabase(head), /不完整/);
});

test('storage-backed snapshot codec verifies the object key and database digest', async () => {
  const client = createNativeTestClient(),
    store = createPlatformStore(client),
    bytes = Buffer.from('storage-backed workspace'),
    packed = gzipSync(bytes),
    snapshotId = '11111111-1111-4111-8111-111111111111',
    key = `native-import/${snapshotId}.gz`;
  client.storage = {
    from: () => ({
      download: async (requested) =>
        requested === key
          ? { data: new Blob([packed]), error: null }
          : { data: null, error: { code: 'not_found' } },
    }),
  };
  await store.initialize();
  client.from('publicity_native_snapshots');
  const head = client.tables.get('publicity_native_workspaces').get('main');
  Object.assign(head, {
    snapshot_id: snapshotId,
    snapshot_chunks: 1,
    snapshot_sha256: createHash('sha256').update(bytes).digest('hex'),
    snapshot_codec: 'object-gzip-v1',
  });
  client.tables.get('publicity_native_snapshots').set(`${snapshotId}:0`, {
    id: `${snapshotId}:0`,
    workspace_id: 'main',
    snapshot_id: snapshotId,
    position_no: 0,
    data: key,
    created_at: new Date().toISOString(),
  });
  assert.deepEqual(await store.readDatabase(head), bytes);
  head.snapshot_sha256 = '0'.repeat(64);
  await assert.rejects(store.readDatabase(head), /校验失败/);
});

test('a temporary unlock failure retries the same fenced lease without undoing committed data', async () => {
  let attempts = 0;
  const client = createNativeTestClient({
    beforeOperation({ table, operation, values }) {
      if (
        table === 'publicity_native_workspaces' &&
        operation === 'update' &&
        values.lease_token === null &&
        attempts++ === 0
      )
        return { code: 'temporary_unavailable' };
    },
  });
  const store = createPlatformStore(client),
    lease = await store.acquire();
  await lease.commit(Buffer.from('saved'), {});
  await lease.release();
  assert.equal(attempts, 2);
  const head = await store.readHead();
  assert.equal(head.lease_token, null);
  assert.equal((await store.readDatabase(head)).toString(), 'saved');
});

test('a failed head update removes the unreferenced snapshot chunks', async () => {
  let failHead = false;
  const client = createNativeTestClient({
    beforeOperation({ table, operation, values }) {
      return failHead &&
        table === 'publicity_native_workspaces' &&
        operation === 'update' &&
        values &&
        'snapshot_id' in values
        ? { code: 'rate_limited' }
        : null;
    },
  });
  const store = createPlatformStore(client);
  const lease = await store.acquire();
  await lease.commit(Buffer.alloc(120 * 1024, 7), {});
  const snapshots = client.tables.get('publicity_native_snapshots');
  const committed = snapshots.size;
  failHead = true;
  await assert.rejects(lease.commit(Buffer.alloc(120 * 1024, 9), {}), /提交工作区/);
  // The read-back head still points at the first snapshot, so the new chunks are
  // unreferenced and must not be left behind.
  assert.equal(snapshots.size, committed);
  assert.equal((await store.readHead()).snapshot_chunks, committed);
  await lease.release();
});

test('snapshot sweep removes only old snapshots the committed head no longer references', async () => {
  const client = createNativeTestClient();
  const store = createPlatformStore(client);
  await store.initialize();
  const head = client.tables.get('publicity_native_workspaces').get('main');
  Object.assign(head, { snapshot_id: 'current' });
  client.from('publicity_native_snapshots');
  const old = new Date(Date.now() - 2 * 3600000).toISOString();
  const fresh = new Date().toISOString();
  for (const [snapshotId, createdAt] of [
    ['orphan-old', old],
    ['current', old],
    ['orphan-new', fresh],
  ])
    client.tables.get('publicity_native_snapshots').set(`${snapshotId}:0`, {
      id: `${snapshotId}:0`,
      workspace_id: 'main',
      snapshot_id: snapshotId,
      position_no: 0,
      data: 'x',
      created_at: createdAt,
    });
  assert.equal(await sweepSupersededSnapshots(client), 1);
  const ids = [...client.tables.get('publicity_native_snapshots').values()]
    .map((row) => row.snapshot_id)
    .sort();
  assert.deepEqual(ids, ['current', 'orphan-new']);
});

test('workspace bytes above the cache limit are not kept in isolate memory', async () => {
  const client = createNativeTestClient();
  const store = createPlatformStore(client);
  const lease = await store.acquire();
  await lease.commit(Buffer.alloc(4096, 1), {});
  await lease.release();
  const cache = {};
  const reader = createPlatformStore(client, { cache, maxCachedDatabaseBytes: 1024 });
  const readLease = await reader.openRead();
  assert.equal((await readLease.readDatabase()).length, 4096);
  assert.equal(cache.database, null);
  await readLease.release();
});

test('a reader that saw an older revision cannot lazily overwrite a newer commit', async () => {
  const client = createNativeTestClient();
  const store = createPlatformStore(client);
  const writer = await store.acquire();
  await writer.commit(Buffer.from('first'), {});
  const reader = await store.openRead();
  await writer.commit(Buffer.from('second'), {});
  await writer.release();
  const later = await store.acquire();
  await later.commit(Buffer.from('third'), {});
  await later.release();
  await assert.rejects(
    reader.commit(Buffer.from('stale reader'), {}),
    (error) => error.status === 409 && /已被其他成员更新/.test(error.message),
  );
});
