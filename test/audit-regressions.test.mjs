import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile, appendFile, utimes, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import {
  providerEndpoint,
  assertPublicProvider,
  fetchProvider,
  streamingCompletion,
} from '../server/assistant-provider.mjs';
import { cleanupPendingUploads } from '../server/http-body.mjs';

const content = (answer, usage, finish_reason = 'stop') =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: answer }, finish_reason }],
      ...(usage ? { usage } : {}),
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
const tool = (name, args = {}, usage) =>
  new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'audit-call',
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
      ...(usage ? { usage } : {}),
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'publicity-audit-regression-'));
  let handler = () => content('测试回答');
  const app = createApp({
    database: ':memory:',
    demo: true,
    uploadDir: join(root, 'uploads'),
    llmApiKey: 'audit-dummy-key',
    llmFetch: (...args) => handler(...args),
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (path, cookie, method = 'GET', data) => {
    const response = await fetch(base + path, {
      method,
      headers: { Cookie: cookie || '', Origin: base, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      data: response.headers.get('content-type')?.includes('ndjson')
        ? text.trim().split('\n').filter(Boolean).map(JSON.parse)
        : JSON.parse(text),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  };
  const login = async (account) => (await request('/api/web/demo', '', 'POST', { account })).cookie;
  return {
    app,
    base,
    root,
    request,
    login,
    handler: (value) => {
      handler = value;
    },
  };
}

async function task(f, owner, title = '隔离审查任务') {
  const created = await f.request('/api/tasks', owner, 'POST', {
    title,
    description: '仅隔离测试',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '撰稿', capacity: 1, hours: 1 }],
  });
  assert.equal(created.status, 200);
  return (await f.request(`/api/tasks/${created.data.id}`, owner)).data;
}

test('个人模型拒绝 IPv4 映射的内网 IPv6，包括未压缩地址', async () => {
  const endpoint = providerEndpoint('https://audit.example/v1');
  for (const address of [
    '::ffff:7f00:1',
    '::ffff:a00:1',
    '::ffff:192.168.1.2',
    '0:0:0:0:0:ffff:7f00:1',
    '0:0:0:0:0:0:0:1',
    '::',
    'fc00::1',
    'fe80::1',
  ]) {
    await assert.rejects(
      assertPublicProvider(endpoint, async () => [{ address, family: 6 }]),
      (error) => error.status === 400,
    );
  }
  assert.throws(
    () => providerEndpoint('https://[::ffff:127.0.0.1]/v1'),
    (error) => error.status === 400,
  );
  await assertPublicProvider(endpoint, async () => [{ address: '8.8.8.8', family: 4 }]);
  await assertPublicProvider(providerEndpoint('https://[2606:4700:4700::1111]/v1'), () => {
    throw Error('literal needs no DNS');
  });
});

test('流式完成后关闭仍保持开启的上游连接', async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"完整回答"}}]}\n\ndata: [DONE]\n\n',
          ),
        );
      },
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  assert.equal((await streamingCompletion(response, () => {})).answer, '完整回答');
  assert.equal(cancelled, true);
});

