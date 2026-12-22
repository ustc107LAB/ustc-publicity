import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileNative } from '../scripts/native-compiler.mjs';
import { createNativeTestClient } from './native-test-client.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { nativeTestAssetBlobs } from '../scripts/native-test-workspace.mjs';

let compiled;
async function runtime() {
  compiled ??= (async () => {
    await compileNative({
      entryPoints: ['functions/native/runtime.mjs'],
      outfile: '.audit/native-sites-20261016/runtime-test.mjs',
    });
    return import(pathToFileURL(resolve('.audit/native-sites-20261016/runtime-test.mjs')).href);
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
  // A new handler per request exercises cold instances sharing only platform data.
  // `reuseHandler` keeps the isolate-scoped read cache alive for rate-limit tests.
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

test('native cold Functions persist original sessions, tasks, attachments and complete backups', async () => {
  const { createNativeHandler } = await runtime();
  const { call, client } = fixture(createNativeHandler);
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  assert.equal(minister.status, 200);
  assert.equal(member.status, 200);
  const created = await call('/api/tasks', minister.cookie, 'POST', {
    title: '持久任务',
    description: '独立实例往返',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 2 }],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const task = (await call('/api/tasks/' + created.data.id, member.cookie)).data;
  const claimed = await call(
    '/api/slots/' + task.slots[0].id + '/claim',
    member.cookie,
    'POST',
    {},
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  const submitted = await call(
    '/api/claims/' + claimed.data.id + '/submit',
    member.cookie,
    'POST',
    {
      note: '完整交付',
      link: '',
      hours: 2,
      attachments: [{ name: 'preview.png', type: 'image/png', data: image.toString('base64') }],
    },
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  const detail = (await call('/api/tasks/' + task.id, minister.cookie)).data;
  const attachmentId = detail.slots[0].claims[0].submissions[0].attachments[0].id;
  assert.deepEqual((await call('/api/attachments/' + attachmentId, member.cookie)).data, image);
  const backup = await call('/api/admin/backups/latest', minister.cookie);
  assert.equal(backup.status, 200);
  assert.equal(backup.response.headers.get('content-type'), 'application/zip');
  assert.ok(backup.data.length > 1000);
  const store = createPlatformStore(client),
    head = await store.readHead();
  assert.equal(head.lease_token, null);
  assert.ok((await store.readDatabase(head)).length > 100000);
  assert.equal(Object.keys(head.files).length, 1);
});

test('read-only page bursts share one workspace snapshot and never take a write lease', async () => {
  const { createNativeHandler } = await runtime();
  const operations = [];
  const { call } = fixture(createNativeHandler, {
    reuseHandler: true,
    beforeOperation: ({ table, operation }) => {
      operations.push({ table, operation });
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(minister.status, 200);
  operations.length = 0;
  for (let index = 0; index < 8; index++) {
    assert.equal((await call('/api/tasks/dashboard', minister.cookie)).status, 200);
    assert.equal((await call('/api/notifications/summary', minister.cookie)).status, 200);
  }
  const workspace = operations.filter(({ table }) => table === 'publicity_native_workspaces');
  assert.deepEqual(
    workspace.filter(({ operation }) => operation !== 'select'),
    [],
    JSON.stringify(operations),
  );
  assert.ok(workspace.length <= 4, JSON.stringify(workspace));
  assert.ok(
    operations.filter(
      ({ table, operation }) => table === 'publicity_native_snapshots' && operation !== 'select',
    ).length === 0,
    JSON.stringify(operations),
  );
});

test('streaming answer releases its in-flight guard in the committed snapshot', async () => {
  const { createNativeHandler } = await runtime();
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () =>
        Response.json({ choices: [{ message: { content: '已释放并发占用' } }] }),
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const response = await raw('/api/assistant/chat', minister.cookie, 'POST', {
    question: '请写一句宣传语',
    stream: true,
  });
  assert.equal(response.status, 200);
  const events = (await response.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events));
  const store = createPlatformStore(client);
  const head = await store.readHead();
  const file = join(mkdtempSync(join(tmpdir(), 'native-snapshot-')), 'database.sqlite');
  writeFileSync(file, await store.readDatabase(head));
  const database = new DatabaseSync(file);
  try {
    assert.equal(
      database.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n,
      0,
    );
    assert.equal(
      database.prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations').get().n,
      0,
    );
  } finally {
    database.close();
  }
});

test('native browser model callbacks cross Function instances without any server provider fetch', async () => {
  const { createNativeHandler } = await runtime();
  let outbound = 0;
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: {
      assistantCredentialKey: 'native-browser-encryption-key-32-characters',
      llmFetch: async () => {
        outbound++;
        throw Error('Unexpected provider connection');
      },
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const settings = await call('/api/assistant/settings', member.cookie, 'PUT', {
    transport: 'browser',
    apiKey: 'fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
    shareHistory: false,
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const credentials = await call('/api/assistant/browser-credentials', member.cookie, 'POST', {});
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请帮我写一段活动宣传语',
    transport: 'browser',
    browserRevision: credentials.data.revision,
    stream: true,
  });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += new TextDecoder().decode(chunk);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const event = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      events.push(event);
      if (event.type === 'browser-provider-request') {
        const wrong = await call(
          '/api/assistant/browser-response/' + event.requestId,
          '',
          'POST',
          {},
        );
        assert.equal(wrong.status, 401);
        const reply = await call(
          '/api/assistant/browser-response/' + event.requestId,
          member.cookie,
          'POST',
          {
            sequence: 0,
            status: 200,
            contentType: 'application/json',
            chunk: JSON.stringify({ choices: [{ message: { content: '浏览器原生回答' } }] }),
            done: true,
          },
        );
        assert.equal(reply.status, 200, JSON.stringify(reply.data));
      }
    }
  }
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events));
  assert.equal(events.at(-1).answer, '浏览器原生回答');
  assert.equal(outbound, 0);
  assert.equal(client.tables.get('publicity_native_relays').size, 0);
  assert.equal((await createPlatformStore(client).readHead()).lease_token, null);
});

test('native staged attachments enforce ownership and produce the same complete ZIP bytes', async () => {
  const { createNativeHandler } = await runtime();
  const { call } = fixture(createNativeHandler);
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  const stage = await call('/api/native/uploads', minister.cookie, 'POST', {
    name: 'preview.png',
    type: 'image/png',
    size: image.length,
  });
  assert.equal(stage.status, 200);
  assert.equal(
    (
      await call('/api/native/uploads/' + stage.data.id, member.cookie, 'POST', {
        offset: 0,
        data: image.toString('base64'),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call('/api/native/uploads/' + stage.data.id, minister.cookie, 'POST', {
        offset: 1,
        data: image.toString('base64'),
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('/api/native/uploads/' + stage.data.id, minister.cookie, 'POST', {
        offset: 0,
        data: image.toString('base64'),
      })
    ).status,
    200,
  );
  assert.equal(
    (await call('/api/native/uploads/' + stage.data.id + '/complete', minister.cookie, 'POST', {}))
      .status,
    200,
  );
  const form = new FormData();
  form.set('title', '分片附件任务');
  form.set('description', '仍由原路由校验');
  form.set('deadline', new Date(Date.now() + 86400000).toISOString());
  form.set('slots', JSON.stringify([{ name: '文案', capacity: 1, hours: 2 }]));
  const created = await call('/api/tasks', minister.cookie, 'POST', form, {
    'X-Publicity-Upload-Ids': JSON.stringify([stage.data.id]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const detail = (await call('/api/tasks/' + created.data.id, member.cookie)).data;
  assert.equal(detail.attachments.length, 1);
  assert.deepEqual(
    (await call('/api/attachments/' + detail.attachments[0].id, member.cookie)).data,
    image,
  );
  const manifest = await call('/api/admin/backups/latest', minister.cookie, 'GET', undefined, {
    'X-Publicity-Download': 'chunks',
  });
  assert.equal(manifest.status, 200);
  const info = manifest.data.nativeDownload;
  assert.ok(info.parts > 0);
  assert.equal((await call('/api/native/downloads/' + info.id + '/0', member.cookie)).status, 404);
  const parts = [];
  for (let index = 0; index < info.parts; index++)
    parts.push(
      (await call('/api/native/downloads/' + info.id + '/' + index, minister.cookie)).data,
    );
  const zip = Buffer.concat(parts);
  assert.equal(zip.length, info.size);
  const { unzipSync } = await import('fflate');
  const files = unzipSync(zip);
  assert.ok(files['database.sqlite'].length > 100000);
  const contents = JSON.parse(Buffer.from(files['manifest.json']).toString());
  assert.deepEqual(Buffer.from(files[contents.attachments[0].file]), image);
});

test('platform commit failure never returns a successful login response', async () => {
  const { createNativeHandler } = await runtime();
  let failures = 0;
  const { call, client } = fixture(createNativeHandler, {
    beforeOperation({ table, operation }) {
      if (table === 'publicity_native_snapshots' && operation === 'insert' && failures++ === 0)
        return { code: 'storage_failure' };
    },
  });
  const result = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(result.status, 503);
  assert.equal(result.cookie, undefined);
  assert.match(result.data.error, /保存未完成/);
  // Cleanup may finish after the final response byte, but cannot change the head.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await createPlatformStore(client).readHead()).snapshot_id, null);
});

test('a role change in another Function during model thinking prevents a stale answer being saved', async () => {
  const { createNativeHandler } = await runtime();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () => {
        started.resolve();
        await release.promise;
        return Response.json({ choices: [{ message: { content: '本回答不得以旧职务保存' } }] });
      },
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const pending = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请帮我写一段宣传文字',
    stream: true,
  });
  await started.promise;
  try {
    const changed = await call('/api/admin/users/member-b/access-role', minister.cookie, 'POST', {
      accessRole: 'vice_minister',
    });
    assert.equal(changed.status, 200);
  } finally {
    release.resolve();
  }
  const events = (await pending.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    events.some((event) => event.type === 'error' && /职务|保存/.test(event.error)),
    JSON.stringify(events),
  );
  assert.ok(!events.some((event) => event.type === 'done'));
  const metrics = await call('/api/admin/metrics', minister.cookie);
  assert.equal(metrics.data.assistant.reservedTokens, 0);
});

test('native staged transport retains all five original 10 MiB attachments', async () => {
  const { createNativeHandler } = await runtime();
  const { call } = fixture(createNativeHandler);
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const source = Buffer.alloc(10 * 1024 * 1024, 32);
  source.write('%PDF-1.4\n');
  const ids = [];
  for (let index = 0; index < 5; index++) {
    const upload = await call('/api/native/uploads', minister.cookie, 'POST', {
      name: `完整-${index}.pdf`,
      type: 'application/pdf',
      size: source.length,
    });
    assert.equal(upload.status, 200);
    for (let offset = 0; offset < source.length; offset += upload.data.partBytes) {
      const part = await call('/api/native/uploads/' + upload.data.id, minister.cookie, 'POST', {
        offset,
        data: source.subarray(offset, offset + upload.data.partBytes).toString('base64'),
      });
      assert.equal(part.status, 200);
    }
    assert.equal(
      (
        await call(
          '/api/native/uploads/' + upload.data.id + '/complete',
          minister.cookie,
          'POST',
          {},
        )
      ).status,
      200,
    );
    ids.push(upload.data.id);
  }
  const form = new FormData();
  form.set('title', '五个完整附件');
  form.set('description', '保持单件与数量上限');
  form.set('deadline', new Date(Date.now() + 86400000).toISOString());
  form.set('slots', JSON.stringify([{ name: '文案', capacity: 1, hours: 2 }]));
  const created = await call('/api/tasks', minister.cookie, 'POST', form, {
    'X-Publicity-Upload-Ids': JSON.stringify(ids),
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const detail = (await call('/api/tasks/' + created.data.id, minister.cookie)).data;
  assert.equal(detail.attachments.length, 5);
  assert.ok(detail.attachments.every((file) => file.size === source.length));
  assert.deepEqual(
    (await call('/api/attachments/' + detail.attachments.at(-1).id, minister.cookie)).data,
    source,
  );
  const archive = await call('/api/admin/backups/latest', minister.cookie, 'GET', undefined, {
    'X-Publicity-Download': 'chunks',
  });
  assert.equal(archive.status, 200);
  assert.ok(archive.data.nativeDownload.size > 50 * 1024 * 1024);
  assert.ok(archive.data.nativeDownload.parts > 100 && archive.data.nativeDownload.parts < 4096);
});

test('native per-user rate limit and Work confirmation persist across cold Functions', async () => {
  const { createNativeHandler } = await runtime();
  let providerCalls = 0;
  const proposal = {
    kind: 'proposal',
    action: 'create',
    data: {
      title: '原生探针任务',
      description: '仅用于离线原生测试。',
      deadline: new Date(Date.now() + 5 * 86400000).toISOString(),
      reference: '',
      slots: [{ name: '执行', capacity: 1, hours: 1, stageDeadline: null }],
      checklist: [],
      attachmentRefs: [],
    },
  };
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () => {
        providerCalls++;
        return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
      },
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(minister.status, 200);
  const conversation = await call('/api/assistant/conversations', minister.cookie, 'POST', {
    mode: 'work',
  });
  const plan = await raw('/api/assistant/work/plan', minister.cookie, 'POST', {
    question: '请发布一个原生探针任务',
    conversationId: conversation.data.conversation.id,
  });
  assert.equal(plan.status, 200);
  const events = (await plan.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const done = events.find((event) => event.type === 'done');
  assert.ok(done?.proposal?.id, JSON.stringify(events));
  const first = await call(
    '/api/assistant/work/proposals/' + done.proposal.id + '/confirm',
    minister.cookie,
    'POST',
    {},
  );
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.proposal.status, 'executed');
  const repeated = await call(
    '/api/assistant/work/proposals/' + done.proposal.id + '/confirm',
    minister.cookie,
    'POST',
    {},
  );
  assert.equal(repeated.status, 200);
  assert.equal(repeated.data.proposal.status, 'executed');
  const tasks = await call('/api/tasks', minister.cookie);
  const created = (tasks.data.tasks || tasks.data).filter((task) => task.title === '原生探针任务');
  assert.equal(created.length, 1);
  assert.equal(providerCalls, 1);

  const store = createPlatformStore(client);
  const head = await store.readHead();
  const file = join(mkdtempSync(join(tmpdir(), 'native-snapshot-')), 'database.sqlite');
  writeFileSync(file, await store.readDatabase(head));
  const database = new DatabaseSync(file);
  try {
    assert.equal(
      database.prepare('SELECT COUNT(*) AS n FROM native_assistant_inflight').get().n,
      0,
    );
    assert.equal(
      database.prepare('SELECT COUNT(*) AS n FROM native_assistant_reservations').get().n,
      0,
    );
  } finally {
    database.close();
  }
});

test('native shared-model rate limit blocks the 13th question across cold Functions', async () => {
  const { createNativeHandler } = await runtime();
  let providerCalls = 0;
  const { call } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () => {
        providerCalls++;
        return Response.json({ choices: [{ message: { content: '简短回答' } }] });
      },
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  assert.equal(member.status, 200);
  for (let index = 0; index < 12; index++) {
    const answer = await call('/api/assistant/chat', member.cookie, 'POST', {
      question: `第 ${index + 1} 次提问`,
    });
    assert.equal(answer.status, 200, `${index}: ${JSON.stringify(answer.data)}`);
  }
  const limited = await call('/api/assistant/chat', member.cookie, 'POST', {
    question: '第 13 次提问',
  });
  assert.equal(limited.status, 429, JSON.stringify(limited.data));
  assert.match(limited.data.error, /频繁/);
  assert.equal(providerCalls, 12);
});

test('native Work confirmation carries an uploaded attachment into the created task', async () => {
  const { createNativeHandler } = await runtime();
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () => {
        const proposal = {
          kind: 'proposal',
          action: 'create',
          data: {
            title: '原生附件任务',
            description: '原生附件随确认写入任务。',
            deadline: new Date(Date.now() + 5 * 86400000).toISOString(),
            reference: '',
            slots: [{ name: '执行', capacity: 1, hours: 1, stageDeadline: null }],
            checklist: [],
            attachmentRefs: ['upload:0'],
          },
        };
        return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
      },
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const conversation = await call('/api/assistant/conversations', minister.cookie, 'POST', {
    mode: 'work',
  });
  const staged = await call('/api/native/uploads', minister.cookie, 'POST', {
    name: 'native-poster.png',
    type: 'image/png',
    size: image.length,
  });
  assert.equal(staged.status, 200);
  assert.equal(
    (
      await call('/api/native/uploads/' + staged.data.id, minister.cookie, 'POST', {
        offset: 0,
        data: image.toString('base64'),
      })
    ).status,
    200,
  );
  assert.equal(
    (await call('/api/native/uploads/' + staged.data.id + '/complete', minister.cookie, 'POST', {}))
      .status,
    200,
  );
  const form = new FormData();
  form.set(
    'payload',
    JSON.stringify({
      question: '请把这张图作为附件发布任务',
      conversationId: conversation.data.conversation.id,
    }),
  );
  const plan = await raw('/api/assistant/work/plan', minister.cookie, 'POST', form, {
    'X-Publicity-Upload-Ids': JSON.stringify([staged.data.id]),
  });
  assert.equal(plan.status, 200);
  const events = (await plan.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const done = events.find((event) => event.type === 'done');
  assert.ok(done?.proposal?.id, JSON.stringify(events));
  assert.match(done.proposal.preview, /native-poster\.png/);
  const confirmed = await call(
    '/api/assistant/work/proposals/' + done.proposal.id + '/confirm',
    minister.cookie,
    'POST',
    {},
  );
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.proposal.status, 'executed');
  const tasks = await call('/api/tasks', minister.cookie);
  const created = (tasks.data.tasks || tasks.data).find((task) => task.title === '原生附件任务');
  assert.ok(created, JSON.stringify(tasks.data));
  const detail = await call('/api/tasks/' + created.id, minister.cookie);
  assert.equal(detail.data.attachments.length, 1);
  assert.equal(detail.data.attachments[0].original_name, 'native-poster.png');
  const downloaded = await call(
    '/api/attachments/' + detail.data.attachments[0].id,
    minister.cookie,
  );
  assert.deepEqual(downloaded.data, image);
});

test('native Work writing flow exports downloadable Word and PDF drafts', async () => {
  const { createNativeHandler } = await runtime();
  const document = {
    kind: 'document',
    data: {
      documentType: 'news',
      title: '校园活动新闻稿',
      subtitle: '',
      byline: '宣传部',
      lead: '本次活动顺利举行。',
      sections: [{ heading: '活动情况', paragraphs: ['现场气氛热烈，同学积极参与。'] }],
      images: [],
    },
  };
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () =>
        Response.json({ choices: [{ message: { content: JSON.stringify(document) } }] }),
    },
  });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const conversation = await call('/api/assistant/conversations', minister.cookie, 'POST', {
    mode: 'work',
  });
  const plan = await raw('/api/assistant/work/plan', minister.cookie, 'POST', {
    question: '帮我写一篇校园活动新闻稿',
    conversationId: conversation.data.conversation.id,
  });
  assert.equal(plan.status, 200);
  const events = (await plan.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const done = events.find((event) => event.type === 'done');
  assert.ok(done, JSON.stringify(events));
  assert.match(done.answer, /已完成文稿复核/);
  assert.equal(done.assistantAttachments.length, 2, JSON.stringify(done));
  const names = done.assistantAttachments.map((file) => file.original_name).sort();
  assert.deepEqual(names, ['校园活动新闻稿-新闻稿.docx', '校园活动新闻稿-新闻稿.pdf']);
  const word = await call(
    '/api/attachments/' + done.assistantAttachments.find((file) => file.mime.includes('word')).id,
    minister.cookie,
  );
  const pdf = await call(
    '/api/attachments/' +
      done.assistantAttachments.find((file) => file.mime === 'application/pdf').id,
    minister.cookie,
  );
  assert.equal(word.data.subarray(0, 2).toString(), 'PK');
  assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-');
});

test('native Chat accepts a production-staged image and saves its original bytes', async () => {
  const { createNativeHandler } = await runtime();
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async () =>
        Response.json({ choices: [{ message: { content: '已收到图片附件。' } }] }),
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const staged = await call('/api/native/uploads', member.cookie, 'POST', {
    name: 'chat-image.png',
    type: 'image/png',
    size: image.length,
  });
  assert.equal(staged.status, 200);
  assert.equal(
    (
      await call('/api/native/uploads/' + staged.data.id, member.cookie, 'POST', {
        offset: 0,
        data: image.toString('base64'),
      })
    ).status,
    200,
  );
  assert.equal(
    (await call('/api/native/uploads/' + staged.data.id + '/complete', member.cookie, 'POST', {}))
      .status,
    200,
  );
  const form = new FormData();
  form.set('payload', JSON.stringify({ question: '请看这张图片', stream: false }));
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', form, {
    'X-Publicity-Upload-Ids': JSON.stringify([staged.data.id]),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.answer, '已收到图片附件。');
  assert.equal(body.attachments.length, 1);
  assert.equal(body.attachments[0].original_name, 'chat-image.png');
  const downloaded = await call('/api/attachments/' + body.attachments[0].id, member.cookie);
  assert.deepEqual(downloaded.data, image);
});

test('native Chat vision reads a staged upload and forwards its bytes to the model', async () => {
  const { createNativeHandler } = await runtime();
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  let payload = null;
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: {
      llmApiKey: 'fixture-shared-key',
      llmFetch: async (url, options) => {
        payload = JSON.parse(options.body);
        return Response.json({ choices: [{ message: { content: '已识别图片。' } }] });
      },
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const settings = await call('/api/assistant/settings', member.cookie, 'PUT', {
    preferencesOnly: true,
    visionEnabled: true,
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const staged = await call('/api/native/uploads', member.cookie, 'POST', {
    name: 'vision.png',
    type: 'image/png',
    size: image.length,
  });
  await call('/api/native/uploads/' + staged.data.id, member.cookie, 'POST', {
    offset: 0,
    data: image.toString('base64'),
  });
  await call('/api/native/uploads/' + staged.data.id + '/complete', member.cookie, 'POST', {});
  const form = new FormData();
  form.set('payload', JSON.stringify({ question: '请描述图片', stream: false }));
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', form, {
    'X-Publicity-Upload-Ids': JSON.stringify([staged.data.id]),
  });
  assert.equal(response.status, 200);
  assert.ok(payload, 'provider payload missing');
  const userMessage = payload.messages.at(-1);
  assert.ok(Array.isArray(userMessage.content));
  const imagePart = userMessage.content.find((part) => part.type === 'image_url');
  assert.ok(imagePart);
  const encoded = imagePart.image_url.url.split(',')[1];
  assert.deepEqual(Buffer.from(encoded, 'base64'), image);
});

test('a read that lazily materializes reminders survives a concurrent commit', async () => {
  const { createNativeHandler } = await runtime();
  let clientRef = null,
    armed = false,
    bumped = false;
  const { call, client } = fixture(createNativeHandler, {
    beforeOperation({ table, operation, values }) {
      if (
        armed &&
        !bumped &&
        table === 'publicity_native_workspaces' &&
        operation === 'update' &&
        values &&
        values.lease_token
      ) {
        // Simulate a different Function committing after this reader saw its head.
        bumped = true;
        clientRef.tables.get('publicity_native_workspaces').get('main').revision += 1;
      }
    },
  });
  clientRef = client;
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  const created = await call('/api/tasks', minister.cookie, 'POST', {
    title: '两小时内截止的提醒任务',
    description: '用于验证只读请求的惰性提醒写入',
    deadline: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 1 }],
  });
  assert.equal(created.status, 200);
  const detail = await call('/api/tasks/' + created.data.id, minister.cookie);
  const claim = await call(
    '/api/slots/' + detail.data.slots[0].id + '/claim',
    minister.cookie,
    'POST',
    {},
  );
  assert.equal(claim.status, 200);
  armed = true;
  const list = await call('/api/tasks', minister.cookie);
  assert.equal(list.status, 200);
  assert.equal(bumped, true);
});

test('native browser relay streams many fragments without per-fragment workspace reloads', async () => {
  const { createNativeHandler } = await runtime();
  const operations = [];
  let recording = false;
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: { assistantCredentialKey: 'native-browser-encryption-key-32-characters' },
    reuseHandler: true,
    beforeOperation: ({ table, operation }) => {
      if (recording) operations.push(`${table}:${operation}`);
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const settings = await call('/api/assistant/settings', member.cookie, 'PUT', {
    transport: 'browser',
    apiKey: 'fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
    shareHistory: false,
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const credentials = await call('/api/assistant/browser-credentials', member.cookie, 'POST', {});
  recording = true;
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请总结我本学期在协作台内的全部工作',
    transport: 'browser',
    browserRevision: credentials.data.revision,
    stream: true,
  });
  assert.equal(response.status, 200);
  const pieces = Array.from({ length: 12 }, (_, index) => `第${index + 1}项工作已完成。`);
  const answer = pieces.join('');
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.type !== 'browser-provider-request') continue;
      const path = '/api/assistant/browser-response/' + event.requestId;
      let sequence = 0;
      const send = (data) => call(path, member.cookie, 'POST', { sequence: sequence++, ...data });
      const headers = await send({ status: 200, contentType: 'text/event-stream' });
      assert.equal(headers.status, 200, JSON.stringify(headers.data));
      for (const piece of pieces) {
        const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`;
        const sent = await send({ chunk: frame });
        assert.equal(sent.status, 200, JSON.stringify(sent.data));
      }
      const finished = await send({ chunk: 'data: [DONE]\n\n', done: true });
      assert.equal(finished.status, 200, JSON.stringify(finished.data));
    }
  }
  const done = events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(events.slice(-3)));
  assert.equal(done.answer, answer);
  const count = (key) => operations.filter((item) => item === key).length;
  const snapshotReads = count('publicity_native_snapshots:select');
  const leaseUpdates = count('publicity_native_workspaces:update');
  assert.ok(snapshotReads <= 2, `snapshot reloaded per fragment: ${snapshotReads}`);
  assert.ok(leaseUpdates <= 12, `lease churned per fragment: ${leaseUpdates}`);
});

test('native browser relay releases the workspace lease while the model is quiet', async () => {
  const { createNativeHandler } = await runtime();
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: { assistantCredentialKey: 'native-browser-encryption-key-32-characters' },
    reuseHandler: true,
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const minister = await call('/api/web/demo', '', 'POST', { account: 'minister' });
  assert.equal(member.status, 200);
  assert.equal(minister.status, 200);
  const settings = await call('/api/assistant/settings', member.cookie, 'PUT', {
    transport: 'browser',
    apiKey: 'fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
    shareHistory: false,
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const credentials = await call('/api/assistant/browser-credentials', member.cookie, 'POST', {});
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '我有哪些待办？',
    transport: 'browser',
    browserRevision: credentials.data.revision,
    stream: true,
  });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = '';
  let requestId;
  let sequence = 0;
  const post = (data) =>
    call('/api/assistant/browser-response/' + requestId, member.cookie, 'POST', {
      sequence: sequence++,
      ...data,
    });
  let firstDeltaSeen;
  const sawFirstDelta = new Promise((resolve) => (firstDeltaSeen = resolve));
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));
  let relay;
  const decoder = new TextDecoder();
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
        if (event.type === 'delta' && event.content.includes('第一段')) firstDeltaSeen();
        if (event.type !== 'browser-provider-request') continue;
        requestId = event.requestId;
        relay = (async () => {
          const headers = await post({ status: 200, contentType: 'text/event-stream' });
          assert.equal(headers.status, 200, JSON.stringify(headers.data));
          const first = await post({
            chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: '第一段' } }] })}\n\n`,
          });
          assert.equal(first.status, 200, JSON.stringify(first.data));
          await gate;
          const last = await post({
            chunk:
              `data: ${JSON.stringify({ choices: [{ delta: { content: '第二段' } }] })}\n\n` +
              'data: [DONE]\n\n',
            done: true,
          });
          assert.equal(last.status, 200, JSON.stringify(last.data));
        })();
      }
    }
  })();
  await sawFirstDelta;
  const deadline = Date.now() + 3000;
  let lease = 'held';
  while (Date.now() < deadline) {
    lease = client.tables.get('publicity_native_workspaces').get('main').lease_token;
    if (!lease) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(lease, null, 'quiet model wait should release the workspace lease');
  const created = await call('/api/tasks', minister.cookie, 'POST', {
    title: '等待期间新增任务',
    description: '模型空闲时其他成员仍可写入',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 1 }],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  releaseGate();
  await pump;
  await relay;
  const done = events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(events.slice(-3)));
  assert.equal(done.answer, '第一段第二段');
  const tasks = await call('/api/tasks', minister.cookie);
  assert.equal(tasks.status, 200);
  const list = tasks.data.tasks || tasks.data;
  assert.ok(list.some((task) => task.title === '等待期间新增任务'));
  assert.equal(client.tables.get('publicity_native_workspaces').get('main').lease_token, null);
});

