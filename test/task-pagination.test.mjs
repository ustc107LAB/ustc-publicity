import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';

test('任务分页在筛选和新增任务后保持总数与无重复游标', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-page-'));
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
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const minister = (await request('/api/web/demo', null, 'POST', { account: 'minister' })).cookie;
  const staff = (await request('/api/web/demo', null, 'POST', { account: 'member-b' })).cookie;
  for (let index = 0; index < 28; index++) {
    const created = await request('/api/tasks', minister, 'POST', {
      title: `分页样本-${String(index).padStart(2, '0')}`,
      description: '分页搜索验证',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '文案', capacity: 1, hours: 2 }],
    });
    assert.equal(created.status, 200);
  }
  const params = 'view=all&filter=%E5%85%A8%E9%83%A8';
  const first = await request('/api/tasks/page?' + params, minister);
  assert.equal(first.status, 200);
  assert.equal(first.data.items.length, 24);
  assert.ok(first.data.nextCursor);
  const second = await request(
    '/api/tasks/page?' + params + '&cursor=' + encodeURIComponent(first.data.nextCursor),
    minister,
  );
  assert.equal(second.status, 200);
  const allIds = [...first.data.items, ...second.data.items].map((task) => task.id);
  assert.equal(new Set(allIds).size, allIds.length);
  assert.equal(allIds.length, first.data.total);
  assert.equal(
    (await request('/api/tasks/page?view=all&q=%E5%88%86%E9%A1%B5%E6%A0%B7%E6%9C%AC-07', minister))
      .data.total,
    1,
  );
  assert.equal(
    (await request('/api/tasks/page?view=mine&filter=%E5%85%A8%E9%83%A8', staff)).data.total,
    0,
  );
  assert.equal(
    (await request('/api/tasks/page?view=managed&filter=%E5%85%A8%E9%83%A8', staff)).data.total,
    0,
  );
  assert.equal((await request('/api/tasks/page?view=all&cursor=bad', minister)).status, 400);
  const dashboard = (await request('/api/tasks/dashboard', minister)).data;
  const legacy = (await request('/api/tasks', minister)).data;
  assert.equal(
    dashboard.available,
    legacy.filter(
      (task) =>
        task.taskStatus === 'active' &&
        !task.complete &&
        !task.overdue &&
        task.filled < task.capacity,
    ).length,
  );
  const slotId = first.data.items[0].slots[0].id;
  const claim = await request(`/api/slots/${slotId}/claim`, staff, 'POST', {});
  assert.equal(claim.status, 200);
  const submitted = await request(`/api/claims/${claim.data.id}/submit`, staff, 'POST', {
    note: '分页统计中的成果',
    hours: 2,
  });
  assert.equal(submitted.status, 200);
  const managerDashboard = (await request('/api/tasks/dashboard', minister)).data;
  const staffDashboard = (await request('/api/tasks/dashboard', staff)).data;
  assert.equal(managerDashboard.pending, 1);
  assert.equal(staffDashboard.pending, 1);
  assert.equal(staffDashboard.inHand, 1);
  assert.equal(staffDashboard.mineHours, 2);
  assert.ok(
    managerDashboard.focus.some((item) => item.review && item.task.id === first.data.items[0].id),
  );
  const approved = await request(`/api/claims/${claim.data.id}/review`, minister, 'POST', {
    submissionId: submitted.data.submissionId,
    decision: 'approved',
    note: '',
  });
  assert.equal(approved.status, 200);
  const after = (await request('/api/tasks/dashboard', staff)).data;
  assert.equal(after.pending, 0);
  assert.equal(after.inHand, 0);
  assert.equal(after.mineHours, 2);
  assert.equal(after.completed, 1);
});