test('个人模型真实 HTTPS 传输固定 DNS 地址并拒绝重定向', async (t) => {
  let status = 200;
  let lookups = 0;
  let encoding = '';
  let encodedBody = Buffer.from('{"ok":true}');
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url.hostname, 'audit.example');
    assert.equal(options.headers['Accept-Encoding'], 'gzip, deflate, br');
    options.lookup('audit.example', { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
    });
    const req = new EventEmitter();
    req.end = () => {
      const res = Readable.from([encodedBody]);
      res.statusCode = status;
      res.headers = {
        'content-type': 'application/json',
        location: 'https://127.0.0.1/',
        ...(encoding
          ? { 'content-encoding': encoding, 'content-length': String(encodedBody.length) }
          : {}),
      };
      callback(res);
    };
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const network = {
    personal: true,
    fetchImpl: globalThis.fetch,
    dnsLookup: async () => {
      lookups++;
      return [{ address: '8.8.8.8', family: 4 }];
    },
  };
  const endpoint = providerEndpoint('https://audit.example/v1');
  const response = await fetchProvider(endpoint, { method: 'POST', body: '{}' }, network);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(lookups, 1);
  for (const [name, compress] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ]) {
    encoding = name;
    encodedBody = compress(Buffer.from('{"ok":true}'));
    const compressed = await fetchProvider(endpoint, { method: 'POST', body: '{}' }, network);
    assert.deepEqual(await compressed.json(), { ok: true });
    assert.equal(compressed.headers.has('content-encoding'), false);
    assert.equal(compressed.headers.has('content-length'), false);
  }
  status = 302;
  await assert.rejects(fetchProvider(endpoint, { method: 'POST', body: '{}' }, network), /重定向/);
  assert.equal(lookups, 5);
  status = 600;
  await assert.rejects(fetchProvider(endpoint, { method: 'POST', body: '{}' }, network), /status/);
});

test('Chat 中断的流不会产生 done 或保存半截回答', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login('member-b');
  f.handler(
    () =>
      new Response('data: {"choices":[{"delta":{"content":"半截回答"}}]}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  );
  const answer = await f.request('/api/assistant/chat', cookie, 'POST', {
    question: '你好',
    stream: true,
  });
  assert.ok(answer.data.some((e) => e.type === 'error' && /中途结束/.test(e.error)));
  assert.equal(
    answer.data.some((e) => e.type === 'done'),
    false,
  );
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('Chat 截断失败仍记录模型报告的用量，普通和流式均不保存消息', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login('member-b');
  const usage = { prompt_tokens: 100, completion_tokens: 20 };
  f.handler(() => content('半截回答', usage, 'length'));
  const answer = await f.request('/api/assistant/chat', cookie, 'POST', { question: '你好' });
  assert.equal(answer.status, 502);
  assert.match(answer.data.error, /长度上限/);
  f.handler(
    () =>
      new Response(
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { content: '半截回答' }, finish_reason: 'length' }],
            usage,
          }) +
          '\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const stream = await f.request('/api/assistant/chat', cookie, 'POST', {
    question: '你好',
    stream: true,
  });
  assert.ok(stream.data.some((e) => e.type === 'error'));
  assert.equal(
    f.app.db.prepare('SELECT SUM(total_tokens) AS tokens FROM assistant_usage').get().tokens,
    240,
  );
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('Chat 最终模型失败仍保留成功工具轮的用量', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login('member-b');
  let requests = 0;
  f.handler((_url, options) => {
    requests++;
    return JSON.parse(options.body).tools
      ? tool('query_my_work', {}, { prompt_tokens: 100, completion_tokens: 20 })
      : new Response('{"error":{}}', { status: 500 });
  });
  const answer = await f.request('/api/assistant/chat', cookie, 'POST', {
    question: '当前协作台上我应该优先处理什么？',
  });
  assert.equal(answer.status, 502);
  assert.equal(requests, 3);
  assert.equal(
    f.app.db.prepare('SELECT SUM(total_tokens) AS tokens FROM assistant_usage').get().tokens,
    120,
  );
});

