import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { createBrowserRelay } from '../functions/native/browser-relay.mjs';
import { withNativeContext } from '../functions/native/context.mjs';
import * as fs from '../functions/native/fs.mjs';
import { collectNativeGarbage } from '../functions/native/garbage.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import {
  attachStagedUploads,
  createNativeTransferRoutes,
  prepareNativeDownload,
} from '../functions/native/transfers.mjs';
import { relayBrowserModel } from '../web/browser-model.js';
import { createNativeTestClient } from './native-test-client.mjs';

function relayContext(client) {
  const objects = new Map();
  let next = 0;
  return {
    supabase: client,
    blobs: {
      chunkBytes: 16,
      async put(bytes) {
        const key = 'blob-' + next++;
        objects.set(key, Buffer.from(bytes));
        return { key, size: bytes.length, bytes: Buffer.from(bytes) };
      },
      async get(chunk) {
        return objects.get(chunk.key);
      },
      async remove(keys) {
        for (const key of keys) objects.delete(key);
      },
    },
    async suspend() {},
    async resume() {},
  };
}

async function startRelay(relay, options = {}) {
  const controller = new AbortController();
  let resolveEvent;
  const eventPromise = new Promise((resolve) => {
    resolveEvent = resolve;
  });
  const pending = relay.request({
    userId: 'owner',
    payload: {},
    signal: controller.signal,
    emit: (value) => resolveEvent(value),
    ...options,
  });
  pending.catch(() => {});
  const event = await eventPromise;
  return { controller, event, pending, requestId: event.requestId };
}

function trackedDatabase() {
  const raw = new DatabaseSync(':memory:');
  const calls = [];
  const db = {
    version: 0,
    calls,
    exec(sql) {
      calls.push({ kind: 'exec', sql });
      raw.exec(sql);
      db.version++;
    },
    prepare(sql) {
      const statement = raw.prepare(sql);
      return {
        get: (...args) => statement.get(...args),
        all: (...args) => statement.all(...args),
        run: (...args) => {
          calls.push({ kind: 'run', sql });
          const result = statement.run(...args);
          db.version++;
          return result;
        },
      };
    },
    close: () => raw.close(),
  };
  return db;
}

function memoryBlobs() {
  const objects = new Map();
  let next = 0;
  return {
    objects,
    chunkBytes: 1024 * 1024,
    async put(bytes) {
      const key = 'blob-' + next++;
      objects.set(key, Buffer.from(bytes));
      return { key, size: bytes.length };
    },
    async get(chunk) {
      const bytes = objects.get(chunk.key);
      if (!bytes) throw Error('missing blob ' + chunk.key);
      return bytes;
    },
  };
}

function jsonRequest(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const req = Readable.from([payload]);
  req.headers = { 'content-length': String(payload.length) };
  return req;
}

test('native relay records a failed sentinel after an unacknowledged chunk without deadlocking the reader', async () => {
  let failHead = false;
  const client = createNativeTestClient({
    beforeOperation({ table, operation }) {
      return failHead && table === 'publicity_native_relays' && operation === 'update'
        ? { code: 'rate_limited' }
        : null;
    },
  });
  await withNativeContext(relayContext(client), async () => {
    const relay = createBrowserRelay();
    const { controller, pending, requestId } = await startRelay(relay);
    try {
      assert.deepEqual(
        await relay.receive('owner', requestId, {
          sequence: 0,
          status: 200,
          contentType: 'text/event-stream',
        }),
        { ok: true },
      );
      const response = await pending;
      failHead = true;
      await assert.rejects(
        relay.receive('owner', requestId, { sequence: 1, chunk: 'first' }),
        (error) => error.status === 503,
      );
      failHead = false;
      const head = () => client.tables.get('publicity_native_relays').get(requestId);
      assert.equal(head().sequence, 1);
      assert.equal(head().error, null);
      assert.ok(client.tables.get('publicity_native_relay_events').has(requestId + ':1'));
      const sentinel = { sequence: 1, failed: true, reason: 'image' };
      assert.deepEqual(await relay.receive('owner', requestId, sentinel), { ok: true });
      assert.equal(head().sequence, 2);
      assert.equal(head().started, true);
      assert.equal(head().status, 200);
      assert.equal(head().content_type, 'text/event-stream');
      assert.equal(head().bytes, 0);
      assert.equal(head().done, true);
      assert.equal(head().error, '本机图片附件无法读取，请重新添加附件后发送');
      assert.deepEqual(await relay.receive('owner', requestId, sentinel), { ok: true });
      await assert.rejects(
        response.body.getReader().read(),
        (error) => error.status === 502 && /重新添加附件/.test(error.message),
      );
    } finally {
      controller.abort();
    }
  });
});