test('native browser relay deduplicates retries after lost acknowledgements and partial writes', async () => {
  const { createNativeHandler } = await runtime();
  let failSequence = null;
  const { call, raw } = fixture(createNativeHandler, {
    appOptions: { assistantCredentialKey: 'native-browser-encryption-key-32-characters' },
    beforeOperation: ({ table, operation, values }) => {
      if (
        failSequence !== null &&
        table === 'publicity_native_relays' &&
        operation === 'update' &&
        values?.sequence === failSequence
      )
        return { message: 'rate limited' };
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  await call('/api/assistant/settings', member.cookie, 'PUT', {
    transport: 'browser',
    apiKey: 'fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
    shareHistory: false,
  });
  const credentials = await call('/api/assistant/browser-credentials', member.cookie, 'POST', {});
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请总结我的待办',
    transport: 'browser',
    browserRevision: credentials.data.revision,
    stream: true,
  });
  assert.equal(response.status, 200);
  const frame = (text) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.type !== 'browser-provider-request') continue;
      const path = '/api/assistant/browser-response/' + event.requestId;
      const send = (data) => call(path, member.cookie, 'POST', data);
      assert.equal(
        (await send({ sequence: 0, status: 200, contentType: 'text/event-stream' })).status,
        200,
      );
      const first = { sequence: 1, chunk: frame('甲') };
      assert.equal((await send(first)).status, 200);
      const repeated = await send(first);
      assert.equal(repeated.status, 200, JSON.stringify(repeated.data));
      // The next fragment's event row lands but its head update fails twice.
      failSequence = 3;
      const partial = { sequence: 2, chunk: frame('乙') };
      const failed = await send(partial);
      assert.equal(failed.status, 503, JSON.stringify(failed.data));
      failSequence = null;
      const retried = await send(partial);
      assert.equal(retried.status, 200, JSON.stringify(retried.data));
      const finished = await send({ sequence: 3, chunk: 'data: [DONE]\n\n', done: true });
      assert.equal(finished.status, 200, JSON.stringify(finished.data));
    }
  }
  const done = events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(events.slice(-3)));
  assert.equal(done.answer, '甲乙');
});

