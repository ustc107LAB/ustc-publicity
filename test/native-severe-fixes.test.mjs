import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { compileNative } from '../scripts/native-compiler.mjs';
import { createNativeTestClient } from './native-test-client.mjs';
import { nativeTestAssetBlobs } from '../scripts/native-test-workspace.mjs';
import { remoteAssets } from '../functions/native/remote-assets.mjs';

let compiled;
function runtime() {
  compiled ??= (async () => {
    const outfile = resolve('.audit/native-sites-20261016/severe-fixes-entry-test.mjs');
    await compileNative({
      entryPoints: ['scripts/native-test-entry.mjs'],
      outfile,
    });
    return import(pathToFileURL(outfile).href);
  })();
  return compiled;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a chunked download still serves every part after a concurrent write advances the revision', async () => {
  const { createNativeHandler } = await runtime();
  const client = createNativeTestClient();
  const chunks = new Map();
  let nextKey = 0;
  let armed = false;
  const reachedPut = deferred();
  const releasePut = deferred();
  const blobs = {
    ...nativeTestAssetBlobs(),
    chunkBytes: 4 * 1024 * 1024,
    async put(bytes) {
      if (armed) {
        armed = false;
        reachedPut.resolve();
        await releasePut.promise;
      }
      const key = String(nextKey++);
      chunks.set(key, Buffer.from(bytes));
      return { key, size: bytes.length };
    },
    async get(chunk) {
      return chunks.get(chunk.key);
    },
  };
  const call = async (path, cookie, method = 'GET', data, extraHeaders = {}) => {
    // Cold handler per request: only platform tables and Storage are shared.
    const handler = createNativeHandler({
      bindings: () => ({ supabase: client, blobs }),
      appOptions: { demo: true, releaseVersion: 'native-test', releasedAt: '' },
    });
    const response = await handler(
      new Request('http://127.0.0.1' + path, {
        method,
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          ...(cookie ? { cookie } : {}),
          ...extraHeaders,
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      { remoteAddr: { hostname: '127.0.0.1' } },
    );
    return {
      status: response.status,
      data: response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer()),
      cookie: response.headers.getSetCookie()[0]?.split(';')[0],
    };
  };

  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(minister.status, 200);
  armed = true;
  const downloadPromise = call('/api/admin/backups/latest', minister.cookie, 'GET', undefined, {
    'X-Publicity-Download': 'chunks',
  });
  await reachedPut.promise;
  const concurrent = await call('/api/tasks', minister.cookie, 'POST', {
    title: '下载准备期间并发提交的任务',
    description: '推进平台 revision 与快照',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 2 }],
  });
  releasePut.resolve();
  assert.equal(concurrent.status, 200, JSON.stringify(concurrent.data));

  const manifest = await downloadPromise;
  assert.equal(manifest.status, 200, JSON.stringify(manifest.data));
  const info = manifest.data.nativeDownload;
  assert.ok(info && info.parts > 0);

  const parts = [];
  for (let index = 0; index < info.parts; index++) {
    const part = await call('/api/native/downloads/' + info.id + '/' + index, minister.cookie);
    assert.equal(part.status, 200, `part ${index} must exist after concurrent commit`);
    parts.push(part.data);
  }
  const zip = Buffer.concat(parts);
  assert.equal(zip.length, info.size);
  assert.ok(unzipSync(zip)['database.sqlite']?.length > 0);

  const tasks = await call('/api/tasks', minister.cookie);
  assert.equal(tasks.status, 200);
  assert.ok(
    JSON.stringify(tasks.data).includes('下载准备期间并发提交的任务'),
    'concurrent task committed during download preparation must not be overwritten',
  );
});