test('native relay records a failure before response headers without starting the stream', async () => {
  const client = createNativeTestClient();
  await withNativeContext(relayContext(client), async () => {
    const relay = createBrowserRelay();
    const requestId = '22222222-2222-4222-8222-222222222222';
    await client.from('publicity_native_relays').insert({
      id: requestId,
      user_id: 'owner',
      sequence: 0,
      bytes: 0,
      started: false,
      done: false,
      error: null,
      status: null,
      content_type: null,
      images: [],
      expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    assert.deepEqual(await relay.receive('owner', requestId, { sequence: 0, failed: true }), {
      ok: true,
    });
    const head = client.tables.get('publicity_native_relays').get(requestId);
    assert.equal(head.sequence, 1);
    assert.equal(head.started, false);
    assert.equal(head.status, 502);
    assert.equal(head.content_type, 'text/plain');
    assert.equal(head.done, true);
    assert.equal(head.bytes, 0);
    assert.match(head.error, /本机直连失败/);
    assert.equal(client.tables.get('publicity_native_relay_events')?.size || 0, 0);
  });
});

test('native relay reader fails with 502 when the model connection fails before headers', async () => {
  const client = createNativeTestClient();
  await withNativeContext(relayContext(client), async () => {
    const relay = createBrowserRelay();
    const { controller, pending, requestId } = await startRelay(relay);
    try {
      assert.deepEqual(await relay.receive('owner', requestId, { sequence: 0, failed: true }), {
        ok: true,
      });
      await assert.rejects(
        pending,
        (error) => error.status === 502 && /本机直连失败/.test(error.message),
      );
      assert.equal(client.tables.get('publicity_native_relays').size, 0);
    } finally {
      controller.abort();
    }
  });
});

test('native relay still deduplicates stored fragments and streams to done', async () => {
  const client = createNativeTestClient();
  await withNativeContext(relayContext(client), async () => {
    const relay = createBrowserRelay();
    const { controller, pending, requestId } = await startRelay(relay);
    try {
      assert.deepEqual(
        await relay.receive('owner', requestId, {
          sequence: 0,
          status: 200,
          contentType: 'text/event-stream',
        }),
        { ok: true },
      );
      const response = await pending;
      const first = { sequence: 1, chunk: 'first' };
      assert.deepEqual(await relay.receive('owner', requestId, first), { ok: true });
      assert.deepEqual(await relay.receive('owner', requestId, first), { ok: true });
      await assert.rejects(relay.receive('owner', requestId, { sequence: 1, chunk: 'changed' }), {
        status: 409,
      });
      assert.deepEqual(
        await relay.receive('owner', requestId, { sequence: 2, chunk: 'second', done: true }),
        { ok: true },
      );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      assert.equal(text, 'firstsecond');
      await assert.rejects(relay.receive('owner', requestId, { sequence: 3, chunk: 'late' }), {
        status: 404,
      });
    } finally {
      controller.abort();
    }
  });
});

test('native relay cleanup deletes events before the head and retries before removing the head', async () => {
  let failEventsOnce = true;
  const log = [];
  const client = createNativeTestClient({
    beforeOperation({ table, operation }) {
      if (operation === 'delete') {
        log.push(table);
        if (failEventsOnce && table === 'publicity_native_relay_events') {
          failEventsOnce = false;
          return { code: 'rate_limited' };
        }
      }
      return null;
    },
  });
  await withNativeContext(relayContext(client), async () => {
    const relay = createBrowserRelay();
    const { controller, pending, requestId } = await startRelay(relay);
    try {
      assert.deepEqual(
        await relay.receive('owner', requestId, {
          sequence: 0,
          status: 200,
          contentType: 'application/json',
          chunk: '{}',
          done: true,
        }),
        { ok: true },
      );
      const response = await pending;
      assert.equal(await response.text(), '{}');
      assert.deepEqual(log, [
        'publicity_native_relay_events',
        'publicity_native_relay_events',
        'publicity_native_relays',
      ]);
      assert.equal(client.tables.get('publicity_native_relay_events').size, 0);
      assert.equal(client.tables.get('publicity_native_relays').size, 0);
    } finally {
      controller.abort();
    }
  });
});

test('native relay cleanup stays non-fatal and keeps the head for later garbage collection', async () => {
  const client = createNativeTestClient({
    beforeOperation({ table, operation }) {
      return operation === 'delete' && table === 'publicity_native_relay_events'
        ? { code: 'rate_limited' }
        : null;
    },
  });
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(' '));
  try {
    await withNativeContext(relayContext(client), async () => {
      const relay = createBrowserRelay();
      const { controller, pending, requestId } = await startRelay(relay);
      try {
        assert.deepEqual(
          await relay.receive('owner', requestId, {
            sequence: 0,
            status: 200,
            contentType: 'application/json',
            chunk: '{}',
            done: true,
          }),
          { ok: true },
        );
        const response = await pending;
        assert.equal(await response.text(), '{}');
        assert.ok(logged.some((line) => line.includes('Relay cleanup deferred')));
        assert.equal(client.tables.get('publicity_native_relays').size, 1);
        assert.equal(client.tables.get('publicity_native_relay_events').size, 1);
      } finally {
        controller.abort();
      }
    });
  } finally {
    console.error = originalError;
  }
});

test('expired relay garbage collection removes events before the head and keeps the head on events failure', async () => {
  let failEvents = true;
  const log = [];
  const client = createNativeTestClient({
    beforeOperation({ table, operation }) {
      if (operation === 'delete') log.push(table);
      if (failEvents && table === 'publicity_native_relay_events' && operation === 'delete')
        return { code: 'rate_limited' };
      return null;
    },
  });
  const expired = new Date(Date.now() - 60000).toISOString();
  await client.from('publicity_native_relays').insert({
    id: 'relay-1',
    user_id: 'u',
    sequence: 0,
    bytes: 0,
    started: false,
    done: false,
    error: null,
    status: null,
    content_type: null,
    images: [],
    expires_at: expired,
  });
  await client.from('publicity_native_relay_events').insert({
    id: 'relay-1:0',
    relay_id: 'relay-1',
    sequence: 0,
    data: 'x',
    created_at: expired,
  });
  const db = new DatabaseSync(':memory:');
  const context = {
    db,
    supabase: client,
    blobs: { async remove() {} },
    files: new Map(),
  };
  try {
    await assert.rejects(
      withNativeContext(context, () => collectNativeGarbage()),
      /expired relay events/i,
    );
    assert.ok(client.tables.get('publicity_native_relays').has('relay-1'));
    assert.ok(client.tables.get('publicity_native_relay_events').has('relay-1:0'));
    assert.ok(!log.includes('publicity_native_relays'));
    failEvents = false;
    log.length = 0;
    await withNativeContext(context, () => collectNativeGarbage());
    assert.deepEqual(log, ['publicity_native_relay_events', 'publicity_native_relays']);
    assert.equal(client.tables.get('publicity_native_relays').size, 0);
    assert.equal(client.tables.get('publicity_native_relay_events').size, 0);
  } finally {
    db.close();
  }
});

test('native transfer GET chunk downloads stay read-only while uploads and downloads still work', async () => {
  const db = trackedDatabase();
  const blobs = memoryBlobs();
  const user = { id: 'member-1', access_role: 'staff' };
  const route = createNativeTransferRoutes();
  const context = { db, blobs, user, files: new Map(), directories: new Set(['/']) };
  await withNativeContext(context, async () => {
    const pdf = Buffer.from('%PDF-1.4 native transfer fixture');
    const created = await route({
      path: '/api/native/uploads',
      method: 'POST',
      req: jsonRequest({ name: 'note.pdf', type: 'application/pdf', size: pdf.length }),
      user,
    });
    assert.match(created.id, /^[a-f0-9-]{36}$/i);
    assert.ok(db.version > 0);
    assert.deepEqual(
      await route({
        path: '/api/native/uploads/' + created.id,
        method: 'POST',
        req: jsonRequest({ offset: 0, data: pdf.toString('base64') }),
        user,
      }),
      { ok: true, offset: pdf.length },
    );
    assert.deepEqual(
      await route({
        path: '/api/native/uploads/' + created.id + '/complete',
        method: 'POST',
        req: jsonRequest({}),
        user,
      }),
      { id: created.id, size: pdf.length },
    );
    const parsed = { files: [] };
    await attachStagedUploads(
      { headers: { 'x-publicity-upload-ids': JSON.stringify([created.id]) } },
      parsed,
    );
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0].name, 'note.pdf');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM native_uploads').get().count, 0);
    assert.ok(
      [...context.files.keys()].some((file) => file.startsWith('/workspace/uploads/.pending/')),
    );
    const downloadBytes = Buffer.from('native download payload');
    const prepared = await prepareNativeDownload(
      { headers: { 'x-publicity-download': 'chunks' } },
      { __binary: downloadBytes, filename: 'out.bin', mime: 'application/octet-stream' },
    );
    const info = prepared.nativeDownload;
    assert.equal(info.size, downloadBytes.length);
    assert.equal(info.parts, 1);
    const version = db.version;
    const calls = db.calls.length;
    const part = await route({
      path: '/api/native/downloads/' + info.id + '/0',
      method: 'GET',
      req: { headers: {} },
      user,
    });
    assert.deepEqual(part.__binary, downloadBytes);
    assert.equal(part.mime, 'application/octet-stream');
    assert.equal(db.version, version);
    assert.deepEqual(db.calls.slice(calls), []);
    await assert.rejects(
      route({
        path: '/api/native/downloads/' + info.id + '/0',
        method: 'GET',
        req: { headers: {} },
        user: { ...user, access_role: 'minister' },
      }),
      (error) => error.status === 409,
    );
    assert.equal(db.version, version);
    assert.deepEqual(
      await route({
        path: '/api/native/downloads/' + info.id,
        method: 'DELETE',
        req: { headers: {} },
        user,
      }),
      { ok: true },
    );
    assert.ok(db.version > version);
    await assert.rejects(
      route({
        path: '/api/native/downloads/' + info.id + '/0',
        method: 'GET',
        req: { headers: {} },
        user,
      }),
      (error) => error.status === 404,
    );
  });
  db.close();
});

