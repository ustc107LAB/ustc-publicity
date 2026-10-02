import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { createStatements, openStore, seedDemo } from '../server/store.mjs';

test('重启回收确认中断的 Work 方案，保留已执行与待确认方案且不会重复写任务', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'publicity-work-recovery-'));
  const database = join(root, 'test.sqlite');
  const store = openStore(database);
  seedDemo(store);
  const s = createStatements(store);
  const conversationId = randomUUID(),
    timestamp = new Date().toISOString();
  s.run(
    "INSERT INTO assistant_conversations (id,user_id,title,created_at,updated_at,operation_mode) VALUES (?,?,?,?,?,'work')",
    conversationId,
    'minister',
    '恢复测试',
    timestamp,
    timestamp,
  );
  const proposals = {};
  for (const status of ['executing', 'executed', 'pending']) {
    const messageId = randomUUID(),
      proposalId = randomUUID();
    proposals[status] = proposalId;
    s.run(
      "INSERT INTO assistant_messages (id,conversation_id,user_id,role,content,mode,created_at) VALUES (?,?,?,'assistant',?,'workspace',?)",
      messageId,
      conversationId,
      'minister',
      '方案预览',
      timestamp,
    );
    s.run(
      'INSERT INTO assistant_work_proposals (id,user_id,conversation_id,message_id,action,request_json,snapshot_json,preview,status,expires_at,created_at,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      proposalId,
      'minister',
      conversationId,
      messageId,
      'create',
      '{}',
      JSON.stringify({ operation: { path: '/api/tasks' }, state: { role: 'minister' } }),
      '测试方案',
      status,
      new Date(Date.now() + 60000).toISOString(),
      timestamp,
      status === 'executed' ? '{"id":"existing-task"}' : null,
    );
  }
  const tasksBefore = s.get('SELECT COUNT(*) AS n FROM tasks').n;
  store.close();
  const app = createApp({
    database,
    uploadDir: join(root, 'uploads'),
    demo: true,
    llmApiKey: 'test-key',
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'minister' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const history = await (
    await fetch(base + `/api/assistant/conversations/${conversationId}`, {
      headers: { Cookie: cookie },
    })
  ).json();
  const byId = new Map(history.messages.map((message) => [message.proposal.id, message.proposal]));
  assert.equal(byId.get(proposals.executing).status, 'failed');
  assert.match(byId.get(proposals.executing).result.error, /请先查看任务或成果的实际状态/);
  assert.equal(byId.get(proposals.executed).status, 'executed');
  assert.equal(byId.get(proposals.executed).result.id, 'existing-task');
  assert.equal(byId.get(proposals.pending).status, 'pending');
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(
      base + `/api/assistant/work/proposals/${proposals.executing}/confirm`,
      {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    assert.equal(response.status, 409);
  }
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, tasksBefore);
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
});
