import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileNative } from '../scripts/native-compiler.mjs';
import { createNativeTestClient } from './native-test-client.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { nativeTestAssetBlobs } from '../scripts/native-test-workspace.mjs';
import { withNativeContext } from '../functions/native/context.mjs';
import * as nativeGuardrails from '../functions/native/guardrails.mjs';
import { createMaterialIndexJobs } from '../functions/native/jobs.mjs';

let compiled;
async function runtime() {
  compiled ??= (async () => {
    await compileNative({
      entryPoints: ['functions/native/runtime.mjs'],
      outfile: '.audit/native-sites-20261016/lease-runtime-test.mjs',
    });
    return import(
      pathToFileURL(resolve('.audit/native-sites-20261016/lease-runtime-test.mjs')).href
    );
  })();
  return compiled;
}

function fixture(createNativeHandler, { appOptions, beforeOperation, reuseHandler = false } = {}) {
  const client = createNativeTestClient({ beforeOperation });
  const chunks = new Map();
  let next = 0;
  const blobs = {
    ...nativeTestAssetBlobs(),
    chunkBytes: 4 * 1024 * 1024,
    async put(bytes) {
      const key = String(next++);
      chunks.set(key, Buffer.from(bytes));
      return { key, size: bytes.length };
    },
    async get(chunk) {
      return chunks.get(chunk.key);
    },
  };
  const persistent = reuseHandler
    ? createNativeHandler({
        bindings: () => ({ supabase: client, blobs }),
        appOptions: { demo: true, releaseVersion: 'native-test', releasedAt: '', ...appOptions },
      })
    : null;
  const raw = async (path, cookie, method = 'GET', data, extraHeaders = {}) => {
    const handler =
      persistent ??
      createNativeHandler({
        bindings: () => ({ supabase: client, blobs }),
        appOptions: { demo: true, releaseVersion: 'native-test', releasedAt: '', ...appOptions },
      });
    const multipart = data instanceof FormData;
    return handler(
      new Request('http://127.0.0.1' + path, {
        method,
        headers: {
          ...(multipart ? {} : { 'content-type': 'application/json' }),
          origin: 'http://127.0.0.1',
          ...(cookie ? { cookie } : {}),
          ...extraHeaders,
        },
        ...(data === undefined ? {} : { body: multipart ? data : JSON.stringify(data) }),
      }),
      { remoteAddr: { hostname: '127.0.0.1' } },
    );
  };
  const call = async (...args) => {
    const response = await raw(...args);
    return {
      response,
      status: response.status,
      data: response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer()),
      cookie: response.headers.getSetCookie()[0]?.split(';')[0],
    };
  };
  return { client, call, raw };
}

async function snapshotCounts(client) {
  const store = createPlatformStore(client);
  const head = await store.readHead();
  const bytes = await store.readDatabase(head);
  const file = join(mkdtempSync(join(tmpdir(), 'native-lease-snapshot-')), 'database.sqlite');
  writeFileSync(file, bytes);
  const database = new DatabaseSync(file);
  try {
    return {
      reservations: database
        .prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations')
        .get().n,
      inflight: database.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n,
      assistantMessages: database
        .prepare("SELECT COUNT(*) AS n FROM assistant_messages WHERE role='assistant'")
        .get().n,
      lease: head.lease_token,
    };
  } finally {
    database.close();
  }
}

