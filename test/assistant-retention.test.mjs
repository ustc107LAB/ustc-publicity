import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { MAX_STORED_MESSAGES } from '../server/assistant-conversations.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XKZkAAAAASUVORK5CYII=',
  'base64',
);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'publicity-retention-'));
  const uploadDir = join(root, 'uploads');
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir,
    llmApiKey: 'retention-dummy-key',
    llmFetch: async (_url, options) => {
      const work = JSON.parse(options.body).messages[0].content.includes('当前处于 work 模式');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: work
                  ? JSON.stringify({ kind: 'ask', message: '请提供下一步安排。' })
                  : '本轮回答已完成。',
              },
            },
          ],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'minister' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function request(path, data, method = 'POST') {
    const form = data instanceof FormData;
    const response = await fetch(base + path, {
      method,
      headers: {
        Cookie: cookie,
        Origin: base,
        ...(form ? {} : { 'Content-Type': 'application/json' }),
      },
      body: data === undefined ? undefined : form ? data : JSON.stringify(data),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: response.headers.get('content-type')?.includes('ndjson')
        ? text.trim().split('\n').filter(Boolean).map(JSON.parse)
        : JSON.parse(text),
    };
  }
  return { app, uploadDir, request };
}

async function boundary(t, mode) {
  const f = await fixture(t);
  const created = await f.request('/api/assistant/conversations', { mode });
  const conversationId = created.body.conversation.id;
  const endpoint = mode === 'chat' ? '/api/assistant/chat' : '/api/assistant/work/plan';
  const form = new FormData();
  form.append('payload', JSON.stringify({ question: '请阅读附件', conversationId, stream: true }));
  form.append('attachments', new Blob([png], { type: 'image/png' }), '旧图片.png');
  const first = await f.request(endpoint, form);
  assert.equal(first.status, 200);
  const initial = first.body.find((event) => event.type === 'done');
  assert.ok(initial, JSON.stringify(first.body));
  const oldFile = f.app.db
    .prepare('SELECT * FROM attachments WHERE id=?')
    .get(initial.attachments[0].id);
  const firstMessage = f.app.db
    .prepare('SELECT * FROM assistant_messages WHERE id=?')
    .get(initial.userMessageId);
  const insert = f.app.db.prepare(
    'INSERT INTO assistant_messages (id,conversation_id,user_id,role,content,sources_json,actions_json,mode,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  let lastId;
  for (let index = 2; index < MAX_STORED_MESSAGES; index += 1) {
    lastId = randomUUID();
    insert.run(
      lastId,
      conversationId,
      firstMessage.user_id,
      index % 2 ? 'assistant' : 'user',
      '保留的历史消息',
      '[]',
      '[]',
      'general',
      firstMessage.created_at,
    );
  }
  const retained = { id: randomUUID(), stored_name: randomUUID() + '.png' };
  await writeFile(join(f.uploadDir, retained.stored_name), png);
  f.app.db
    .prepare('INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)')
    .run(
      retained.id,
      retained.stored_name,
      '保留图片.png',
      'image/png',
      png.length,
      'a'.repeat(64),
      firstMessage.created_at,
      firstMessage.user_id,
    );
  f.app.db
    .prepare(
      'INSERT INTO assistant_message_attachments (message_id,attachment_id,position,context_text) VALUES (?,?,?,?)',
    )
    .run(lastId, retained.id, 0, '');
  return { ...f, conversationId, endpoint, initial, oldFile, retained };
}

for (const mode of ['chat', 'work']) {
  test(`${mode} 第 102 条消息触发 100 条保留，清理旧附件并保留仍在历史中的附件`, async (t) => {
    const f = await boundary(t, mode);
    const response = await f.request(f.endpoint, {
      question: '请继续回答',
      conversationId: f.conversationId,
      stream: true,
    });
    assert.equal(response.status, 200);
    const done = response.body.find((event) => event.type === 'done');
    assert.ok(done, JSON.stringify(response.body));
    assert.equal(
      f.app.db
        .prepare('SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id=?')
        .get(f.conversationId).n,
      MAX_STORED_MESSAGES,
    );
    assert.equal(
      f.app.db.prepare('SELECT id FROM assistant_messages WHERE id=?').get(f.initial.userMessageId),
      undefined,
    );
    assert.equal(
      f.app.db.prepare('SELECT id FROM attachments WHERE id=?').get(f.oldFile.id),
      undefined,
    );
    await assert.rejects(readFile(join(f.uploadDir, f.oldFile.stored_name)), { code: 'ENOENT' });
    assert.deepEqual(await readFile(join(f.uploadDir, f.retained.stored_name)), png);
    assert.ok(f.app.db.prepare('SELECT id FROM attachments WHERE id=?').get(f.retained.id));
    const history = await f.request(
      '/api/assistant/conversations/' + f.conversationId,
      undefined,
      'GET',
    );
    assert.equal(history.body.messages.length, MAX_STORED_MESSAGES);
    assert.ok(history.body.messages.some((item) => item.id === done.messageId));
    assert.ok(
      history.body.messages.some((item) =>
        item.attachments?.some((file) => file.id === f.retained.id),
      ),
    );
    assert.deepEqual(f.app.db.prepare('PRAGMA foreign_key_check').all(), []);
  });

  test(`${mode} 裁剪事务失败时恢复历史和附件，禁止删除磁盘旧文件`, async (t) => {
    const f = await boundary(t, mode);
    f.app.db.exec(
      "CREATE TRIGGER reject_retention BEFORE DELETE ON assistant_messages BEGIN SELECT RAISE(ABORT, 'retention rollback'); END",
    );
    const response = await f.request(f.endpoint, {
      question: '请继续回答',
      conversationId: f.conversationId,
      stream: true,
    });
    assert.ok(
      response.body.some((event) => event.type === 'error'),
      JSON.stringify(response.body),
    );
    assert.equal(
      response.body.some((event) => event.type === 'done'),
      false,
    );
    assert.equal(
      f.app.db
        .prepare('SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id=?')
        .get(f.conversationId).n,
      MAX_STORED_MESSAGES,
    );
    assert.ok(f.app.db.prepare('SELECT id FROM attachments WHERE id=?').get(f.oldFile.id));
    assert.deepEqual(await readFile(join(f.uploadDir, f.oldFile.stored_name)), png);
    assert.deepEqual(await readFile(join(f.uploadDir, f.retained.stored_name)), png);
    assert.deepEqual(f.app.db.prepare('PRAGMA foreign_key_check').all(), []);
  });
}
