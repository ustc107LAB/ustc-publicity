import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';

async function fixture(t, options = {}) {
  const app = createApp({ demo: true, ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  async function request(path, cookie, method = 'GET', data) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: res.status,
      data: await res.json(),
      cookie: res.headers.get('set-cookie')?.split(';')[0],
    };
  }
  async function login(account) {
    const r = await request('/api/web/demo', null, 'POST', { account });
    assert.equal(r.status, 200);
    return r.cookie;
  }
  return { ...app, request, login };
}
const payload = (title = '测试任务') => ({
  title,
  description: '交付一篇有出处的科普文案及草稿链接。',
  deadline: new Date(Date.now() + 86400000).toISOString(),
  slots: [{ name: '文案', capacity: 1, hours: 2 }],
});
async function task(f, admin) {
  const r = await f.request('/api/tasks', admin, 'POST', payload());
  assert.equal(r.status, 200);
  return (await f.request('/api/tasks/' + r.data.id, admin)).data;
}
const work = { note: '初稿完成', link: 'https://example.com/draft', hours: 2.5 };

test('authentication, server-side minister permission, logout and content validation', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-b');
  assert.equal((await f.request('/api/tasks')).status, 401);
  assert.equal(
    (await f.request('/api/tasks', m, 'POST', { ...payload(), role: 'admin' })).status,
    403,
  );
  assert.equal((await f.request('/api/stats', m)).status, 403);
  assert.equal(
    (await f.request('/api/tasks', a, 'POST', { ...payload(), reference: 'javascript:alert(1)' }))
      .status,
    400,
  );
  assert.equal(
    (await f.request('/api/tasks', a, 'POST', { ...payload(), deadline: 'invalid' })).status,
    400,
  );
  assert.equal(
    (
      await f.request('/api/tasks', a, 'POST', {
        ...payload(),
        slots: [{ name: '文案', capacity: 1.2, hours: 2 }],
      })
    ).status,
    400,
  );
  await f.request('/api/logout', m, 'POST');
  assert.equal((await f.request('/api/me', m)).status, 401);
});

test('vice minister manages only self-published tasks and reviews retain the reviewer', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a'),
    staff = await f.login('member-b');
  const ownCreated = await f.request('/api/tasks', vice, 'POST', payload('副部长负责的任务'));
  assert.equal(ownCreated.status, 200);
  assert.equal(
    (
      await f.request('/api/tasks/' + ownCreated.data.id + '/withdraw', vice, 'POST', {
        reason: '副部长不能撤回任务',
      })
    ).status,
    403,
  );
  const ownForMinister = (await f.request('/api/tasks/' + ownCreated.data.id, minister)).data;
  const ministerUpdate = {
    title: '部长已查看的副部长任务',
    description: ownForMinister.description,
    reference: ownForMinister.reference,
    deadline: ownForMinister.deadline,
    slots: ownForMinister.slots.map((slot) => ({
      id: slot.id,
      name: slot.name,
      capacity: slot.capacity,
      hours: slot.hours,
    })),
  };
  assert.equal(
    (await f.request('/api/tasks/' + ownCreated.data.id, minister, 'PUT', ministerUpdate)).status,
    200,
  );
  const own = (await f.request('/api/tasks/' + ownCreated.data.id, vice)).data;
  assert.equal(
    (
      await f.request('/api/slots/' + own.slots[0].id + '/assign', vice, 'POST', {
        studentId: 'DM00000003',
      })
    ).status,
    200,
  );
  const ownAfterAssignment = (await f.request('/api/tasks/' + ownCreated.data.id, vice)).data;
  const ownClaim = ownAfterAssignment.slots[0].claims.find((claim) => claim.user_id === 'member-b');
  assert.equal(
    (await f.request('/api/claims/' + ownClaim.id + '/submit', staff, 'POST', work)).status,
    200,
  );
  const submittedOwn = (await f.request('/api/tasks/' + own.id, vice)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + ownClaim.id + '/review', vice, 'POST', {
        decision: 'approved',
        submissionId: submittedOwn.id,
      })
    ).status,
    200,
  );
  const reviewed = (await f.request('/api/tasks/' + own.id, staff)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(reviewed.reviewer_nickname, '林同学');
  assert.equal(reviewed.reviewer_position, '副部长');

  const ministerCreated = await f.request(
    '/api/tasks',
    minister,
    'POST',
    payload('部长负责的任务'),
  );
  const ministerTask = (await f.request('/api/tasks/' + ministerCreated.data.id, minister)).data;
  const deniedUpdate = {
    title: '越权修改',
    description: ministerTask.description,
    reference: ministerTask.reference,
    deadline: ministerTask.deadline,
    slots: ministerTask.slots.map((slot) => ({
      id: slot.id,
      name: slot.name,
      capacity: slot.capacity,
      hours: slot.hours,
    })),
  };
  assert.equal(
    (await f.request('/api/tasks/' + ministerTask.id, vice, 'PUT', deniedUpdate)).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/slots/' + ministerTask.slots[0].id + '/assign', vice, 'POST', {
        studentId: 'DM00000003',
      })
    ).status,
    403,
  );
  assert.equal((await f.request('/api/tasks', staff, 'POST', payload('干事越权任务'))).status, 403);
  const otherClaim = await f.request(
    '/api/slots/' + ministerTask.slots[0].id + '/claim',
    staff,
    'POST',
    {},
  );
  assert.equal(otherClaim.status, 200);
  assert.equal(
    (await f.request('/api/claims/' + otherClaim.data.id + '/submit', staff, 'POST', work)).status,
    200,
  );
  const otherSubmission = (await f.request('/api/tasks/' + ministerTask.id, minister)).data.slots[0]
    .claims[0].submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + otherClaim.data.id + '/review', vice, 'POST', {
        decision: 'approved',
        submissionId: otherSubmission.id,
      })
    ).status,
    403,
  );
  assert.equal((await f.request('/api/stats', vice)).status, 403);
});

