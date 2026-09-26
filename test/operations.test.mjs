import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { createDeadlineReminderService } from '../server/deadline-reminders.mjs';
import { createStatements, id, now, openStore, seedDemo } from '../server/store.mjs';

async function runningApp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-operations-'));
  const uploadDir = join(dir, 'uploads');
  mkdirSync(uploadDir);
  const app = createApp({
    database: ':memory:',
    uploadDir,
    setupCode: 'setup-code-that-is-long-enough',
    inviteCode: 'invite-code-that-is-long-enough',
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, method = 'GET', data, cookie = '') {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      headers: response.headers,
      body: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0] || '',
    };
  }
  return { app, request };
}

test('深度健康检查、请求指标和通知摘要保持权限边界', async (t) => {
  const { app, request } = await runningApp(t);
  const health = await request('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(
    { ok: health.body.ok, database: health.body.database, uploads: health.body.uploads },
    { ok: true, database: 'ok', uploads: 'ok' },
  );
  assert.match(health.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
  assert.equal(app.server.requestTimeout, 10 * 60 * 1000);
  assert.equal((await request('/api/admin/metrics')).status, 401);
  assert.equal((await request('/api/admin/operations')).status, 401);

  const setup = await request('/api/web/setup', 'POST', {
    studentId: 'PB25331945',
    name: '部长',
    nickname: '部长',
    position: '部长',
    password: 'correct-password',
    passwordConfirm: 'correct-password',
    setupCode: 'setup-code-that-is-long-enough',
  });
  assert.equal(setup.status, 200);
  const metrics = await request('/api/admin/metrics', 'GET', undefined, setup.cookie);
  assert.equal(metrics.status, 200);
  assert.ok(metrics.body.requests >= 3);
  const operations = await request('/api/admin/operations', 'GET', undefined, setup.cookie);
  assert.equal(operations.status, 200);
  assert.equal(operations.body.backup.enabled, false);
  assert.ok(operations.body.databaseBytes > 0);
  assert.equal(operations.body.attachments.count, 0);
  assert.equal(
    (await request('/api/notifications/summary', 'GET', undefined, setup.cookie)).body.unread,
    0,
  );
});

test('后台截止提醒无需打开任务列表即可生成且保持去重', () => {
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  const task = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1');
  const slot = statements.get(
    'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
    task.id,
  );
  statements.run(
    'UPDATE tasks SET deadline=? WHERE id=?',
    new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    task.id,
  );
  statements.run(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    id(),
    slot.id,
    'member-b',
    'active',
    now(),
    now(),
  );
  const reminders = createDeadlineReminderService({ ...statements, intervalMs: 60000 });
  try {
    assert.equal(
      statements.get("SELECT COUNT(*) AS n FROM notifications WHERE type='deadline'").n,
      1,
    );
    assert.equal(reminders.enqueue('member-b'), 0);
  } finally {
    reminders.close();
    db.close();
  }
});

test('成员可单独设置截止提醒和每日摘要，摘要每天只产生一次', () => {
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  const task = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1');
  const slot = statements.get(
    'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
    task.id,
  );
  statements.run(
    'UPDATE tasks SET deadline=? WHERE id=?',
    new Date(Date.now() + 30 * 3600000).toISOString(),
    task.id,
  );
  statements.run(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    id(),
    slot.id,
    'member-b',
    'active',
    now(),
    now(),
  );
  statements.run(
    'INSERT INTO notification_preferences (user_id,deadline_mode,daily_digest,updated_at) VALUES (?,?,?,?)',
    'member-b',
    'day',
    1,
    now(),
  );
  const reminders = createDeadlineReminderService({ ...statements, intervalMs: 60000 });
  try {
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='deadline'",
      ).n,
      0,
    );
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='daily-digest'",
      ).n,
      1,
    );
    reminders.enqueue('member-b');
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='daily-digest'",
      ).n,
      1,
    );
    statements.run(
      'UPDATE tasks SET deadline=? WHERE id=?',
      new Date(Date.now() + 23 * 3600000).toISOString(),
      task.id,
    );
    assert.equal(reminders.enqueue('member-b'), 1);
    statements.run(
      "UPDATE notification_preferences SET deadline_mode='off' WHERE user_id='member-b'",
    );
    assert.equal(reminders.enqueue('member-b'), 0);
  } finally {
    reminders.close();
    db.close();
  }
});

test('阶段提醒只发送给仍需交付的成员', () => {
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  const task = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1');
  const slot = statements.get(
    'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
    task.id,
  );
  const due = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  statements.run('UPDATE tasks SET deadline=? WHERE id=?', due, task.id);
  statements.run('UPDATE slots SET stage_deadline=? WHERE id=?', due, slot.id);
  const claimId = id();
  statements.run(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    claimId,
    slot.id,
    'member-b',
    'submitted',
    now(),
    now(),
  );
  const reminders = createDeadlineReminderService({ ...statements, intervalMs: 60000 });
  try {
    assert.equal(reminders.enqueue('member-b'), 0);
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='deadline'",
      ).n,
      0,
    );
    statements.run("UPDATE claims SET status='revision' WHERE id=?", claimId);
    assert.equal(reminders.enqueue('member-b'), 2);
    assert.equal(reminders.enqueue('member-b'), 0);
    const titles = statements
      .all("SELECT title FROM notifications WHERE user_id='member-b' AND type='deadline'")
      .map((row) => row.title);
    assert.deepEqual(titles.sort(), ['任务即将截止', '岗位阶段目标即将到期'].sort());
  } finally {
    reminders.close();
    db.close();
  }
});