async function entryFixture() {
  const { handlerFromEnvironment } = await runtime();
  let snapshotInserts = 0;
  const client = createNativeTestClient({
    beforeOperation(event) {
      if (event.table === 'publicity_native_snapshots' && event.operation === 'insert')
        snapshotInserts++;
    },
  });
  client.storage = { from: () => ({}) };
  const assetObjects = new Map(
    Object.values(remoteAssets).map((spec) => [
      spec.key,
      readFileSync(resolve('.audit/native-assets', spec.key.split('/').at(-1))),
    ]),
  );
  const objects = new Map(assetObjects);
  const platformStorage = {
    async download(key) {
      const bytes = objects.get(key);
      if (!bytes) throw Error('Missing storage object ' + key);
      return new Response(bytes);
    },
    async upload(key, bytes) {
      objects.set(key, Buffer.from(bytes));
      return {};
    },
    async remove(keys) {
      for (const key of keys) objects.delete(key);
      return {};
    },
  };
  const values = {
    ASSISTANT_CREDENTIAL_KEY: 'test-credential-key-with-at-least-32-chars',
    SETUP_CODE: 'test-setup-code-with-at-least-32-characters',
    INVITE_CODE: 'test-invite-code-123456',
    PUBLIC_ORIGINS: 'https://site.example',
    NATIVE_INITIALIZE_EMPTY: 'true',
    SUPABASE_URL: 'https://supabase.example',
    SUPABASE_ANON_KEY: 'test-anon-key',
  };
  const handler = handlerFromEnvironment(
    (name) => values[name],
    () => client,
    () => platformStorage,
  );
  const post = (path, payload, index = 0, peer = '10.0.0.1') =>
    handler(
      new Request('https://site.example/functions/v1/app' + path, {
        method: 'POST',
        headers: {
          origin: 'https://site.example',
          'content-type': 'application/json',
          'x-instance-id': '123e4567-e89b-42d3-a456-426614174000',
          'x-forwarded-for': '198.51.100.' + index,
        },
        body: JSON.stringify(payload),
      }),
      { remoteAddr: { hostname: peer } },
    );
  const attempt = (studentId, index, peer = '10.0.0.1') =>
    post('/api/web/login', { studentId, password: 'Wrong-pass-123' }, index, peer);
  const revision = () =>
    Number(client.tables.get('publicity_native_workspaces')?.get('main')?.revision);
  return {
    values,
    post,
    attempt,
    revision,
    snapshotInserts: () => snapshotInserts,
  };
}

test('native login throttle cannot lock out all members via a shared ingress IP bucket', async () => {
  const { attempt } = await entryFixture();

  // Different accounts behind the same edge ingress peer must not share a 30/min bucket.
  const statuses = [];
  for (let i = 1; i <= 35; i++) {
    const response = await attempt('PX' + String(i).padStart(8, '0'), i);
    statuses.push(response.status);
    await response.arrayBuffer();
  }
  assert.deepEqual(
    statuses.filter((status) => status !== 401),
    [],
    'all unknown-account attempts (not throttled by account) should return 401, got ' +
      JSON.stringify(statuses),
  );

  // Targeted brute force on one account must still hit its cross-request account bucket,
  // even when the caller rotates source IPs and X-Forwarded-For headers.
  const targeted = [];
  for (let i = 0; i < 31; i++) {
    const response = await attempt('PX99999999', i, '203.0.113.' + i);
    targeted.push(response.status);
    await response.arrayBuffer();
  }
  assert.deepEqual(targeted.slice(0, 30), Array(30).fill(401));
  assert.equal(targeted[30], 429);
});

test('failed native logins never commit workspace snapshots or bump workspace revision', async () => {
  const { values, post, attempt, revision, snapshotInserts } = await entryFixture();
  const setup = await post('/api/web/setup', {
    studentId: 'PZ12345678',
    name: '测试部长',
    position: '部长',
    password: 'Minister-pass-123',
    passwordConfirm: 'Minister-pass-123',
    setupCode: values.SETUP_CODE,
  });
  const setupText = await setup.text();
  assert.equal(setup.status, 200, setupText);

  const warm = await attempt('PZ99999998', 0);
  await warm.arrayBuffer();
  const baseRevision = revision();
  const baseSnapshotInserts = snapshotInserts();

  const sprayed = [];
  for (let i = 1; i <= 20; i++) {
    const response = await attempt('PZ' + String(i).padStart(8, '0'), i, '203.0.113.' + i);
    sprayed.push(response.status);
    await response.arrayBuffer();
  }
  assert.deepEqual(sprayed, Array(20).fill(401));
  assert.equal(
    snapshotInserts(),
    baseSnapshotInserts,
    'unknown-account spray must not insert snapshots',
  );
  assert.equal(revision(), baseRevision, 'unknown-account spray must not advance revision');

  const targeted = [];
  for (let i = 0; i < 31; i++) {
    const response = await attempt('PZ12345678', 100 + i, '203.0.113.' + (100 + i));
    targeted.push(response.status);
    await response.arrayBuffer();
  }
  // Setup already consumed one slot in this account's shared 30/min bucket.
  assert.deepEqual(targeted.slice(0, 29), Array(29).fill(401));
  assert.deepEqual(targeted.slice(29), [429, 429]);
  assert.equal(
    snapshotInserts(),
    baseSnapshotInserts,
    'failed logins for a real account must not insert snapshots',
  );
  assert.equal(
    revision(),
    baseRevision,
    'failed logins for a real account must not advance revision',
  );
});