test('工具轮等待期间降权会中止 Chat，私密成果不会进入后续模型请求', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister'),
    vice = await f.login('member-a'),
    staff = await f.login('member-b');
  const created = await task(f, vice);
  const claim = await f.request(`/api/slots/${created.slots[0].id}/claim`, staff, 'POST', {});
  await f.request(`/api/claims/${claim.data.id}/submit`, staff, 'POST', {
    note: 'PRIVATE_SUBMISSION_SENTINEL',
    hours: 1,
  });
  let finalRequests = 0;
  f.handler(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.tools) {
      assert.equal(
        (
          await f.request('/api/admin/users/member-a/access-role', minister, 'POST', {
            accessRole: 'staff',
          })
        ).status,
        200,
      );
      return tool('query_member_submissions', { memberName: '陈同学' });
    }
    finalRequests++;
    assert.ok(!JSON.stringify(payload).includes('PRIVATE_SUBMISSION_SENTINEL'));
    return content('回答');
  });
  const answer = await f.request('/api/assistant/chat', vice, 'POST', {
    question: '当前协作台上陈同学应该优先处理什么？',
  });
  assert.equal(answer.status, 409);
  assert.equal(finalRequests, 0);
  assert.equal(
    (await f.request(`/api/tasks/${created.id}`, vice)).data.slots[0].claims[0].submissions.length,
    0,
  );
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('Chat 模型返回前停用账号，不保存本轮消息', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister'),
    staff = await f.login('member-b');
  f.handler(async () => {
    assert.equal(
      (await f.request('/api/admin/users/member-b/delete', minister, 'POST', {})).status,
      200,
    );
    return content('停用后的回答');
  });
  const answer = await f.request('/api/assistant/chat', staff, 'POST', { question: '你好' });
  assert.equal(answer.status, 403);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('Chat 流式生成期间停用账号，后续正文被中止', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister'),
    staff = await f.login('member-b');
  let chunks = 0;
  f.handler(
    () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            if (chunks++ === 1)
              await f.request('/api/admin/users/member-b/delete', minister, 'POST', {});
            controller.enqueue(
              new TextEncoder().encode(
                'data: ' +
                  JSON.stringify({
                    choices: [
                      {
                        delta: {
                          content: chunks === 1 ? '允许的片段' : 'DISABLED_DELTA_SENTINEL',
                        },
                      },
                    ],
                  }) +
                  '\n\n',
              ),
            );
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const answer = await f.request('/api/assistant/chat', staff, 'POST', {
    question: '你好',
    stream: true,
  });
  assert.ok(answer.data.some((event) => event.type === 'error' && /停用/.test(event.error)));
  assert.ok(!JSON.stringify(answer.data).includes('DISABLED_DELTA_SENTINEL'));
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('Chat 生成期间删除对话，完成时不能重新写入已删对话', async (t) => {
  const f = await fixture(t);
  const staff = await f.login('member-b');
  const c = await f.request('/api/assistant/conversations', staff, 'POST', {});
  f.handler(async () => {
    assert.equal(
      (
        await f.request(
          `/api/assistant/conversations/${c.data.conversation.id}`,
          staff,
          'DELETE',
          {},
        )
      ).status,
      200,
    );
    return content('已删对话的回答', { prompt_tokens: 100, completion_tokens: 20 });
  });
  const answer = await f.request('/api/assistant/chat', staff, 'POST', {
    question: '你好',
    conversationId: c.data.conversation.id,
  });
  assert.equal(answer.status, 404);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
  assert.equal(f.app.db.prepare('SELECT SUM(total_tokens) AS n FROM assistant_usage').get().n, 120);
});

test('兼容完整中文旧 history 请求，但模型历史只来自服务端', async (t) => {
  const f = await fixture(t);
  const staff = await f.login('member-b');
  const history = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: '旧'.repeat(1600),
  }));
  f.handler((_url, options) => {
    assert.ok(!JSON.stringify(JSON.parse(options.body).messages).includes('旧旧旧'));
    return content('回答');
  });
  const answer = await f.request('/api/assistant/chat', staff, 'POST', {
    question: '你好',
    history,
  });
  assert.equal(answer.status, 200);
});

