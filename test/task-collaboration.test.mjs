import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { openStore, seedDemo } from '../server/store.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-collaboration-'));
  const app = createApp({ demo: true, database: ':memory:', uploadDir: join(dir, 'uploads') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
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
  async function login(account) {
    const response = await request('/api/web/demo', null, 'POST', { account });
    assert.equal(response.status, 200);
    return response.cookie;
  }
  return { app, base, request, login };
}

test('checklist, edit conflicts, private discussion and approved showcase keep their boundaries', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const draft = {
    title: '活动海报',
    description: '交付海报和源文件',
    deadline: new Date(Date.now() + 2 * 86400000).toISOString(),
    slots: [{ name: '设计', capacity: 1, hours: 3 }],
    checklist: ['成品预览图', '可编辑源文件'],
  };
  const created = await f.request('/api/tasks', minister, 'POST', draft);
  assert.equal(created.status, 200);
  const path = '/api/tasks/' + created.data.id;
  const first = (await f.request(path, minister)).data;
  assert.equal(first.revision, 1);
  assert.deepEqual(first.checklist, draft.checklist);
  const update = {
    ...draft,
    title: '正式活动海报',
    slots: first.slots.map(({ id, name, capacity, hours }) => ({ id, name, capacity, hours })),
    revision: first.revision,
  };
  const multipartUpdate = new FormData();
  for (const key of ['title', 'description', 'deadline']) multipartUpdate.set(key, update[key]);
  multipartUpdate.set('slots', JSON.stringify(update.slots));
  multipartUpdate.set('checklist', JSON.stringify(update.checklist));
  multipartUpdate.set('revision', String(update.revision));
  assert.equal(
    (
      await fetch(f.base + path, {
        method: 'PUT',
        headers: { Cookie: minister },
        body: multipartUpdate,
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.request(path, minister, 'PUT', { ...update, title: '过期的修改' })).status,
    409,
  );
  const current = (await f.request(path, minister)).data;
  assert.equal(current.title, '正式活动海报');
  assert.equal(current.revision, 2);
  const claim = await f.request('/api/slots/' + current.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(claim.status, 200);
  const submitPath = '/api/claims/' + claim.data.id + '/submit';
  const work = { note: '已制作', hours: 3 };
  assert.equal((await f.request(submitPath, staff, 'POST', work)).status, 400);
  assert.equal(
    (await f.request(submitPath, staff, 'POST', { ...work, checklistDone: ['成品预览图'] })).status,
    400,
  );
  assert.equal(
    (await f.request(submitPath, staff, 'POST', { ...work, checklistDone: draft.checklist }))
      .status,
    200,
  );
  const submission = (await f.request(path, minister)).data.slots[0].claims[0].submissions[0];
  assert.deepEqual(submission.checklist, draft.checklist);
  const commentPath = path + '/comments';
  assert.equal(
    (
      await f.request(commentPath, vice, 'POST', {
        submissionId: submission.id,
        content: '我能看这版吗？',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request(commentPath, minister, 'POST', {
        submissionId: submission.id,
        content: '请确认海报中的日期',
        recipientId: 'member-a',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request(commentPath, minister, 'POST', {
        submissionId: submission.id,
        content: '请确认海报中的日期',
        recipientId: 'member-b',
      })
    ).status,
    200,
  );
  assert.equal((await f.request(path, staff)).data.comments.length, 1);
  assert.equal((await f.request(path, vice)).data.comments.length, 0);
  assert.equal(
    (await f.request('/api/notifications', staff)).data.items.some(
      (item) => item.type === 'task-comment',
    ),
    true,
  );
  assert.equal(
    (await f.request('/api/showcase', staff)).data.items.some(
      (item) => item.submissionId === submission.id,
    ),
    false,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/review', minister, 'POST', {
        decision: 'approved',
        submissionId: submission.id,
      })
    ).status,
    200,
  );
  assert.equal((await f.request(path, vice)).data.comments.length, 1);
  assert.equal(
    (await f.request('/api/showcase/' + submission.id, staff, 'PUT', { featured: true })).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/showcase/' + submission.id, minister, 'PUT', {
        channel: '学院公众号',
        url: 'https://example.com/poster',
        publishedAt: '2026-09-26',
        note: '源文件已归档',
        featured: true,
      })
    ).status,
    200,
  );
  const showcase = await f.request('/api/showcase?q=正式活动&featured=1', staff);
  assert.equal(showcase.status, 200);
  assert.equal(showcase.data.items[0].submissionId, submission.id);
  assert.equal(showcase.data.items[0].publishedUrl, 'https://example.com/poster');
  assert.equal(showcase.data.items[0].canManage, false);
  assert.equal((await f.request('/api/showcase?semester=invalid', staff)).status, 400);
});

test('version 12 workspaces gain collaboration tables without changing existing task records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-collaboration-migration-'));
  const path = join(dir, 'workspace.sqlite');
  const old = openStore(path);
  seedDemo(old);
  const before = old.prepare('SELECT id,title FROM tasks ORDER BY id').all();
  old.exec(`DROP TABLE task_comments;
    DROP TABLE published_works;
    ALTER TABLE tasks DROP COLUMN revision;
    ALTER TABLE tasks DROP COLUMN checklist_json;
    ALTER TABLE submissions DROP COLUMN checklist_json;
    ALTER TABLE submissions DROP COLUMN change_summary;
    PRAGMA user_version=12;`);
  old.close();
  const upgraded = openStore(path);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 15);
    assert.deepEqual(upgraded.prepare('SELECT id,title FROM tasks ORDER BY id').all(), before);
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n, 0);
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM published_works').get().n, 0);
    assert.equal(
      upgraded.prepare('SELECT checklist_json FROM tasks LIMIT 1').get().checklist_json,
      '[]',
    );
  } finally {
    upgraded.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('revisions retain a separate change summary beside the previous review request', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '科普稿',
    description: '核对事实来源',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
  });
  const detail = (await f.request('/api/tasks/' + created.data.id, staff)).data;
  const claim = await f.request('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/submit', staff, 'POST', {
        note: '初稿',
        hours: 2,
      })
    ).status,
    200,
  );
  let latest = (await f.request('/api/tasks/' + created.data.id, minister)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/review', minister, 'POST', {
        submissionId: latest.id,
        decision: 'revision',
        note: '补充事实出处',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/submit', staff, 'POST', {
        note: '修订稿',
        changeSummary: '已为两处数据补充出处',
        hours: 3,
      })
    ).status,
    200,
  );
  const queue = (await f.request('/api/reviews', minister)).data;
  assert.equal(queue[0].previousNote, '补充事实出处');
  assert.equal(queue[0].changeSummary, '已为两处数据补充出处');
  latest = (await f.request('/api/tasks/' + created.data.id, minister)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(latest.change_summary, '已为两处数据补充出处');
});