test('native transfer unknown GET paths and missing download tables avoid database writes', async () => {
  const db = trackedDatabase();
  const blobs = memoryBlobs();
  const user = { id: 'member-1', access_role: 'staff' };
  const route = createNativeTransferRoutes();
  const context = { db, blobs, user, files: new Map(), directories: new Set(['/']) };
  try {
    await withNativeContext(context, async () => {
      await assert.rejects(
        route({ path: '/api/native/unknown', method: 'GET', req: { headers: {} }, user }),
        (error) => error.status === 404,
      );
      await assert.rejects(
        route({
          path: '/api/native/downloads/11111111-1111-4111-8111-111111111111/0',
          method: 'GET',
          req: { headers: {} },
          user,
        }),
        (error) => error.status === 404,
      );
      await assert.rejects(
        route({
          path: '/api/native/downloads/11111111-1111-4111-8111-111111111111',
          method: 'GET',
          req: { headers: {} },
          user,
        }),
        (error) => error.status === 404,
      );
      assert.equal(db.version, 0);
      assert.deepEqual(db.calls, []);
    });
  } finally {
    db.close();
  }
});

test('failed platform file writes discard partial files and restore the previous manifest entry', async () => {
  const objects = new Map();
  let puts = 0;
  let failAfter = Infinity;
  const blobs = {
    chunkBytes: 8,
    async put(bytes) {
      if (puts >= failAfter) throw Error('storage down');
      puts++;
      const key = 'blob-' + puts;
      objects.set(key, Buffer.from(bytes));
      return { key, size: bytes.length };
    },
    async get(chunk) {
      return objects.get(chunk.key);
    },
  };
  await withNativeContext({ blobs }, async () => {
    fs.mkdirSync('/workspace/uploads', { recursive: true });
    await fs.writeFile('/workspace/uploads/existing.bin', Buffer.from('keep'));
    const before = fs.fileManifest();
    assert.equal(before['/workspace/uploads/existing.bin'].size, 4);
    failAfter = puts + 1;
    await assert.rejects(
      fs.writeFile('/workspace/uploads/existing.bin', Buffer.alloc(20, 7), { flag: 'w' }),
      /storage down/,
    );
    assert.equal(await fs.readFile('/workspace/uploads/existing.bin', 'utf8'), 'keep');
    assert.deepEqual(fs.fileManifest(), before);

    failAfter = puts + 1;
    await assert.rejects(
      fs.writeFile('/workspace/uploads/fresh.bin', Buffer.alloc(20, 9)),
      /storage down/,
    );
    assert.equal(fs.existsSync('/workspace/uploads/fresh.bin'), false);
    assert.deepEqual(fs.fileManifest(), before);
  });
});

