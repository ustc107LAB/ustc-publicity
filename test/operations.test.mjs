import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { createDeadlineReminderService } from '../server/deadline-reminders.mjs';
import { createStatements, id, now, openStore, seedDemo, transaction } from '../server/store.mjs';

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
  assert.deepEqual(metrics.body.assistant, {
    reservedTokens: 0,
    unlimitedInFlight: false,
    unlimitedStartedAt: null,
  });
  assert.ok(metrics.body.requests >= 3);
  const operations = await request('/api/admin/operations', 'GET', undefined, setup.cookie);
  assert.equal(operations.status, 200);
  assert.deepEqual(operations.body.assistant, metrics.body.assistant);
  assert.equal(operations.body.backup.enabled, false);
  assert.ok(operations.body.databaseBytes > 0);
  assert.equal(operations.body.attachments.count, 0);
  assert.equal(operations.body.blockers.count, 0);
  assert.equal(operations.body.providerErrors.count, 0);
  assert.ok(operations.body.release.version);
  assert.equal(operations.body.restoreDrill, null);
  assert.equal(
    (await request('/api/admin/operations/restore-drill', 'POST', { note: '无效' })).status,
    401,
  );
  assert.equal(
    (
      await request(
        '/api/admin/operations/restore-drill',
        'POST',
        { note: '隔离环境恢复后抽查账号和附件正常' },
        setup.cookie,
      )
    ).status,
    200,
  );
  assert.match(
    (await request('/api/admin/operations', 'GET', undefined, setup.cookie)).body.restoreDrill.note,
    /抽查账号/,
  );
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
  const reminders = createDeadlineReminderService({ db, ...statements, intervalMs: 60000 });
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

test('原生只读请求跳过启动扫描，任务列表仍可按需补做提醒', () => {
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
  const reminders = createDeadlineReminderService({
    db,
    ...statements,
    intervalMs: 60000,
    startupScan: false,
  });
  try {
    assert.equal(
      statements.get("SELECT COUNT(*) AS n FROM notifications WHERE type='deadline'").n,
      0,
    );
    assert.equal(reminders.enqueueIfStale('member-b'), 1);
    assert.equal(
      statements.get("SELECT COUNT(*) AS n FROM notifications WHERE type='deadline'").n,
      1,
    );
    assert.equal(reminders.enqueueIfStale('member-b'), 0);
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
  const reminders = createDeadlineReminderService({ db, ...statements, intervalMs: 60000 });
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

test('免打扰时段暂缓站内截止提醒和每日摘要', () => {
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  const task = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1');
  const slot = statements.get(
    'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
    task.id,
  );
  const beijing = new Date(Date.now() + 8 * 3600000).toISOString().slice(11, 16);
  const minute = (Number(beijing.slice(0, 2)) * 60 + Number(beijing.slice(3)) + 1) % 1440;
  const end = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  statements.run(
    'UPDATE tasks SET deadline=? WHERE id=?',
    new Date(Date.now() + 3600000).toISOString(),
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
    'INSERT INTO notification_preferences (user_id,deadline_mode,daily_digest,quiet_start,quiet_end,updated_at) VALUES (?,?,?,?,?,?)',
    'member-b',
    'all',
    1,
    beijing,
    end,
    now(),
  );
  const reminders = createDeadlineReminderService({ db, ...statements, intervalMs: 60000 });
  try {
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type IN ('deadline','daily-digest')",
      ).n,
      0,
    );
    statements.run(
      "UPDATE notification_preferences SET quiet_start='',quiet_end='' WHERE user_id='member-b'",
    );
    assert.equal(reminders.enqueue('member-b'), 1);
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='daily-digest'",
      ).n,
      1,
    );
  } finally {
    reminders.close();
    db.close();
  }
});