test('fast server streaming releases the workspace lease while model chunks arrive', async () => {
  const { createNativeHandler } = await runtime();
  let stopped = false;
  let produced = 0;
  const encoder = new TextEncoder();
  let firstDelta;
  const sawDelta = new Promise((resolve) => (firstDelta = resolve));
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              if (stopped) {
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
                return;
              }
              produced++;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: '片' } }] })}\n\n`,
                ),
              );
              await new Promise((resolve) => setTimeout(resolve, 10));
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请总结我本学期的工作',
    stream: true,
  });
  assert.equal(response.status, 200);
  const events = [];
  const decoder = new TextDecoder();
  let buffer = '';
  let deltaSeen = false;
  const pump = (async () => {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        events.push(event);
        if (!deltaSeen && event.type === 'delta' && event.content) {
          deltaSeen = true;
          firstDelta();
        }
      }
    }
  })();
  await sawDelta;
  await new Promise((resolve) => setTimeout(resolve, 250));
  const leaseDuringStream = client.tables
    .get('publicity_native_workspaces')
    .get('main').lease_token;
  let created = null;
  try {
    if (!leaseDuringStream) {
      created = await call('/api/tasks', minister.cookie, 'POST', {
        title: '流式回答期间的并发任务',
        description: '验证写租约没有被流式回答长期占用',
        deadline: new Date(Date.now() + 86400000).toISOString(),
        slots: [{ name: '文案', capacity: 1, hours: 1 }],
      });
    }
  } finally {
    stopped = true;
    await pump;
  }
  assert.ok(produced > 2, 'stream should have produced multiple fast chunks');
  assert.equal(leaseDuringStream, null, 'fast streaming must not hold the workspace lease');
  assert.equal(created?.status, 200, JSON.stringify(created?.data));
  const done = events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(events.slice(-3)));
  assert.match(done.answer, /^片+$/);
  const counts = await snapshotCounts(client);
  assert.equal(counts.lease, null);
  assert.equal(counts.reservations, 0);
  assert.equal(counts.inflight, 0);
  assert.equal(counts.assistantMessages, 1);
});

test('guardrail release survives a resume failure and is persisted after recovery', async () => {
  const { createNativeHandler } = await runtime();
  const encoder = new TextEncoder();
  let failAcquireCount = 0;
  let first = true;
  const gate = Promise.withResolvers();
  let firstDelta;
  const sawDelta = new Promise((resolve) => (firstDelta = resolve));
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              if (first) {
                first = false;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: '第一段' } }] })}\n\n`,
                  ),
                );
                return;
              }
              await gate.promise;
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    },
    beforeOperation({ table, operation, values }) {
      if (
        failAcquireCount > 0 &&
        table === 'publicity_native_workspaces' &&
        operation === 'update' &&
        values?.lease_token
      ) {
        failAcquireCount--;
        return { message: 'temporary platform outage' };
      }
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请帮我写一段宣传文字',
    stream: true,
  });
  assert.equal(response.status, 200);
  const decoder = new TextDecoder();
  let deltaSeen = false;
  let pumpFailure = null;
  const pump = (async () => {
    try {
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (!deltaSeen && event.type === 'delta' && event.content) {
            deltaSeen = true;
            firstDelta();
          }
        }
      }
    } catch (error) {
      pumpFailure = error;
    }
  })();
  await sawDelta;
  await new Promise((resolve) => setTimeout(resolve, 250));
  failAcquireCount = 2;
  gate.resolve();
  await pump;
  assert.equal(pumpFailure === null || pumpFailure.name !== 'AbortError', true);
  const deadline = Date.now() + 5000;
  let counts;
  while (Date.now() < deadline) {
    counts = await snapshotCounts(client);
    if (counts.reservations === 0 && counts.inflight === 0 && counts.lease === null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(counts.lease, null);
  assert.equal(counts.reservations, 0, 'reservation must not remain locked for 30 minutes');
  assert.equal(counts.inflight, 0, 'inflight row must be released');
  assert.equal(failAcquireCount, 0, 'both resume attempts should have been exercised');
});