test('two concurrent members cannot overbook the last slot; repeat claim is rejected', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a'),
    n = await f.login('member-b'),
    d = await task(f, a);
  const path = '/api/slots/' + d.slots[0].id + '/claim';
  const results = await Promise.all([
    f.request(path, m, 'POST', {}),
    f.request(path, n, 'POST', {}),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = results[0].status === 200 ? m : n;
  assert.equal((await f.request(path, winner, 'POST', {})).status, 409);
  const current = (await f.request('/api/tasks/' + d.id, a)).data;
  assert.equal(current.slots[0].filled, 1);
});

test('submission, revision, stale review, acceptance and cumulative workload', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a'),
    n = await f.login('member-b'),
    d = await task(f, a);
  const claim = (await f.request('/api/slots/' + d.slots[0].id + '/claim', m, 'POST', {})).data.id;
  assert.equal((await f.request('/api/claims/' + claim + '/submit', n, 'POST', work)).status, 403);
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/submit', m, 'POST', {
        ...work,
        link: 'file:///private',
      })
    ).status,
    400,
  );
  assert.equal(
    (await f.request('/api/claims/' + claim + '/submit', m, 'POST', work)).data.version,
    1,
  );
  assert.equal((await f.request('/api/claims/' + claim + '/submit', m, 'POST', work)).status, 409);
  const first = (await f.request('/api/tasks/' + d.id, a)).data.slots[0].claims[0].submissions[0];
  assert.equal(
    (await f.request('/api/tasks/' + d.id, n)).data.slots[0].claims[0].submissions.length,
    0,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', m, 'POST', {
        decision: 'approved',
        submissionId: first.id,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', a, 'POST', {
        decision: 'revision',
        submissionId: first.id,
        note: '',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', a, 'POST', {
        decision: 'revision',
        submissionId: first.id,
        note: '补充出处',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/submit', m, 'POST', {
        ...work,
        note: '补充了来源',
        hours: 3,
      })
    ).data.version,
    2,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', a, 'POST', {
        decision: 'approved',
        submissionId: first.id,
      })
    ).status,
    409,
  );
  const second = (await f.request('/api/tasks/' + d.id, a)).data.slots[0].claims[0].submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', a, 'POST', {
        decision: 'approved',
        submissionId: second.id,
      })
    ).status,
    200,
  );
  const final = (await f.request('/api/tasks/' + d.id, m)).data.slots[0].claims[0];
  assert.equal(final.status, 'approved');
  assert.equal(final.submissions.length, 2);
  assert.equal(final.submissions[1].review_note, '补充出处');
  const stats = (await f.request('/api/stats', a)).data.find((u) => u.id === 'member-a');
  assert.equal(stats.completed, 1);
  assert.equal(stats.actualHours, 3);
  assert.equal(stats.active, 0);
  assert.equal((await f.request('/api/tasks', a)).data.find((x) => x.id === d.id).status, '已完成');
  assert.equal(
    (await f.request('/api/claims/' + claim + '/withdraw', m, 'POST', { reason: '退出' })).status,
    409,
  );
});

