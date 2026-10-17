import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.mjs';
import { createStatements, openStore, transaction } from '../server/store.mjs';
import { createAccountRoutes } from '../server/routes/accounts.mjs';
import { createAttachmentService } from '../server/attachments.mjs';
import { createTaskDomain } from '../server/tasks/domain.mjs';
import { createTaskManagementRoutes } from '../server/routes/task-management.mjs';
import { createHttpServer } from '../server/http-server.mjs';
import { body, withBodyBudget, LARGE_BODY_THRESHOLD_BYTES } from '../server/http-body.mjs';
import { createConcurrencyLimit } from '../server/concurrency-limit.mjs';
import {
  providerJson,
  streamingCompletion,
  MAX_JSON_BODY_BYTES,
  MAX_STREAM_ANSWER_CHARS,
} from '../server/assistant-provider.mjs';
import { testProviderConnection } from '../server/assistant-connection.mjs';
import { exportWorkDocument } from '../server/assistant-document-export.mjs';
import { writeNdjsonEvent } from '../server/assistant-stream.mjs';
import { EventEmitter } from 'node:events';
import { formDataWithFiles } from '../web/actions/shared.js';

const taskInput = (title) => ({
  title,
  description: '隔离回归',
  deadline: new Date(Date.now() + 86400000).toISOString(),
  slots: [{ name: '文案', capacity: 1, hours: 2 }],
});
test('模型回退为非流式 JSON 时同样拒绝超长答案，不发送正文', async () => {
  const response = new Response(
    JSON.stringify({
      choices: [{ message: { content: 'a'.repeat(MAX_STREAM_ANSWER_CHARS + 1) } }],
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  let emitted = false;
  await assert.rejects(
    streamingCompletion(response, () => {
      emitted = true;
    }),
    (error) => error.status === 502,
  );
  assert.equal(emitted, false);
});
test('降职和停用保留任务负责人，部长继续有权管理', async (t) => {
  const { app, api, login } = await fixture(t);
  const minister = await login('minister'),
    timestamp = new Date().toISOString();
  app.db
    .prepare('INSERT INTO users (id,name,role,created_at,status,access_role) VALUES (?,?,?,?,?,?)')
    .run('former-manager', '原负责人', 'member', timestamp, 'approved', 'vice_minister');
  const created = await api('/api/tasks', minister, 'POST', taskInput('交接待安排'));
  assert.equal(created.status, 200);
  app.db.prepare('UPDATE tasks SET created_by=? WHERE id=?').run('former-manager', created.body.id);
  assert.equal(
    (
      await api('/api/admin/users/former-manager/access-role', minister, 'POST', {
        accessRole: 'staff',
      })
    ).status,
    200,
  );
  assert.equal(
    (await api('/api/admin/users/former-manager/delete', minister, 'POST', {})).status,
    200,
  );
  assert.equal(
    app.db.prepare('SELECT created_by FROM tasks WHERE id=?').get(created.body.id).created_by,
    'former-manager',
  );
  assert.equal((await api('/api/tasks/' + created.body.id, minister)).status, 200);
});
async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-repair-'));
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir: join(dir, 'uploads'),
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function api(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie || '' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const raw = await response.text();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
    return {
      status: response.status,
      body: payload,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const login = async (account) => (await api('/api/web/demo', null, 'POST', { account })).cookie;
  function slow(path, cookie, method, data) {
    const payload = JSON.stringify(data),
      started = Promise.withResolvers();
    const listener = (req) => {
      if (req.url === path && req.method === method) {
        app.server.off('request', listener);
        started.resolve();
      }
    };
    app.server.on('request', listener);
    let req;
    const result = new Promise((resolve, reject) => {
      req = httpRequest(
        base + path,
        {
          method,
          headers: {
            Cookie: cookie,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.write(payload.slice(0, 1));
    });
    return {
      ready: started.promise,
      finish: () => {
        req.end(payload.slice(1));
        return result;
      },
    };
  }
  return { app, dir, base, api, login, slow };
}

test('交接后原负责人在途修改不能写入岗位依赖', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a');
  const input = taskInput('并发交接');
  input.slots.push({ name: '排版', capacity: 1, hours: 2 });
  const task = (await f.api('/api/tasks', vice, 'POST', input)).body;
  const slots = (await f.api('/api/tasks/' + task.id, vice)).body.slots;
  const pending = f.slow('/api/slots/' + slots[1].id + '/dependency', vice, 'PUT', {
    dependsOnSlotId: slots[0].id,
  });
  await pending.ready;
  assert.equal(
    (await f.api('/api/tasks/' + task.id + '/handover', minister, 'POST', { userId: 'minister' }))
      .status,
    200,
  );
  assert.equal((await pending.finish()).status, 403);
  assert.equal(
    f.app.db.prepare('SELECT depends_on_slot_id FROM slots WHERE id=?').get(slots[1].id)
      .depends_on_slot_id,
    null,
  );
});

test('历史参与包含退出、取消、撤回及结项，删除岗位后仍保留本人记录', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    staff = await f.login('member-b'),
    other = await f.login('member-a');
  const archivedIds = [];
  for (const state of ['withdraw', 'cancel', 'recall', 'complete', 'active']) {
    const task = (await f.api('/api/tasks', minister, 'POST', taskInput('历史参与 ' + state))).body;
    const detail = (await f.api('/api/tasks/' + task.id, minister)).body;
    const claim = (await f.api('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {}))
      .body;
    if (state === 'withdraw' || state === 'cancel') {
      const result = await f.api(
        '/api/claims/' + claim.id + '/' + state,
        state === 'cancel' ? minister : staff,
        'POST',
        { reason: '回归测试' },
      );
      assert.equal(result.status, 200);
    } else if (state === 'recall')
      assert.equal(
        (await f.api('/api/tasks/' + task.id + '/withdraw', minister, 'POST', {})).status,
        200,
      );
    else if (state === 'complete') {
      const submitted = (
        await f.api('/api/claims/' + claim.id + '/submit', staff, 'POST', {
          note: '完成',
          hours: 2,
        })
      ).body;
      assert.equal(
        (
          await f.api('/api/claims/' + claim.id + '/review', minister, 'POST', {
            submissionId: submitted.submissionId,
            decision: 'approved',
            note: '',
          })
        ).status,
        200,
      );
    }
    if (state === 'withdraw') {
      const input = {
        ...taskInput(detail.title),
        slots: [{ name: '新岗位', capacity: 1, hours: 1 }],
      };
      assert.equal((await f.api('/api/tasks/' + task.id, minister, 'PUT', input)).status, 200);
    }
    if (state !== 'active') archivedIds.push(task.id);
  }
  const path = '/api/tasks/page?' + new URLSearchParams({ view: 'mine', filter: '历史参与' });
  const page = (await f.api(path, staff)).body;
  assert.equal(page.total, 4);
  assert.deepEqual(page.items.map((task) => task.id).sort(), archivedIds.sort());
  for (const task of page.items) {
    assert.equal(task.historyMine.length, 1);
    assert.equal(task.historyMine[0].user_id, 'member-b');
    assert.equal(task.historyMine[0].slot_name, '文案');
  }
  assert.equal((await f.api(path, other)).body.total, 0);
  const hall = (await f.api('/api/tasks/page?view=all', staff)).body;
  assert.equal(
    hall.items.some((task) => task.taskStatus === 'withdrawn'),
    false,
  );
});

test('撤回和结项后的在途交接均不能写入', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    staff = await f.login('member-b');
  for (const state of ['withdrawn', 'complete']) {
    const task = (await f.api('/api/tasks', minister, 'POST', taskInput('交接期间' + state))).body;
    const pending = f.slow('/api/tasks/' + task.id + '/handover', minister, 'POST', {
      userId: 'member-a',
    });
    await pending.ready;
    if (state === 'withdrawn') {
      assert.equal(
        (await f.api('/api/tasks/' + task.id + '/withdraw', minister, 'POST', {})).status,
        200,
      );
    } else {
      const detail = (await f.api('/api/tasks/' + task.id, minister)).body;
      const claim = (await f.api('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {}))
        .body;
      const submitted = (
        await f.api('/api/claims/' + claim.id + '/submit', staff, 'POST', {
          note: '已完成',
          hours: 2,
        })
      ).body;
      assert.equal(
        (
          await f.api('/api/claims/' + claim.id + '/review', minister, 'POST', {
            submissionId: submitted.submissionId,
            decision: 'approved',
            note: '',
          })
        ).status,
        200,
      );
    }
    assert.equal((await pending.finish()).status, 409);
    assert.equal(
      f.app.db.prepare('SELECT created_by FROM tasks WHERE id=?').get(task.id).created_by,
      'minister',
    );
  }
});

test('任务 JSON 和 multipart 编辑均能清空资料，并返回结构化版本冲突', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister');
  const material = (
    await f.api('/api/materials', minister, 'POST', {
      title: '工作要求',
      description: '回归资料',
      category: 'requirement',
      link: 'https://example.com/spec',
    })
  ).body;
  for (const multipart of [false, true]) {
    const task = (
      await f.api('/api/tasks', minister, 'POST', {
        ...taskInput('清空资料' + multipart),
        materialIds: [material.id],
      })
    ).body;
    const detail = (await f.api('/api/tasks/' + task.id, minister)).body;
    const update = {
      ...taskInput(detail.title),
      revision: detail.revision,
      slots: detail.slots.map((s) => ({
        id: s.id,
        name: s.name,
        capacity: s.capacity,
        hours: s.hours,
      })),
      materialIds: [],
    };
    if (multipart) {
      const data = formDataWithFiles(
        { ...update, slots: JSON.stringify(update.slots), materialIds: '' },
        [
          new File([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], 'test.png', {
            type: 'image/png',
          }),
        ],
      );
      assert.equal(data.has('materialIds'), true);
      assert.equal(
        (
          await fetch(f.base + '/api/tasks/' + task.id, {
            method: 'PUT',
            headers: { Cookie: minister },
            body: data,
          })
        ).status,
        200,
      );
    } else
      assert.equal((await f.api('/api/tasks/' + task.id, minister, 'PUT', update)).status, 200);
    assert.deepEqual((await f.api('/api/tasks/' + task.id, minister)).body.materials, []);
    const conflict = await f.api('/api/tasks/' + task.id, minister, 'PUT', update);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'task_revision_conflict');
    assert.equal(conflict.body.details.revision, detail.revision + 1);
  }
});

for (const change of ['demote', 'disable'])
  test(`在途发布在账号 ${change} 后不能写入`, async (t) => {
    const f = await fixture(t),
      minister = await f.login('minister'),
      vice = await f.login('member-a');
    const title = '不应写入 ' + change,
      pending = f.slow('/api/tasks', vice, 'POST', taskInput(title));
    await pending.ready;
    const changed =
      change === 'demote'
        ? await f.api('/api/admin/users/member-a/access-role', minister, 'POST', {
            accessRole: 'staff',
          })
        : await f.api('/api/admin/users/member-a/delete', minister, 'POST', {});
    assert.equal(changed.status, 200);
    assert.equal((await pending.finish()).status, change === 'demote' ? 409 : 403);
    assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title=?').get(title).n, 0);
  });

test('任务创建者降职后不能下载他人未验收成果', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a'),
    staff = await f.login('member-b');
  const task = (await f.api('/api/tasks', vice, 'POST', taskInput('私有文件'))).body;
  const detail = (await f.api('/api/tasks/' + task.id, vice)).body;
  const claim = (await f.api('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {}))
    .body;
  assert.equal(
    (
      await f.api('/api/claims/' + claim.id + '/submit', staff, 'POST', {
        hours: 2,
        attachments: [
          {
            name: 'private.pdf',
            type: 'application/pdf',
            data: Buffer.from('%PDF-1.4\nprivate').toString('base64'),
          },
        ],
      })
    ).status,
    200,
  );
  const id = (await f.api('/api/tasks/' + task.id, vice)).body.slots[0].claims[0].submissions[0]
    .attachments[0].id;
  await f.api('/api/admin/users/member-a/access-role', minister, 'POST', { accessRole: 'staff' });
  assert.equal((await f.api('/api/attachments/' + id, vice)).status, 403);
  assert.equal((await f.api('/api/attachments/' + id, staff)).status, 200);
  assert.equal((await f.api('/api/attachments/' + id, minister)).status, 200);
});

test('任务撤回后在途受阻更新返回冲突且没有副作用', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    staff = await f.login('member-b');
  const task = (await f.api('/api/tasks', minister, 'POST', taskInput('受阻竞争'))).body;
  const detail = (await f.api('/api/tasks/' + task.id, minister)).body;
  const claim = (await f.api('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {}))
    .body;
  const pending = f.slow('/api/claims/' + claim.id + '/blocker', staff, 'PUT', {
    reason: '已过期',
  });
  await pending.ready;
  assert.equal(
    (await f.api('/api/tasks/' + task.id + '/withdraw', minister, 'POST', { reason: '回归撤回' }))
      .status,
    200,
  );
  assert.equal((await pending.finish()).status, 409);
  assert.equal(
    f.app.db.prepare('SELECT blocker_reason FROM claims WHERE id=?').get(claim.id).blocker_reason,
    '',
  );
  assert.equal(
    f.app.db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE type='task-blocked' AND claim_id=?")
      .get(claim.id).n,
    0,
  );
});

test('并发幂等发布回收未引用的新文件', async (t) => {
  const f = await fixture(t),
    context = { db: f.app.db, ...createStatements(f.app.db) };
  const real = createAttachmentService({ ...context, uploadDir: join(f.dir, 'uploads') });
  const gate = Promise.withResolvers();
  let waiting = 0;
  const service = {
    ...real,
    withStoredAttachments: async (...args) => {
      if (++waiting === 2) gate.resolve();
      await gate.promise;
      return real.withStoredAttachments(...args);
    },
  };
  const route = createTaskManagementRoutes({
    ...context,
    domain: createTaskDomain(context),
    attachmentService: service,
    uploadDir: join(f.dir, 'uploads'),
  });
  const user = context.get("SELECT * FROM users WHERE id='minister'"),
    key = randomUUID();
  const payload = {
    ...taskInput('幂等文件'),
    attachments: [
      {
        name: 'sample.pdf',
        type: 'application/pdf',
        data: Buffer.from('%PDF-1.4\nfixture').toString('base64'),
      },
    ],
  };
  const invoke = () => {
    const req = Readable.from([JSON.stringify(payload)]);
    req.headers = { 'content-type': 'application/json', 'idempotency-key': key };
    return route({ req, path: '/api/tasks', method: 'POST', user });
  };
  const [first, second] = await Promise.all([invoke(), invoke()]);
  assert.equal(first.id, second.id);
  const files = readdirSync(join(f.dir, 'uploads'), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  assert.deepEqual(
    files,
    context.all('SELECT stored_name FROM attachments').map((row) => row.stored_name),
  );
});

test('自定义代理名单通过账号路由生效，不同来源不共享限流桶', async () => {
  const db = openStore(':memory:');
  try {
    const accounts = createAccountRoutes({
      db,
      ...createStatements(db),
      trustProxy: true,
      trustedProxyAddresses: ['10.0.0.0/8'],
    });
    for (let i = 0; i < 31; i++) {
      const req = Readable.from([
        JSON.stringify({ studentId: 'PB' + String(26000000 + i), password: 'fixture-password' }),
      ]);
      req.headers = { 'x-forwarded-for': '198.51.100.' + (i + 1) };
      req.socket = { remoteAddress: '10.1.2.3' };
      await assert.rejects(
        () =>
          accounts.publicRoutes({
            req,
            res: { setHeader() {} },
            path: '/api/web/login',
            method: 'POST',
          }),
        (error) => error.status === 401,
      );
    }
  } finally {
    db.close();
  }
});

test('小 JSON 不被慢请求阻塞，大体量处理槽覆盖后续保存', async () => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const req = Readable.from(
    (async function* () {
      yield '{';
      started.resolve();
      await release.promise;
      yield '"first":true}';
    })(),
  );
  const first = body(req, 70 * 1024 * 1024);
  await started.promise;
  assert.deepEqual(await body(Readable.from(['{"small":true}']), 70 * 1024 * 1024), {
    small: true,
  });
  release.resolve();
  await first;
  const saved = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const large = JSON.stringify({ text: 'x'.repeat(LARGE_BODY_THRESHOLD_BYTES) });
  const outer = Readable.from([large]);
  outer.headers = { 'content-length': String(Buffer.byteLength(large)) };
  const operation = withBodyBudget(outer, async () => {
    await body(outer, 70 * 1024 * 1024);
    saved.resolve();
    await finish.promise;
  });
  await saved.promise;
  let secondDone = false;
  const next = Readable.from([large]);
  next.headers = outer.headers;
  const second = body(next, 70 * 1024 * 1024).then(() => {
    secondDone = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondDone, false);
  finish.resolve();
  await Promise.all([operation, second]);
});

test('来源尾部斜杠规范化，压缩尊重质量值和零质量', async (t) => {
  const server = createHttpServer(async () => ({ text: 'fixture '.repeat(500) }), {
    publicOrigins: ['https://public.example.test/'],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + '/api/fixture', {
    method: 'POST',
    headers: { Origin: 'https://public.example.test', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 200);
  await response.text();
  for (const [accepted, expected] of [
    ['br;q=0, gzip;q=1', 'gzip'],
    ['br;q=0.3, gzip;q=0.9', 'gzip'],
    ['br;q=0, gzip;q=0', null],
  ]) {
    const result = await fetch(base + '/api/fixture', { headers: { 'Accept-Encoding': accepted } });
    assert.equal(result.headers.get('content-encoding'), expected);
    await result.text();
  }
});

test('Work 与连接检测拒绝超限模型响应，预检取消响应流', async (t) => {
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    () =>
      providerJson(
        new Response(stream, { headers: { 'content-length': String(MAX_JSON_BODY_BYTES + 1) } }),
      ),
    (error) => error.status === 502,
  );
  assert.equal(cancelled, true);
  const oversized = JSON.stringify({
    choices: [{ message: { content: '{"kind":"ask","message":"补充信息"}' } }],
    padding: 'x'.repeat(MAX_JSON_BODY_BYTES),
  });
  const response = () =>
    new Response(oversized, { headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(
    () =>
      testProviderConnection(
        {
          endpoint: new URL('https://model.example.test/v1/chat/completions'),
          apiKey: 'fixture',
          model: 'fixture',
          personal: false,
        },
        async () => response(),
        1000,
      ),
    (error) => error.status === 502,
  );
  const f = await fixture(t, { llmApiKey: 'fixture-key', llmFetch: async () => response() }),
    cookie = await f.login('member-b');
  const conversation = (
    await f.api('/api/assistant/conversations', cookie, 'POST', { mode: 'work' })
  ).body.conversation;
  const result = await f.api('/api/assistant/work/plan', cookie, 'POST', {
    conversationId: conversation.id,
    question: '请帮我处理这项任务',
  });
  assert.match(result.body, /内容过大/);
  assert.doesNotMatch(result.body, /"type":"done"/);
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id=?')
      .get(conversation.id).n,
    0,
  );
});

test('只有一个指定字族时仍允许较小回退字体导出', async () => {
  const styles = Object.fromEntries(
    ['title', 'subtitle', 'byline', 'lead', 'heading', 'body', 'caption'].map((role) => [
      role,
      { font: 'Microsoft YaHei' },
    ]),
  );
  const files = await exportWorkDocument({
    kind: 'news',
    title: '短文稿回归',
    sections: [{ paragraphs: ['一篇短中文文稿。'] }],
    layout: { styles },
  });
  assert(Buffer.from(files[1].data, 'base64').length < 10 * 1024 * 1024);
});

test('内层事务错误被捕获时，其写入仍独立回滚', () => {
  const db = openStore(':memory:');
  try {
    transaction(db, () => {
      db.exec(
        "CREATE TABLE savepoint_fixture(value TEXT); INSERT INTO savepoint_fixture VALUES ('outer')",
      );
      assert.throws(() =>
        transaction(db, () => {
          db.exec("INSERT INTO savepoint_fixture VALUES ('inner')");
          throw Error('inner failure');
        }),
      );
    });
    assert.deepEqual(
      db
        .prepare('SELECT value FROM savepoint_fixture')
        .all()
        .map((row) => row.value),
      ['outer'],
    );
  } finally {
    db.close();
  }
});

test('排队可取消并释放等待者，流写入等待可中止', async () => {
  const limit = createConcurrencyLimit(1);
  const release = await limit.acquire();
  const controller = new AbortController();
  const waiting = limit.acquire({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (error) => error.name === 'AbortError');
  release();
  assert.deepEqual(limit.snapshot(), { active: 0, waiting: 0, limit: 1 });
  const response = new EventEmitter();
  response.write = () => false;
  const stopped = new AbortController();
  const write = writeNdjsonEvent(response, { type: 'status' }, { signal: stopped.signal });
  stopped.abort();
  await assert.rejects(write, (error) => error.name === 'AbortError');
  assert.equal(response.listenerCount('drain'), 0);
});

test('成果墙旧分页不会污染新筛选，重复加载只发一次请求', async () => {
  const { S } = await import('../web/state.js');
  const originalDocument = globalThis.document,
    originalFetch = globalThis.fetch;
  globalThis.document = { querySelector: () => ({ querySelector: () => null }) };
  const { handleShowcaseAction } = await import('../web/actions/showcase-actions.js');
  const response = Promise.withResolvers(),
    started = Promise.withResolvers();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    started.resolve();
    return response.promise;
  };
  try {
    S.showcaseQuery = '旧筛选';
    S.showcaseCategory = '新闻稿';
    S.showcaseItems = [{ submissionId: 'old-first' }];
    S.showcaseCursor = 'old-cursor';
    const pending = handleShowcaseAction('showcase-more', {});
    await started.promise;
    await handleShowcaseAction('showcase-more', {});
    assert.equal(calls, 1);
    S.showcaseQuery = '新筛选';
    S.showcaseCategory = '海报';
    S.showcaseItems = [{ submissionId: 'new-first' }];
    S.showcaseCursor = 'new-cursor';
    response.resolve(
      new Response(
        JSON.stringify({ items: [{ submissionId: 'old-second' }], nextCursor: 'old-next' }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await pending;
    assert.deepEqual(
      S.showcaseItems.map((item) => item.submissionId),
      ['new-first'],
    );
    assert.equal(S.showcaseCursor, 'new-cursor');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.document = originalDocument;
  }
});