test('native browser relay keeps a finished answer when relay cleanup is deferred', async (t) => {
  const { createNativeHandler } = await runtime();
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => {
    logged.push(args.map(String).join(' '));
  };
  t.after(() => {
    console.error = originalError;
  });
  let failDeletes = true;
  const { call, raw, client } = fixture(createNativeHandler, {
    appOptions: { assistantCredentialKey: 'native-browser-encryption-key-32-characters' },
    beforeOperation: ({ table, operation }) => {
      if (
        failDeletes &&
        operation === 'delete' &&
        (table === 'publicity_native_relays' || table === 'publicity_native_relay_events')
      )
        return { message: 'rate limited' };
    },
  });
  const member = await call('/api/web/demo', '', 'POST', { account: 'member-b' });
  await call('/api/assistant/settings', member.cookie, 'PUT', {
    transport: 'browser',
    apiKey: 'fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
    shareHistory: false,
  });
  const credentials = await call('/api/assistant/browser-credentials', member.cookie, 'POST', {});
  const response = await raw('/api/assistant/chat', member.cookie, 'POST', {
    question: '请总结我的待办',
    transport: 'browser',
    browserRevision: credentials.data.revision,
    stream: true,
  });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (event.type !== 'browser-provider-request') continue;
      const reply = await call(
        '/api/assistant/browser-response/' + event.requestId,
        member.cookie,
        'POST',
        {
          sequence: 0,
          status: 200,
          contentType: 'application/json',
          chunk: JSON.stringify({ choices: [{ message: { content: '清理失败仍完成' } }] }),
          done: true,
        },
      );
      assert.equal(reply.status, 200, JSON.stringify(reply.data));
    }
  }
  const done = events.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(events.slice(-3)));
  assert.equal(done.answer, '清理失败仍完成');
  assert.ok(logged.some((line) => line.includes('Relay cleanup deferred')));
  assert.equal(client.tables.get('publicity_native_relays').size, 1);
  assert.equal((await createPlatformStore(client).readHead()).lease_token, null);
});