test('版本 25 数据升级保留定位意见并补齐已确认和受阻时间', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-migrate-26-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'workspace.sqlite');
  const db = openStore(file);
  seedDemo(db);
  const task = db.prepare('SELECT id FROM tasks LIMIT 1').get();
  const slot = db.prepare('SELECT id FROM slots WHERE task_id=? LIMIT 1').get(task.id);
  const claimId = id();
  db.prepare(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at,blocker_reason) VALUES (?,?,?,?,?,?,?)',
  ).run(claimId, slot.id, 'member-b', 'active', now(), now(), '等待素材');
  const commentId = id();
  db.prepare(
    'INSERT INTO task_comments (id,task_id,user_id,content,created_at,anchor_type,resolved_at) VALUES (?,?,?,?,?,?,?)',
  ).run(commentId, task.id, 'minister', '检查日期', now(), 'text', now());
  db.exec('PRAGMA user_version = 25');
  db.close();
  const migrated = openStore(file);
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 29);
    assert.equal(
      migrated
        .prepare('SELECT resolution_status AS status FROM task_comments WHERE id=?')
        .get(commentId).status,
      'confirmed',
    );
    assert.ok(
      migrated.prepare('SELECT blocker_since AS since FROM claims WHERE id=?').get(claimId).since,
    );
  } finally {
    migrated.close();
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
  const reminders = createDeadlineReminderService({ db, ...statements, intervalMs: 60000 });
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

test('截止提醒把整轮扫描的写入合并成一个事务，请求路径的补偿扫描按作用域节流', () => {
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  const { run, all } = statements;
  // One claim per task for three different members, all inside the 24 hour window, so a
  // single scan has three reminders to write.
  const members = ['member-a', 'member-b', 'minister'];
  const seen = new Set();
  const picked = [];
  for (const slot of all('SELECT id,task_id FROM slots ORDER BY rowid')) {
    if (seen.has(slot.task_id)) continue;
    seen.add(slot.task_id);
    picked.push(slot);
  }
  const due = new Date(Date.now() + 20 * 3600000).toISOString();
  picked.forEach((slot, index) => {
    run('UPDATE tasks SET deadline=? WHERE id=?', due, slot.task_id);
    run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      id(),
      slot.id,
      members[index],
      'active',
      now(),
      now(),
    );
  });

  let begins = 0;
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (/^\s*BEGIN/i.test(sql)) begins += 1;
    return exec(sql);
  };
  const reminders = createDeadlineReminderService({ db, ...statements, intervalMs: 600000 });
  try {
    assert.equal(
      all("SELECT COUNT(*) AS n FROM notifications WHERE type='deadline'")[0].n,
      3,
      'each member should receive one reminder',
    );
    // Previously every reminder was its own autocommit INSERT, and each commit was an
    // fsync under synchronous=FULL. One transaction for the whole scan is the fix.
    assert.equal(begins, 1, `the scan must commit once, saw ${begins} transactions`);

    // The list endpoint's compensating scan is throttled per scope, so repeatedly opening
    // the task list no longer re-runs the whole scan.
    assert.equal(reminders.enqueueIfStale('member-a'), 0);
    assert.equal(reminders.enqueueIfStale('member-a'), 0);
    assert.equal(begins, 1, 'a throttled call must not open a transaction');
  } finally {
    reminders.close();
    db.close();
  }
});

test('WAL 保留 FULL 同步级别，提醒批处理不降低提交持久性', (t) => {
  // journal_mode=WAL is a no-op for :memory:, so the file-backed case is what matters.
  const dir = mkdtempSync(join(tmpdir(), 'ustc-pragma-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = openStore(join(dir, 'pragma.sqlite'));
  try {
    assert.equal(file.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    // 1 = NORMAL, 2 = FULL (the SQLite default that applied here before).
    assert.equal(file.prepare('PRAGMA synchronous').get().synchronous, 2);
  } finally {
    file.close();
  }
  const memory = openStore(':memory:');
  try {
    assert.equal(memory.prepare('PRAGMA synchronous').get().synchronous, 2);
  } finally {
    memory.close();
  }
});

test('transaction() 支持嵌套调用并保留原始错误', () => {
  const db = openStore(':memory:');
  try {
    const outer = transaction(db, () => {
      db.prepare("INSERT INTO workspace_settings (setting_key,value) VALUES ('outer','1')").run();
      // A nested call joins the outer transaction instead of issuing a second BEGIN,
      // which SQLite would reject.
      transaction(db, () => {
        db.prepare("INSERT INTO workspace_settings (setting_key,value) VALUES ('inner','1')").run();
      });
      return 'done';
    });
    assert.equal(outer, 'done');
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM workspace_settings').get().n,
      2,
      'both rows commit with the outer transaction',
    );

    const failure = new Error('boom');
    assert.throws(
      () =>
        transaction(db, () => {
          db.prepare(
            "INSERT INTO workspace_settings (setting_key,value) VALUES ('rolled','1')",
          ).run();
          throw failure;
        }),
      (error) => error === failure,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM workspace_settings WHERE setting_key='rolled'").get().n,
      0,
      'the failing transaction rolls back',
    );
    // The connection is reusable afterwards.
    assert.equal(
      transaction(db, () => 'again'),
      'again',
    );
  } finally {
    db.close();
  }
});