test('withdrawal needs a reason, releases capacity and retains history', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a'),
    n = await f.login('member-b'),
    d = await task(f, a);
  const path = '/api/slots/' + d.slots[0].id + '/claim',
    c = (await f.request(path, m, 'POST', {})).data.id;
  assert.equal((await f.request('/api/claims/' + c + '/withdraw', m, 'POST', {})).status, 400);
  assert.equal(
    (await f.request('/api/claims/' + c + '/withdraw', n, 'POST', { reason: '冒用' })).status,
    403,
  );
  assert.equal(
    (await f.request('/api/claims/' + c + '/withdraw', m, 'POST', { reason: '课程时间冲突' }))
      .status,
    200,
  );
  assert.equal((await f.request(path, n, 'POST', {})).status, 200);
  const current = (await f.request('/api/tasks/' + d.id, a)).data;
  assert.equal(current.slots[0].claims.length, 2);
  assert.equal(current.slots[0].filled, 1);
  assert(current.events.some((e) => e.detail.includes('课程时间冲突')));
});

test('only ministers can cancel an unsubmitted claim, preserving history and notifying the member', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a'),
    member = await f.login('member-b'),
    d = await task(f, minister);
  const path = '/api/slots/' + d.slots[0].id + '/claim',
    firstClaim = (await f.request(path, member, 'POST', {})).data.id;
  assert.equal(
    (
      await f.request('/api/claims/' + firstClaim + '/cancel', vice, 'POST', {
        reason: '副部长不能取消',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + firstClaim + '/cancel', minister, 'POST', {
        reason: '工作安排调整',
      })
    ).status,
    200,
  );
  let detail = (await f.request('/api/tasks/' + d.id, minister)).data,
    cancelled = detail.slots[0].claims.find((claim) => claim.id === firstClaim);
  assert.equal(cancelled.status, 'withdrawn');
  assert.equal(cancelled.cancelled_by_task, 0);
  assert.equal(cancelled.cancelled_by_manager, 1);
  assert.equal(detail.slots[0].filled, 0);
  assert(detail.events.some((event) => event.action === '取消成员认领'));
  const notifications = (await f.request('/api/notifications', member)).data;
  assert.equal(notifications.items[0].type, 'claim-cancelled');
  assert(notifications.items[0].content.includes('工作安排调整'));

  const secondClaim = (await f.request(path, member, 'POST', {})).data.id;
  assert.equal(
    (await f.request('/api/claims/' + secondClaim + '/submit', member, 'POST', work)).status,
    200,
  );
  assert.equal(
    (await f.request('/api/claims/' + secondClaim + '/cancel', minister, 'POST', {})).status,
    409,
  );
  detail = (await f.request('/api/tasks/' + d.id, minister)).data;
  assert.equal(detail.slots[0].filled, 1);
});

test('past deadlines stop new claims but allow existing members to submit late', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a'),
    d = await task(f, a);
  const c = (await f.request('/api/slots/' + d.slots[0].id + '/claim', m, 'POST', {})).data.id;
  f.db.prepare('UPDATE tasks SET deadline=? WHERE id=?').run('2020-01-01T00:00:00.000Z', d.id);
  assert.equal(
    (await f.request('/api/slots/' + d.slots[0].id + '/claim', a, 'POST', {})).status,
    409,
  );
  assert.equal((await f.request('/api/claims/' + c + '/submit', m, 'POST', work)).status, 200);
});