test('Work 使用自定义表达偏好，损坏方案可读取但无法确认执行', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  await f.request('/api/assistant/settings', minister, 'PUT', {
    preferencesOnly: true,
    customInstructions: 'CUSTOM_STYLE_SENTINEL',
  });
  const c = await f.request('/api/assistant/conversations', minister, 'POST', { mode: 'work' });
  const conversationId = c.data.conversation.id;
  f.handler((_url, options) => {
    assert.match(JSON.parse(options.body).messages[0].content, /CUSTOM_STYLE_SENTINEL/);
    return content(
      JSON.stringify({
        kind: 'proposal',
        action: 'create',
        data: {
          title: '待确认草案',
          description: '隔离测试',
          deadline: new Date(Date.now() + 86400000).toISOString(),
          slots: [{ name: '撰稿', capacity: 1, hours: 1 }],
          checklist: [],
        },
      }),
    );
  });
  const answer = await f.request('/api/assistant/work/plan', minister, 'POST', {
    question: '请发布任务',
    conversationId,
  });
  const done = answer.data.find((e) => e.type === 'done');
  assert.ok(done, JSON.stringify(answer.data));
  const proposalId = done.proposal.id;
  for (const column of ['request_json', 'snapshot_json', 'result_json']) {
    const original = f.app.db
      .prepare(`SELECT ${column} AS value FROM assistant_work_proposals WHERE id=?`)
      .get(proposalId).value;
    f.app.db
      .prepare(`UPDATE assistant_work_proposals SET ${column}='{' WHERE id=?`)
      .run(proposalId);
    const loaded = await f.request(`/api/assistant/conversations/${conversationId}`, minister);
    assert.equal(loaded.status, 200);
    assert.equal(loaded.data.messages.at(-1).proposal.status, 'failed');
    assert.equal(
      (await f.request(`/api/assistant/work/proposals/${proposalId}/confirm`, minister, 'POST', {}))
        .status,
      409,
    );
    f.app.db
      .prepare(`UPDATE assistant_work_proposals SET ${column}=? WHERE id=?`)
      .run(original, proposalId);
  }
  assert.equal(
    f.app.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE title='待确认草案'").get().n,
    0,
  );
});

test('Chat 起草任务使用可预填 JSON 协议，并保留带时区的字段', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const draft = {
    title: '任务草案',
    description: '核对后发布',
    deadline: '2026-10-05T10:00:00Z',
    slots: [{ name: '摄影', capacity: 1, hours: 2, stageDeadline: '2026-10-04T12:00:00+08:00' }],
    checklist: ['初稿'],
  };
  f.handler((_url, options) => {
    assert.match(JSON.parse(options.body).messages[0].content, /只返回一个 JSON 对象/);
    return content(JSON.stringify(draft));
  });
  const answer = await f.request('/api/assistant/chat', minister, 'POST', {
    question: '请根据活动通知起草任务',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.data.answer), draft);
});

test('Work 生成期间降权会停止本轮方案', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister'),
    vice = await f.login('member-a');
  const c = await f.request('/api/assistant/conversations', vice, 'POST', { mode: 'work' });
  f.handler(async () => {
    await f.request('/api/admin/users/member-a/access-role', minister, 'POST', {
      accessRole: 'staff',
    });
    return content(JSON.stringify({ kind: 'ask', message: '回答' }));
  });
  const answer = await f.request('/api/assistant/work/plan', vice, 'POST', {
    question: '请处理任务',
    conversationId: c.data.conversation.id,
  });
  assert.ok(answer.data.some((e) => e.type === 'error' && /职务/.test(e.error)));
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
});

