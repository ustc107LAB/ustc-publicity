import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { weekCalendar } from '../web/views/week.js';

test('stage deadlines appear in the Beijing week and survive legacy edits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-week-'));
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
    return (await request('/api/web/demo', null, 'POST', { account })).cookie;
  }
  const minister = await login('minister');
  const member = await login('member-b');
  const today = new Date(Date.now() + 8 * 3600000);
  const day = today.getUTCDay() || 7;
  const monday = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - day + 8),
  );
  const start = monday.toISOString().slice(0, 10);
  const dueAt = new Date(monday.getTime() + 4 * 86400000 - 8 * 3600000).toISOString();
  const stageAt = new Date(monday.getTime() + 2 * 86400000 - 8 * 3600000).toISOString();
  const input = {
    title: '下周专题',
    description: '先出初稿，再完成整稿',
    deadline: dueAt,
    slots: [{ name: '撰稿', capacity: 1, hours: 2, stageDeadline: stageAt }],
  };
  assert.equal((await request('/api/tasks/week?start=2026-09-22', member)).status, 400);
  assert.equal(
    (
      await request('/api/tasks', minister, 'POST', {
        ...input,
        slots: [{ ...input.slots[0], stageDeadline: 'bad' }],
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request('/api/tasks', minister, 'POST', {
        ...input,
        slots: [
          { ...input.slots[0], stageDeadline: new Date(Date.parse(dueAt) + 3600000).toISOString() },
        ],
      })
    ).status,
    400,
  );
  const created = await request('/api/tasks', minister, 'POST', input);
  assert.equal(created.status, 200);
  const detailPath = '/api/tasks/' + created.data.id;
  const detail = (await request(detailPath, minister)).data;
  assert.equal(detail.slots[0].stage_deadline, stageAt);
  assert.equal(
    (await request('/api/slots/' + detail.slots[0].id + '/claim', member, 'POST', {})).status,
    200,
  );
  const week = await request('/api/tasks/week?start=' + start, member);
  assert.equal(week.status, 200);
  const events = week.data.events.filter((item) => item.taskId === created.data.id);
  assert.deepEqual(
    events.map((item) => item.kind),
    ['stage', 'task'],
  );
  assert.equal(events[0].mine, 1);
  assert.equal(events[0].slotName, '撰稿');
  const calendar = weekCalendar(events, start);
  assert.match(calendar.filename, /\.ics$/);
  assert.match(calendar.content, /BEGIN:VCALENDAR\r\n/);
  assert.equal((calendar.content.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.match(calendar.content, /SUMMARY:下周专题/);
  const oldClientUpdate = {
    title: input.title,
    description: input.description + '。',
    deadline: dueAt,
    slots: [{ id: detail.slots[0].id, name: '撰稿', capacity: 1, hours: 2 }],
  };
  assert.equal((await request(detailPath, minister, 'PUT', oldClientUpdate)).status, 200);
  assert.equal((await request(detailPath, minister)).data.slots[0].stage_deadline, stageAt);
});
