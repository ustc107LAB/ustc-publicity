import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { createApp } from '../server/app.mjs';
import { currentMonthStart, shiftMonth } from '../web/views/month.js';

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
  const monthStart = new Date(Date.parse(dueAt) + 8 * 3600000).toISOString().slice(0, 7) + '-01';
  assert.equal((await request('/api/tasks/month?start=2026-09-22', member)).status, 400);
  assert.equal((await request('/api/tasks/month?start=2026-02-01', member)).status, 200);
  assert.equal((await fetch(base + '/api/tasks/month/export?start=' + monthStart)).status, 401);
  const unrelated = await request('/api/tasks', minister, 'POST', {
    title: '其他成员的任务',
    description: '不应出现在本人的月历',
    deadline: dueAt,
    slots: [{ name: '摄影', capacity: 1, hours: 2, stageDeadline: stageAt }],
  });
  assert.equal(unrelated.status, 200);
  assert.equal(
    (await request('/api/tasks/week?start=' + start, member)).data.events.some(
      (item) => item.taskId === unrelated.data.id,
    ),
    false,
  );
  assert.equal(
    (await request('/api/tasks/week?start=' + start, minister)).data.events.some(
      (item) => item.taskId === unrelated.data.id,
    ),
    true,
  );
  const month = await request('/api/tasks/month?start=' + monthStart, member);
  assert.equal(month.status, 200);
  const expectedKinds = events
    .filter((item) =>
      new Date(Date.parse(item.dueAt) + 8 * 3600000)
        .toISOString()
        .startsWith(monthStart.slice(0, 7)),
    )
    .map((item) => item.kind);
  assert.deepEqual(
    month.data.events.filter((item) => item.taskId === created.data.id).map((item) => item.kind),
    expectedKinds,
  );
  const stageMonth = new Date(Date.parse(stageAt) + 8 * 3600000).toISOString().slice(0, 7) + '-01';
  assert.equal(
    (await request('/api/tasks/month?start=' + stageMonth, member)).data.events.some(
      (item) => item.kind === 'stage' && item.taskId === created.data.id,
    ),
    true,
  );
  assert.equal(
    month.data.events.some((item) => item.taskId === unrelated.data.id),
    false,
  );
  const ownerMonth = await request('/api/tasks/month?start=' + monthStart, minister);
  assert.equal(
    ownerMonth.data.events.some((item) => item.taskId === unrelated.data.id),
    true,
  );
  const exportResponse = await fetch(base + '/api/tasks/month/export?start=' + monthStart, {
    headers: { Cookie: member },
  });
  assert.equal(exportResponse.status, 200);
  assert.match(exportResponse.headers.get('content-type'), /spreadsheetml/);
  assert.match(exportResponse.headers.get('content-disposition'), /\.xlsx/);
  const workbook = unzipSync(new Uint8Array(await exportResponse.arrayBuffer()));
  assert.match(new TextDecoder().decode(workbook['xl/workbook.xml']), /月度安排/);
  const sheet = new TextDecoder().decode(workbook['xl/worksheets/sheet1.xml']);
  assert.match(sheet, /下周专题/);
  assert.doesNotMatch(sheet, /其他成员的任务/);
  assert.match(currentMonthStart(Date.parse(dueAt)), /^20\d{2}-\d{2}-01$/);
  assert.equal(shiftMonth('2026-12-01', 1), '2027-01-01');
  const oldClientUpdate = {
    title: input.title,
    description: input.description + '。',
    deadline: dueAt,
    slots: [{ id: detail.slots[0].id, name: '撰稿', capacity: 1, hours: 2 }],
  };
  assert.equal((await request(detailPath, minister, 'PUT', oldClientUpdate)).status, 200);
  assert.equal((await request(detailPath, minister)).data.slots[0].stage_deadline, stageAt);
});