test('guardrail snapshots are read-only and deferred releases apply after resume', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const context = { db, leaseHeld: true };
    await withNativeContext(context, async () => {
      const before = db.version;
      const guardrails = nativeGuardrails.createAssistantGuardrails({
        sharedUsageForToday: () => ({ totalTokens: 0 }),
        toolDefinitions: [],
        dailyTokenLimit: 10000000,
      });
      assert.deepEqual(guardrails.sharedBudgetSnapshot(), {
        reservedTokens: 0,
        unlimitedInFlight: false,
        unlimitedStartedAt: null,
      });
      assert.equal(guardrails.hasInflight('user-1'), false);
      assert.equal(db.version, before, 'read-only guardrail queries must not dirty the database');
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'native_assistant_%'",
          )
          .get().n,
        0,
      );
      guardrails.acquireInflight('user-1', 'conversation-a');
      const reservation = guardrails.reserveSharedBudget([], 1000, false);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n, 1);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations').get().n,
        1,
      );
      context.leaseHeld = false;
      guardrails.releaseSharedBudget(reservation);
      guardrails.releaseInflight('user-1', 'conversation-a');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n, 1);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations').get().n,
        1,
      );
      assert.equal(nativeGuardrails.applyPendingGuardrails(db, context), true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n, 0);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations').get().n,
        0,
      );
    });
  } finally {
    db.close();
  }
});

test('inflight renewals during a suspended provider wait replay after resume', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const db = new DatabaseSync(':memory:');
  try {
    const context = { db, leaseHeld: true };
    await withNativeContext(context, async () => {
      const guardrails = nativeGuardrails.createAssistantGuardrails({
        sharedUsageForToday: () => ({ totalTokens: 0 }),
        toolDefinitions: [],
        dailyTokenLimit: 10000000,
      });
      guardrails.acquireInflight('user-1', 'conversation-a');
      const initial = db
        .prepare('SELECT expires_at FROM native_assistant_inflight WHERE user_id=?')
        .get('user-1').expires_at;
      context.leaseHeld = false;
      t.mock.timers.tick(30000);
      assert.equal(
        db.prepare('SELECT expires_at FROM native_assistant_inflight WHERE user_id=?').get('user-1')
          .expires_at,
        initial,
        'suspended requests must not mutate the in-memory database directly',
      );
      assert.equal(nativeGuardrails.applyPendingGuardrails(db, context), true);
      assert.ok(
        db.prepare('SELECT expires_at FROM native_assistant_inflight WHERE user_id=?').get('user-1')
          .expires_at > initial,
      );
      guardrails.releaseInflight('user-1', 'conversation-a');
      assert.equal(nativeGuardrails.applyPendingGuardrails(db, context), true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n, 0);
    });
  } finally {
    db.close();
  }
});

test('a failed background material index job does not reject request job tracking', async () => {
  const context = { jobs: new Set() };
  await withNativeContext(context, async () => {
    const jobs = createMaterialIndexJobs(
      {
        all() {
          throw Error('synthetic index failure');
        },
      },
      '/tmp',
    );
    const failed = jobs.run(null, true);
    const tracked = [...context.jobs];
    assert.equal(tracked.length, 1);
    await assert.rejects(failed, /synthetic index failure/);
    await assert.doesNotReject(Promise.all(tracked));
  });
});

test('admin metrics and operations GET requests stay read-only', async () => {
  const { createNativeHandler } = await runtime();
  const operations = [];
  let recording = false;
  const { call } = fixture(createNativeHandler, {
    reuseHandler: true,
    beforeOperation: ({ table, operation }) => {
      if (recording) operations.push(`${table}:${operation}`);
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(minister.status, 200);
  recording = true;
  const metrics = await call('/api/admin/metrics', minister.cookie);
  assert.equal(metrics.status, 200, JSON.stringify(metrics.data));
  const overview = await call('/api/admin/operations', minister.cookie);
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(metrics.data.assistant.reservedTokens, 0);
  const workspaceWrites = operations.filter(
    (entry) => entry.startsWith('publicity_native_workspaces:') && !entry.endsWith(':select'),
  );
  const snapshotWrites = operations.filter(
    (entry) => entry.startsWith('publicity_native_snapshots:') && !entry.endsWith(':select'),
  );
  assert.deepEqual(workspaceWrites, [], JSON.stringify(operations));
  assert.deepEqual(snapshotWrites, [], JSON.stringify(operations));
});