test('failed platform file close flush leaves no manifest entry', async () => {
  const context = {
    blobs: {
      chunkBytes: 8,
      async put() {
        throw Error('storage down');
      },
      async get() {
        return Buffer.alloc(0);
      },
    },
  };
  await withNativeContext(context, async () => {
    await assert.rejects(
      fs.writeFile('/workspace/uploads/tiny.bin', Buffer.from('tiny')),
      /storage down/,
    );
    assert.equal(context.files.has('/workspace/uploads/tiny.bin'), false);
    assert.deepEqual(fs.fileManifest(), {});
    const handle = await fs.open('/workspace/uploads/direct.bin', 'wx');
    await handle.write(Buffer.from('abc'));
    await assert.rejects(handle.close(), /storage down/);
    assert.equal(context.files.has('/workspace/uploads/direct.bin'), false);
    assert.deepEqual(fs.fileManifest(), {});
  });
});

test('files-only commit preserves the storage-backed snapshot codec', async () => {
  const client = createNativeTestClient();
  const bytes = Buffer.from('storage-backed workspace');
  const packed = gzipSync(bytes);
  const snapshotId = '11111111-1111-4111-8111-111111111111';
  const key = `native-import/${snapshotId}.gz`;
  client.storage = {
    from: () => ({
      download: async (requested) =>
        requested === key
          ? { data: new Blob([packed]), error: null }
          : { data: null, error: { code: 'not_found' } },
    }),
  };
  const store = createPlatformStore(client);
  await store.initialize();
  client.from('publicity_native_snapshots');
  const headRow = client.tables.get('publicity_native_workspaces').get('main');
  Object.assign(headRow, {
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
  const lease = await store.acquire();
  try {
    await lease.commit(bytes, { '/workspace/uploads/a.txt': { size: 1, chunks: [] } });
  } finally {
    await lease.release();
  }
  const head = await store.readHead();
  assert.equal(head.snapshot_codec, 'object-gzip-v1');
  assert.equal(head.snapshot_id, snapshotId);
  assert.deepEqual(head.files, { '/workspace/uploads/a.txt': { size: 1, chunks: [] } });
  assert.deepEqual(await store.readDatabase(head), bytes);
});

test('browser model relay retries the failed sentinel with the same unacknowledged sequence', async () => {
  const calls = [];
  const sse = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n';
  let sentinelFailures = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith('https://campus-model.example.test/'))
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (target.startsWith('/api/assistant/browser-response/')) {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.failed !== true) {
        if (body.sequence === 0) return Response.json({ ok: true });
        return Response.json({ error: '本机响应顺序有误' }, { status: 400 });
      }
      if (!sentinelFailures) {
        sentinelFailures = 1;
        return Response.json({ error: '平台模型响应邮箱暂不可用' }, { status: 503 });
      }
      return Response.json({ ok: true });
    }
    throw Error('unexpected fetch ' + target);
  };
  try {
    await relayBrowserModel(
      { requestId: '11111111-1111-4111-8111-111111111111', payload: { messages: [] } },
      { baseUrl: 'https://campus-model.example.test/v1', apiKey: 'k', model: 'm' },
      new AbortController().signal,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, [
    { sequence: 0, status: 200, contentType: 'text/event-stream' },
    { sequence: 1, chunk: sse },
    { sequence: 1, failed: true },
    { sequence: 1, failed: true },
  ]);
});