test('成果库按北京时间的春秋学期边界筛选', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister'),
    staff = await f.login('member-b');
  const created = await task(f, minister);
  const claim = await f.request(`/api/slots/${created.slots[0].id}/claim`, staff, 'POST', {});
  const submission = await f.request(`/api/claims/${claim.data.id}/submit`, staff, 'POST', {
    note: '成果',
    hours: 1,
  });
  await f.request(`/api/claims/${claim.data.id}/review`, minister, 'POST', {
    decision: 'approved',
    hours: 1,
    submissionId: submission.data.submissionId,
  });
  for (const [date, semester, expected] of [
    ['2026-02-28T15:59:59.999Z', '2026-spring', false],
    ['2026-02-28T16:00:00.000Z', '2026-spring', true],
    ['2026-08-31T15:59:59.999Z', '2026-spring', true],
    ['2026-08-31T16:00:00.000Z', '2026-spring', false],
    ['2026-08-31T16:00:00.000Z', '2026-autumn', true],
  ]) {
    f.app.db
      .prepare('UPDATE reviews SET created_at=? WHERE submission_id=?')
      .run(date, submission.data.submissionId);
    const response = await f.request(`/api/showcase?semester=${semester}`, staff);
    assert.equal(response.status, 200);
    assert.equal(
      response.data.items.some((item) => item.submissionId === submission.data.submissionId),
      expected,
      date,
    );
  }
});

test('换届通知可按类型筛选且只返回当前账号', async (t) => {
  const f = await fixture(t);
  const staff = await f.login('member-b');
  for (const [user, type] of [
    ['member-b', 'handover-proposed'],
    ['member-b', 'handover-accepted'],
    ['member-a', 'handover-proposed'],
    ['member-b', 'task-updated'],
  ]) {
    f.app.db
      .prepare(
        'INSERT INTO notifications (id,user_id,type,title,content,dedupe_key,created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(randomUUID(), user, type, '通知', '内容', randomUUID(), new Date().toISOString());
  }
  const answer = await f.request('/api/notifications?type=handover', staff);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.data.items.map((item) => item.type).sort(), [
    'handover-accepted',
    'handover-proposed',
  ]);
});

test('附件和头像大小与数据库不一致时明确报错', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const created = await task(f, minister);
  const id = randomUUID(),
    stored = `${id}.png`;
  const bytes = Buffer.from('tiny-image');
  await writeFile(join(f.root, 'uploads', stored), bytes);
  f.app.db
    .prepare(
      'INSERT INTO attachments (id,original_name,stored_name,mime,size,sha256,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)',
    )
    .run(
      id,
      '头像.png',
      stored,
      'image/png',
      bytes.length,
      'test-hash',
      'minister',
      new Date().toISOString(),
    );
  f.app.db
    .prepare('INSERT INTO task_attachments (task_id,attachment_id,position) VALUES (?,?,0)')
    .run(created.id, id);
  f.app.db.prepare("UPDATE users SET avatar_attachment_id=? WHERE id='minister'").run(id);
  const valid = await fetch(f.base + `/api/attachments/${id}`, { headers: { Cookie: minister } });
  assert.equal(valid.status, 200);
  assert.equal(Number(valid.headers.get('content-length')), bytes.length);
  assert.deepEqual(Buffer.from(await valid.arrayBuffer()), bytes);
  await appendFile(join(f.root, 'uploads', stored), 'unexpected');
  assert.equal((await f.request(`/api/attachments/${id}`, minister)).status, 409);
  assert.equal((await f.request('/api/avatars/minister', minister)).status, 409);
});

test('只清理超过一天的上传临时文件，保留新文件、其他文件和目录', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'publicity-pending-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pending = join(root, '.pending');
  await mkdir(pending);
  const stale = `upload-${randomUUID()}.part`,
    fresh = `upload-${randomUUID()}.part`,
    directory = `upload-${randomUUID()}.part`;
  for (const name of [stale, fresh, 'preserve.txt']) await writeFile(join(pending, name), 'data');
  await mkdir(join(pending, directory));
  const old = new Date(Date.now() - 48 * 3600000);
  await utimes(join(pending, stale), old, old);
  await utimes(join(pending, 'preserve.txt'), old, old);
  assert.equal(await cleanupPendingUploads(root), 1);
  assert.deepEqual((await readdir(pending)).sort(), [fresh, 'preserve.txt', directory].sort());
  assert.equal(await cleanupPendingUploads(join(root, 'missing')), 0);
});
