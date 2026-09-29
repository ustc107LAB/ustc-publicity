import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { openStore, id, now, createStatements, seedDemo } from '../server/store.mjs';
import { notify } from '../server/notifications.mjs';
import { canRecruit, matchesTask } from '../web/task-model.js';
import { draftKey, snapshotForm } from '../web/drafts.js';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-ux-'));
  const app = createApp({ demo: true, database: ':memory:', uploadDir: join(dir, 'uploads') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const login = async (account) =>
    (await request('/api/web/demo', null, 'POST', { account })).cookie;
  return { ...app, request, login };
}
const taskInput = (title = 'UX task') => ({
  title,
  description: 'Original brief',
  deadline: new Date(Date.now() + 86400000).toISOString(),
  slots: [{ name: 'Writing', capacity: 2, hours: 2 }],
});

test('personal completion, recruitment and pending review are independent filters', () => {
  const task = {
    ...taskInput(),
    taskStatus: 'active',
    status: '待审核',
    complete: false,
    overdue: false,
    filled: 1,
    capacity: 2,
    mine: [{ status: 'approved' }],
  };
  assert.equal(matchesTask(task, 'mine', '已验收'), true);
  assert.equal(matchesTask(task, 'mine', '待审核'), false);
  assert.equal(matchesTask(task, 'all', '待认领'), true);
  assert.equal(canRecruit({ ...task, deadline: new Date(Date.now() - 1).toISOString() }), false);
  assert.equal(canRecruit({ ...task, taskStatus: 'withdrawn' }), false);
  assert.equal(matchesTask({ ...task, mine: [{ status: 'revision' }] }, 'mine', '需修改'), true);
});

test('draft keys isolate users, tasks and copies and snapshots exclude secrets and file bytes', () => {
  const field = (name, value, type = 'text') => ({ name, value, type, closest: () => null });
  const form = {
    dataset: { form: 'submit', id: 'claim-a' },
    elements: [
      field('note', 'Draft'),
      field('password', 'secret', 'password'),
      field('attachments', 'bytes', 'file'),
    ],
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  assert.notEqual(draftKey(form, 'alice'), draftKey(form, 'bob'));
  assert.equal(draftKey({ ...form, dataset: { form: 'password' } }, 'alice'), null);
  assert.deepEqual(snapshotForm(form).fields, { note: ['Draft'] });
});

test('linked materials, task changes, review queue and period statistics preserve permission boundaries', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a'),
    staff = await f.login('member-b');
  const material = {
    category: 'requirement',
    title: 'Writing rules',
    description: 'Editorial standard',
    link: 'https://example.com/rules',
    pinned: true,
    audience: '文案,编辑',
  };
  assert.equal((await f.request('/api/materials', staff, 'POST', material)).status, 403);
  const created = await f.request('/api/materials', minister, 'POST', material);
  assert.equal(created.status, 200);
  const materials = (await f.request('/api/materials', staff)).data;
  assert.equal(materials[0].pinned, 1);
  assert.equal(materials[0].audience, '文案,编辑');
  const task = await f.request('/api/tasks', vice, 'POST', {
    ...taskInput(),
    materialIds: [created.data.id],
  });
  assert.equal(task.status, 200);
  let detail = (await f.request('/api/tasks/' + task.data.id, vice)).data;
  assert.equal(detail.materials[0].id, created.data.id);
  const claim = (await f.request('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {}))
    .data;
  let update = {
    ...taskInput(),
    description: 'Updated brief',
    deadline: new Date(Date.now() + 172800000).toISOString(),
    slots: detail.slots.map(({ id, name, capacity, hours }) => ({ id, name, capacity, hours })),
  };
  assert.equal((await f.request('/api/tasks/' + task.data.id, vice, 'PUT', update)).status, 200);
  detail = (await f.request('/api/tasks/' + task.data.id, staff)).data;
  assert.equal(detail.materials[0].id, created.data.id, 'legacy updates preserve associations');
  let notifications = (await f.request('/api/notifications?type=change', staff)).data.items;
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].content, /Original|截止时间从/);
  assert.match(notifications[0].content, /工作要求已更新/);
  await f.request('/api/tasks/' + task.data.id, vice, 'PUT', update);
  assert.equal(
    (await f.request('/api/notifications?type=change', staff)).data.items.length,
    1,
    'unchanged saves do not notify',
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim.id + '/submit', staff, 'POST', {
        note: 'First version',
        hours: 2,
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/reviews', staff)).data.length, 0);
  const queue = (await f.request('/api/reviews', vice)).data;
  assert.equal(queue.length, 1);
  assert.equal(queue[0].note, 'First version');
  assert.equal(queue[0].claimId, claim.id);
  const submissionId = queue[0].submissionId;
  assert.equal(
    (
      await f.request('/api/claims/' + claim.id + '/review', minister, 'POST', {
        submissionId,
        decision: 'revision',
        note: 'Please cite sources',
      })
    ).status,
    200,
  );
  await f.request('/api/claims/' + claim.id + '/submit', staff, 'POST', {
    note: 'Added sources',
    hours: 3,
  });
  const latest = (await f.request('/api/reviews', vice)).data[0];
  assert.equal(latest.previousNote, 'Please cite sources');
  assert.equal(latest.version, 2);
  assert.equal(
    (
      await f.request('/api/claims/' + claim.id + '/review', vice, 'POST', {
        submissionId,
        decision: 'approved',
      })
    ).status,
    409,
  );
  await f.request('/api/claims/' + claim.id + '/review', vice, 'POST', {
    submissionId: latest.submissionId,
    decision: 'approved',
  });
  const notice = (await f.request('/api/notifications?type=review', staff)).data.items.find(
    (item) => item.type === 'review-approved',
  );
  assert.equal(notice.claimId, claim.id);
  assert.equal(notice.submissionId, latest.submissionId);
  const allStats = (await f.request('/api/stats', minister)).data.find(
    (item) => item.id === 'member-b',
  );
  assert.equal(allStats.actualHours, 3);
  const oldStats = (
    await f.request('/api/stats?from=2020-01-01&to=2020-01-31', minister)
  ).data.find((item) => item.id === 'member-b');
  assert.equal(oldStats.actualHours, 0);
  assert.equal((await f.request('/api/stats?from=2026-02-30&to=2026-03-01', minister)).status, 400);
  assert.equal((await f.request('/api/stats?from=2020-01-01&to=2020-01-31', staff)).status, 403);
  update = { ...update, materialIds: [] };
  await f.request('/api/tasks/' + task.data.id, vice, 'PUT', update);
  assert.equal((await f.request('/api/tasks/' + task.data.id, staff)).data.materials.length, 0);
  const other = await f.request('/api/tasks', minister, 'POST', taskInput('Minister task'));
  const otherDetail = (await f.request('/api/tasks/' + other.data.id, staff)).data;
  const otherClaim = (
    await f.request('/api/slots/' + otherDetail.slots[0].id + '/claim', staff, 'POST', {})
  ).data;
  await f.request('/api/claims/' + otherClaim.id + '/submit', staff, 'POST', {
    note: 'Private pending note',
    hours: 1,
  });
  assert.equal(
    (await f.request('/api/reviews', vice)).data.length,
    0,
    'vice cannot read another manager pending work',
  );
  assert.equal((await f.request('/api/reviews', minister)).data.length, 1);
});

test('notification cursor pages retain older records across read changes and remain user scoped', async (t) => {
  const f = await fixture(t),
    staff = await f.login('member-b'),
    vice = await f.login('member-a');
  const { run } = createStatements(f.db);
  for (let i = 0; i < 123; i++)
    notify(run, {
      userId: 'member-b',
      type: 'task-updated',
      title: 'Change ' + i,
      content: 'test',
      dedupeKey: 'ux:' + i,
    });
  notify(run, {
    userId: 'member-a',
    type: 'task-updated',
    title: 'Private',
    content: 'private',
    dedupeKey: 'private',
  });
  const first = (await f.request('/api/notifications?limit=50', staff)).data;
  assert.equal(first.items.length, 50);
  assert.equal(first.unread, 123);
  await f.request('/api/notifications/' + first.items[0].id + '/read', staff, 'POST', {});
  const second = (
    await f.request(
      '/api/notifications?limit=50&cursor=' + encodeURIComponent(first.nextCursor),
      staff,
    )
  ).data;
  const third = (
    await f.request(
      '/api/notifications?limit=50&cursor=' + encodeURIComponent(second.nextCursor),
      staff,
    )
  ).data;
  assert.equal(
    new Set([...first.items, ...second.items, ...third.items].map((item) => item.id)).size,
    123,
  );
  assert.equal(third.nextCursor, null);
  assert.equal(
    (await f.request('/api/notifications?unread=1&type=change', staff)).data.unread,
    122,
  );
  assert.equal((await f.request('/api/notifications', vice)).data.items.length, 1);
  assert.equal((await f.request('/api/notifications?cursor=bad', staff)).status, 400);
  assert.equal((await f.request('/api/notifications?limit=999', staff)).status, 400);
});

test('version 7 upgrade retains existing accounts, task records, materials and notifications', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-ux-migration-')),
    path = join(dir, 'old.sqlite');
  try {
    const db = openStore(path);
    seedDemo(db);
    const materialId = id();
    db.prepare(
      'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      materialId,
      'requirement',
      'Old rules',
      '',
      'https://example.com',
      'minister',
      now(),
      now(),
    );
    notify(createStatements(db).run, {
      userId: 'member-b',
      type: 'assignment',
      title: 'Old notice',
      content: 'Keep',
      dedupeKey: 'old',
    });
    const users = db.prepare('SELECT * FROM users ORDER BY id').all(),
      tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
    db.exec(
      `DROP TABLE task_materials; ALTER TABLE work_materials DROP COLUMN pinned; ALTER TABLE work_materials DROP COLUMN audience; ALTER TABLE notifications DROP COLUMN claim_id; ALTER TABLE notifications DROP COLUMN submission_id; DROP INDEX idx_notifications_page; PRAGMA user_version=7;`,
    );
    db.close();
    const upgraded = openStore(path);
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 28);
    assert.deepEqual(upgraded.prepare('SELECT * FROM users ORDER BY id').all(), users);
    const upgradedTasks = upgraded.prepare('SELECT * FROM tasks ORDER BY id').all();
    assert.deepEqual(
      upgradedTasks.map(({ original_creator_id, original_creator_name, ...rest }) => rest),
      tasks.map(({ original_creator_id, original_creator_name, ...rest }) => rest),
    );
    assert.ok(upgradedTasks.every((task) => task.original_creator_id === task.created_by));
    assert.equal(
      upgraded.prepare('SELECT pinned FROM work_materials WHERE id=?').get(materialId).pinned,
      0,
    );
    assert.equal(upgraded.prepare('SELECT title FROM notifications').get().title, 'Old notice');
    assert.equal(upgraded.prepare('PRAGMA foreign_key_check').all().length, 0);
    upgraded.close();
    const reopened = openStore(path);
    assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM users').get().n, 3);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