test('existing task databases migrate task status and assistant history schema without losing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-task-migration-')),
    database = join(dir, 'state.sqlite'),
    old = new DatabaseSync(database);
  old.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
    deadline TEXT NOT NULL, reference TEXT NOT NULL, created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  old.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY, openid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    role TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  old.exec(`CREATE TABLE sessions (
    hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
  )`);
  old
    .prepare('INSERT INTO users VALUES (?,?,?,?,?)')
    .run('legacy-minister', 'legacy:minister', '旧部长', 'admin', '2026-01-01T00:00:00.000Z');
  old
    .prepare('INSERT INTO sessions VALUES (?,?,?)')
    .run('legacy-session', 'legacy-minister', Date.now());
  old.exec(`CREATE TABLE claims (
    id TEXT PRIMARY KEY, slot_id TEXT NOT NULL, user_id TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  old
    .prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?)')
    .run(
      'legacy-task',
      '历史任务',
      '旧数据库中的任务',
      '2030-01-01T00:00:00.000Z',
      '',
      'legacy',
      '2026-01-01T00:00:00.000Z',
    );
  old.close();
  const migrated = openStore(database);
  const legacyTask = migrated.prepare('SELECT id,status FROM tasks').get();
  assert.equal(legacyTask.id, 'legacy-task');
  assert.equal(legacyTask.status, 'active');
  const legacyMinister = migrated
    .prepare('SELECT position,access_role FROM users WHERE id=?')
    .get('legacy-minister');
  assert.equal(legacyMinister.position, '部长');
  assert.equal(legacyMinister.access_role, 'minister');
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  assert.equal(migrated.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.equal(
    migrated
      .prepare('PRAGMA table_info(users)')
      .all()
      .some((column) => column.name === 'openid'),
    false,
  );
  assert(
    migrated
      .prepare('PRAGMA table_info(claims)')
      .all()
      .some((column) => column.name === 'cancelled_by_task'),
  );
  assert(
    migrated
      .prepare('PRAGMA table_info(claims)')
      .all()
      .some((column) => column.name === 'cancelled_by_manager'),
  );
  assert(
    migrated
      .prepare('PRAGMA table_info(users)')
      .all()
      .some((column) => column.name === 'avatar_attachment_id'),
  );
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 12);
  assert(
    migrated
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_attachments'")
      .get(),
  );
  assert(
    migrated
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assistant_messages'")
      .get(),
  );
  assert(
    migrated
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='assistant_conversations'",
      )
      .get(),
  );
  assert(
    migrated
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='assistant_provider_settings'",
      )
      .get(),
  );
  assert(
    migrated
      .prepare('PRAGMA table_info(assistant_messages)')
      .all()
      .some((column) => column.name === 'conversation_id'),
  );
  migrated.close();
  rmSync(dir, { recursive: true, force: true });
});

test('single assistant history migrates into one named conversation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-assistant-migration-')),
    database = join(dir, 'state.sqlite'),
    old = new DatabaseSync(database);
  old.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL,
      student_id TEXT, nickname TEXT NOT NULL DEFAULT '', position TEXT NOT NULL DEFAULT '干事',
      status TEXT NOT NULL DEFAULT 'approved', access_role TEXT NOT NULL DEFAULT 'staff',
      avatar_attachment_id TEXT
    );
    CREATE TABLE assistant_messages (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, sources_json TEXT NOT NULL DEFAULT '[]',
      actions_json TEXT NOT NULL DEFAULT '[]', mode TEXT NOT NULL DEFAULT 'workspace',
      created_at TEXT NOT NULL
    );
    PRAGMA user_version=3;
  `);
  old
    .prepare(
      `INSERT INTO users
        (id,name,role,created_at,student_id,nickname,position,status,access_role)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'member-history',
      '历史成员',
      'member',
      '2026-01-01T00:00:00.000Z',
      'PB25000000',
      '历史成员',
      '干事',
      'approved',
      'staff',
    );
  old
    .prepare('INSERT INTO assistant_messages VALUES (?,?,?,?,?,?,?,?)')
    .run(
      'message-user',
      'member-history',
      'user',
      '旧对话的第一个问题',
      '[]',
      '[]',
      'workspace',
      '2026-01-02T00:00:00.000Z',
    );
  old
    .prepare('INSERT INTO assistant_messages VALUES (?,?,?,?,?,?,?,?)')
    .run(
      'message-assistant',
      'member-history',
      'assistant',
      '旧对话回答',
      '[]',
      '[]',
      'workspace',
      '2026-01-02T00:00:01.000Z',
    );
  old.close();

  const migrated = openStore(database);
  const conversation = migrated
    .prepare('SELECT * FROM assistant_conversations WHERE user_id=?')
    .get('member-history');
  assert.equal(conversation.title, '旧对话的第一个问题');
  assert.equal(
    migrated
      .prepare('SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id=?')
      .get(conversation.id).n,
    2,
  );
  assert.equal(migrated.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 12);
  migrated.close();
  rmSync(dir, { recursive: true, force: true });
});

test('version 5 assistant usage adds provider source before creating its index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-assistant-usage-migration-')),
    database = join(dir, 'state.sqlite'),
    old = new DatabaseSync(database);
  old.exec(`
    CREATE TABLE assistant_usage (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, conversation_id TEXT,
      model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL,
      completion_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO assistant_usage VALUES
      ('legacy-usage','legacy-user',NULL,'legacy-model',10,5,15,'completed','2026-01-01T00:00:00.000Z');
    PRAGMA user_version=5;
  `);
  old.close();

  const migrated = openStore(database);
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 12);
  assert(
    migrated
      .prepare('PRAGMA table_info(assistant_usage)')
      .all()
      .some((column) => column.name === 'provider_source'),
  );
  assert.equal(
    migrated.prepare('SELECT provider_source FROM assistant_usage WHERE id=?').get('legacy-usage')
      .provider_source,
    'personal',
  );
  assert(
    migrated
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_assistant_usage_provider'",
      )
      .get(),
  );
  assert.equal(migrated.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  migrated.close();
  rmSync(dir, { recursive: true, force: true });
});

test('task managers can delete slots without current claims, including withdrawn claims', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a'),
    n = await f.login('member-b');
  const created = await f.request('/api/tasks', a, 'POST', {
    ...payload('可调整任务'),
    slots: [
      { name: '文案', capacity: 2, hours: 2 },
      { name: '摄影', capacity: 1, hours: 2 },
      { name: '剪辑', capacity: 1, hours: 2 },
      { name: '配图', capacity: 1, hours: 2 },
      { name: '校对', capacity: 1, hours: 2 },
    ],
  });
  assert.equal(created.status, 200);
  let detail = (await f.request('/api/tasks/' + created.data.id, a)).data,
    slot = detail.slots.find((item) => item.name === '文案'),
    editingSlot = detail.slots.find((item) => item.name === '剪辑'),
    layoutSlot = detail.slots.find((item) => item.name === '配图'),
    proofingSlot = detail.slots.find((item) => item.name === '校对'),
    update = {
      title: '调整后的任务',
      description: '更新了需求、人数和截止时间。',
      reference: 'https://example.com/reference',
      deadline: new Date(Date.now() + 2 * 86400000).toISOString(),
      slots: [
        { id: slot.id, name: '文案与校对', capacity: 2, hours: 3 },
        { id: editingSlot.id, name: '剪辑', capacity: 1, hours: 2 },
        { id: layoutSlot.id, name: '配图', capacity: 1, hours: 2 },
        { id: proofingSlot.id, name: '校对', capacity: 1, hours: 2 },
      ],
    };
  assert.equal((await f.request('/api/tasks/' + created.data.id, m, 'PUT', update)).status, 403);
  assert.equal((await f.request('/api/tasks/' + created.data.id, a, 'PUT', update)).status, 200);
  detail = (await f.request('/api/tasks/' + created.data.id, a)).data;
  slot = detail.slots.find((item) => item.id === slot.id);
  editingSlot = detail.slots.find((item) => item.id === editingSlot.id);
  layoutSlot = detail.slots.find((item) => item.id === layoutSlot.id);
  proofingSlot = detail.slots.find((item) => item.id === proofingSlot.id);
  assert.equal(detail.title, '调整后的任务');
  assert.equal(detail.slots.length, 4);
  assert.equal(slot.capacity, 2);
  assert.equal(
    detail.slots.some((item) => item.name === '摄影'),
    false,
  );
  const withdrawnClaim = await f.request('/api/slots/' + editingSlot.id + '/claim', m, 'POST', {});
  assert.equal(withdrawnClaim.status, 200);
  assert.equal(
    (
      await f.request('/api/claims/' + withdrawnClaim.data.id + '/withdraw', m, 'POST', {
        reason: '不再需要剪辑岗位',
      })
    ).status,
    200,
  );
  const cancelledClaim = await f.request('/api/slots/' + layoutSlot.id + '/claim', n, 'POST', {});
  assert.equal(cancelledClaim.status, 200);
  assert.equal(
    (await f.request('/api/claims/' + cancelledClaim.data.id + '/cancel', a, 'POST', {})).status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/tasks/' + created.data.id, a, 'PUT', {
        ...update,
        slots: [
          { id: slot.id, name: '文案与校对', capacity: 2, hours: 3 },
          { id: proofingSlot.id, name: '校对', capacity: 1, hours: 2 },
        ],
      })
    ).status,
    200,
  );
  detail = (await f.request('/api/tasks/' + created.data.id, a)).data;
  slot = detail.slots.find((item) => item.id === slot.id);
  proofingSlot = detail.slots.find((item) => item.id === proofingSlot.id);
  assert.equal(detail.slots.length, 2);
  assert.equal(
    detail.slots.some((item) => item.id === editingSlot.id),
    false,
  );
  assert.equal(
    detail.slots.some((item) => item.id === layoutSlot.id),
    false,
  );
  assert.equal(
    (await f.request('/api/slots/' + slot.id + '/assign', a, 'POST', { studentId: 'DM00000002' }))
      .status,
    200,
  );
  assert.equal(
    (await f.request('/api/slots/' + slot.id + '/assign', a, 'POST', { studentId: 'DM00000003' }))
      .status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/slots/' + slot.id + '/assign', a, 'POST', {
        studentId: 'not-a-student-id',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request('/api/tasks/' + created.data.id, a, 'PUT', {
        ...update,
        slots: [
          { id: slot.id, name: '文案与校对', capacity: 1, hours: 3 },
          { id: proofingSlot.id, name: '校对', capacity: 1, hours: 2 },
        ],
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request('/api/tasks/' + created.data.id, a, 'PUT', {
        ...update,
        slots: [{ id: proofingSlot.id, name: '校对', capacity: 1, hours: 2 }],
      })
    ).status,
    409,
  );
  const assigned = (await f.request('/api/tasks/' + created.data.id, m)).data.slots.find(
    (item) => item.id === slot.id,
  ).claims[0];
  assert.equal(assigned.user_id, 'member-a');
  assert.equal(
    (await f.request('/api/claims/' + assigned.id + '/submit', m, 'POST', work)).status,
    200,
  );
  const mine = (await f.request('/api/tasks', m)).data.find((item) => item.id === created.data.id);
  assert.equal(mine.mineHours, 2.5);
  assert(
    (await f.request('/api/tasks/' + created.data.id, a)).data.events.some(
      (event) => event.action === '指派岗位',
    ),
  );

  const recalled = await f.request('/api/tasks', a, 'POST', payload('待撤回任务'));
  assert.equal(
    (
      await f.request('/api/tasks/' + recalled.data.id + '/withdraw', a, 'POST', {
        reason: '活动取消',
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/tasks/' + recalled.data.id, a)).data.status, 'withdrawn');
  assert.equal((await f.request('/api/tasks/' + recalled.data.id, a, 'PUT', update)).status, 409);
  assert.equal(
    (await f.request('/api/tasks/' + recalled.data.id + '/assignable-members', a)).status,
    409,
  );
  const recalledSlot = (await f.request('/api/tasks/' + recalled.data.id, a)).data.slots[0];
  assert.equal(
    (await f.request('/api/slots/' + recalledSlot.id + '/claim', n, 'POST', {})).status,
    409,
  );

  const completed = await f.request('/api/tasks', a, 'POST', payload('已结项任务'));
  const completedSlot = (await f.request('/api/tasks/' + completed.data.id, a)).data.slots[0];
  const claim = (await f.request('/api/slots/' + completedSlot.id + '/claim', m, 'POST', {})).data
    .id;
  await f.request('/api/claims/' + claim + '/submit', m, 'POST', work);
  const submitted = (await f.request('/api/tasks/' + completed.data.id, a)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + claim + '/review', a, 'POST', {
        decision: 'approved',
        submissionId: submitted.id,
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/tasks/' + completed.data.id, a, 'PUT', update)).status, 409);
  assert.equal(
    (await f.request('/api/tasks/' + completed.data.id + '/withdraw', a, 'POST', {})).status,
    409,
  );
});

test('recall archives unfinished work and in-app notifications reach the assigned member', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-a');
  const created = await f.request('/api/tasks', a, 'POST', {
    ...payload('通知与归档测试'),
    deadline: new Date(Date.now() + 6 * 3600000).toISOString(),
  });
  const slot = (await f.request('/api/tasks/' + created.data.id, a)).data.slots[0];
  const assigned = await f.request('/api/slots/' + slot.id + '/assign', a, 'POST', {
    studentId: 'DM00000002',
  });
  assert.equal(assigned.status, 200);
  // Listing work also creates one de-duplicated 24-hour deadline reminder.
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  assert.equal(
    (await f.request('/api/claims/' + assigned.data.id + '/submit', m, 'POST', work)).status,
    200,
  );
  const submission = (await f.request('/api/tasks/' + created.data.id, a)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + assigned.data.id + '/review', a, 'POST', {
        decision: 'revision',
        submissionId: submission.id,
        note: '请补充来源',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/tasks/' + created.data.id + '/withdraw', a, 'POST', {
        reason: '临时取消',
      })
    ).status,
    200,
  );
  const archived = (await f.request('/api/tasks/' + created.data.id, a)).data.slots[0].claims[0];
  assert.equal(archived.status, 'withdrawn');
  assert.equal(archived.cancelled_by_task, 1);
  const mine = (await f.request('/api/tasks', m)).data.find((item) => item.id === created.data.id);
  assert.equal(mine.mine.length, 0);
  const notifications = (await f.request('/api/notifications', m)).data;
  assert.equal(notifications.unread, 4);
  assert.deepEqual(notifications.items.map((item) => item.type).sort(), [
    'assignment',
    'deadline',
    'review-revision',
    'task-withdrawn',
  ]);
  const notification = notifications.items[0];
  assert.equal(
    (await f.request('/api/notifications/' + notification.id + '/read', m, 'POST', {})).status,
    200,
  );
  assert.equal((await f.request('/api/notifications/read-all', m, 'POST', {})).status, 200);
  assert.equal((await f.request('/api/notifications', m)).data.unread, 0);
});

test('submitting a result notifies the task owner, and self-submissions stay silent', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-b');
  const ownerPending = async () =>
    (await f.request('/api/notifications', a)).data.items.filter(
      (item) => item.type === 'review-pending',
    );
  const created = await f.request('/api/tasks', a, 'POST', payload('负责人待审核通知'));
  const slot = (await f.request('/api/tasks/' + created.data.id, a)).data.slots[0];
  const claim = await f.request('/api/slots/' + slot.id + '/claim', m, 'POST', {});
  assert.equal(claim.status, 200);
  assert.equal(
    (await f.request('/api/claims/' + claim.data.id + '/submit', m, 'POST', work)).status,
    200,
  );
  const pending = await ownerPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].taskId, created.data.id);
  assert.equal(pending[0].readAt, null);
  assert.match(pending[0].content, /文案/);
  assert.match(pending[0].content, /陈同学/);
  assert.equal(
    (await f.request('/api/notifications', m)).data.items.filter(
      (item) => item.type === 'review-pending',
    ).length,
    0,
  );
  // A reviewer submitting on their own task is not notified about themselves.
  const ownTask = await f.request('/api/tasks', a, 'POST', payload('部长自交的任务'));
  const ownSlot = (await f.request('/api/tasks/' + ownTask.data.id, a)).data.slots[0];
  const ownClaim = await f.request('/api/slots/' + ownSlot.id + '/claim', a, 'POST', {});
  assert.equal(ownClaim.status, 200);
  assert.equal(
    (await f.request('/api/claims/' + ownClaim.data.id + '/submit', a, 'POST', work)).status,
    200,
  );
  assert.equal((await ownerPending()).length, 1);
});

test('read notifications can be deleted one by one or cleared, unread ones stay', async (t) => {
  const f = await fixture(t),
    a = await f.login('minister'),
    m = await f.login('member-b');
  const created = await f.request('/api/tasks', a, 'POST', {
    ...payload('通知删除测试'),
    deadline: new Date(Date.now() + 6 * 3600000).toISOString(),
  });
  const slot = (await f.request('/api/tasks/' + created.data.id, a)).data.slots[0];
  assert.equal(
    (await f.request('/api/slots/' + slot.id + '/assign', a, 'POST', { studentId: 'DM00000003' }))
      .status,
    200,
  );
  // Listing work twice still writes a single deduplicated deadline reminder.
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  let list = (await f.request('/api/notifications', m)).data;
  assert.equal(list.unread, 2);
  assert.deepEqual(list.items.map((item) => item.type).sort(), ['assignment', 'deadline']);
  const assignment = list.items.find((item) => item.type === 'assignment'),
    deadline = list.items.find((item) => item.type === 'deadline');
  assert.equal(
    (await f.request('/api/notifications/' + assignment.id + '/delete', m, 'POST', {})).status,
    409,
  );
  // Another member cannot delete it even after it is read.
  assert.equal(
    (await f.request('/api/notifications/' + assignment.id + '/read', m, 'POST', {})).status,
    200,
  );
  assert.equal(
    (await f.request('/api/notifications/' + assignment.id + '/delete', a, 'POST', {})).status,
    404,
  );
  assert.equal(
    (await f.request('/api/notifications/' + assignment.id + '/delete', m, 'POST', {})).status,
    200,
  );
  list = (await f.request('/api/notifications', m)).data;
  assert.equal(list.items.length, 1);
  assert.equal(list.unread, 1);
  // A deleted reminder keeps its dedupe key, so reloading the task list does not revive it.
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  assert.equal((await f.request('/api/notifications', m)).data.items.length, 1);
  assert.equal(
    (await f.request('/api/notifications/' + deadline.id + '/read', m, 'POST', {})).status,
    200,
  );
  assert.equal(
    (await f.request('/api/notifications/delete-read', m, 'POST', {})).data.deleted > 0,
    true,
  );
  assert.equal((await f.request('/api/tasks', m)).status, 200);
  list = (await f.request('/api/notifications', m)).data;
  assert.equal(list.items.length, 0);
  assert.equal(list.unread, 0);
  assert.equal(
    (
      await f.request(
        '/api/notifications/12345678-1234-1234-1234-123456789abc/delete',
        m,
        'POST',
        {},
      )
    ).status,
    404,
  );
});

test('disk persistence survives restart including audit history', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-task-test-')),
    database = join(dir, 'state.sqlite');
  // Explicit teardown order: stop servers and close SQLite before removing temp files.
  const first = createApp({ database, demo: true });
  const before = first.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  first.db.close();
  const second = createApp({ database, demo: true });
  assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before);
  assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 3);
  second.db.close();
  rmSync(database, { force: true });
  rmSync(join(dir, 'uploads'), { recursive: true, force: true });
  rmdirSync(dir);
});