test('browser model relay maps image attachment failures to the image reason', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith('/api/assistant/browser-response/')) {
      calls.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
    throw Error('unexpected fetch ' + target);
  };
  try {
    await relayBrowserModel(
      {
        requestId: '11111111-1111-4111-8111-111111111111',
        payload: {
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: 'assistant-upload:0' } }],
            },
          ],
        },
      },
      { baseUrl: 'https://campus-model.example.test/v1', apiKey: 'k', model: 'm' },
      new AbortController().signal,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, [{ sequence: 0, failed: true, reason: 'image' }]);
});

test('browser model relay reports an oversized model response to the relay', async () => {
  const calls = [];
  const oversized = new Uint8Array(2 * 1024 * 1024 + 1024);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith('https://campus-model.example.test/'))
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(oversized);
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    if (target.startsWith('/api/assistant/browser-response/')) {
      calls.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
    throw Error('unexpected fetch ' + target);
  };
  try {
    await relayBrowserModel(
      { requestId: '11111111-1111-4111-8111-111111111111', payload: { messages: [] } },
      { baseUrl: 'https://campus-model.example.test/v1', apiKey: 'k', model: 'm' },
      new AbortController().signal,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, [
    { sequence: 0, status: 200, contentType: 'text/event-stream' },
    { sequence: 1, failed: true, reason: 'too-large' },
  ]);
});
