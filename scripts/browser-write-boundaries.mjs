import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { transaction } from '../server/store.mjs';
import { prepareReturningUser } from './browser-onboarding.mjs';

// Real HTTP responses are held at the browser boundary to reproduce late pages.
export async function verifyBrowserWriteBoundaries({ app, browser, base, dir }) {
  const stamp = new Date().toISOString(),
    deadline = new Date(Date.now() + 86400000).toISOString();
  const historyTaskId = randomUUID();
  transaction(app.db, () => {
    for (let index = 0; index < 31; index++) {
      const taskId = index === 30 ? historyTaskId : randomUUID(),
        slotId = randomUUID();
      app.db
        .prepare(
          'INSERT INTO tasks (id,title,description,deadline,reference,created_by,created_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(
          taskId,
          index === 30 ? '已退出的历史参与边界' : `晚到分页边界-${index}`,
          '隔离浏览器回归',
          deadline,
          '',
          'member-a',
          stamp,
        );
      app.db
        .prepare('INSERT INTO slots (id,task_id,name,capacity,hours) VALUES (?,?,?,?,?)')
        .run(slotId, taskId, '文案', 1, 2);
      app.db
        .prepare(
          'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        )
        .run(randomUUID(), slotId, 'member-a', index === 30 ? 'withdrawn' : 'active', stamp, stamp);
      if (index === 30)
        app.db.prepare('UPDATE slots SET deleted_at=? WHERE id=?').run(stamp, slotId);
    }
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await prepareReturningUser(page);
  page.setDefaultTimeout(10000);
  const errors = [];
  const draftRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/drafts'))
      draftRequests.push({
        method: request.method(),
        expectedRevision: request.postDataJSON()?.expectedRevision,
      });
  });
  page.on('response', async (response) => {
    if (response.url().includes('/api/drafts'))
      draftRequests.push({
        status: response.status(),
        revision: (await response.json().catch(() => ({}))).revision,
      });
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  const gate = Promise.withResolvers(),
    captured = Promise.withResolvers(),
    fulfilled = Promise.withResolvers();
  try {
    await page.goto(base);
    await page.locator('[data-account="member-a"]').click();
    await page.locator('#cards').waitFor();
    await page.evaluate(() => (location.hash = '#mine'));
    await page.locator('[data-action="tasks-more"]').waitFor();
    await page.route('**/api/tasks/page?**', async (route) => {
      if (!new URL(route.request().url()).searchParams.has('cursor')) return route.continue();
      const response = await route.fetch();
      captured.resolve(await response.json());
      await gate.promise;
      await route.fulfill({ response }).catch(() => {}); // Navigation may already have aborted it.
      fulfilled.resolve();
    });
    await page.locator('[data-action="tasks-more"]').click();
    const oldPage = await captured.promise;
    assert.ok(
      oldPage.items.some((task) => task.mine.some((claim) => claim.user_id === 'member-a')),
    );
    await page.evaluate(() => (location.hash = '#account'));
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="member-b"]').click();
    await page.locator('#cards').waitFor();
    await page.evaluate(() => (location.hash = '#mine'));
    await page.locator('#cards').waitFor();
    await page.waitForFunction(
      () => location.hash === '#mine' && document.querySelector('#search'),
    );
    const before = await page.evaluate(async () =>
      (await import('/state.js')).S.tasks.map((task) => task.id),
    );
    gate.resolve();
    await fulfilled.promise;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const after = await page.evaluate(async () => {
      const { S } = await import('/state.js');
      return {
        owner: S.me.id,
        ids: S.tasks.map((task) => task.id),
        claims: S.tasks.flatMap((task) => task.mine.map((claim) => claim.user_id)),
      };
    });
    assert.equal(after.owner, 'member-b');
    assert.deepEqual(after.ids, before);
    assert.ok(after.claims.every((id) => id === 'member-b'));
    await page.unroute('**/api/tasks/page?**');

    await page.evaluate(() => (location.hash = '#account'));
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="member-a"]').click();
    await page.locator('#cards').waitFor();
    await page.evaluate(() => (location.hash = '#mine/history'));
    await page.locator('#cards').waitFor();
    await page.locator('#search').fill('已退出的历史参与边界');
    await page.locator('.task-card').filter({ hasText: '已退出的历史参与边界' }).waitFor();
    assert.match(await page.locator('#cards').textContent(), /已退出/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(dir, 'mobile-participation-history.png'), fullPage: true });
    await page.locator('#cards [data-action="task"]').click();
    await page.locator('.back').click();
    await page.waitForFunction(
      () => location.hash === '#mine/history' && document.querySelector('#search'),
    );
    assert.equal(await page.locator('#search').inputValue(), '已退出的历史参与边界');

    await page.evaluate(() => (location.hash = '#all'));
    await page.locator('[data-action="create"]').click();
    await page.waitForFunction(
      () => document.querySelector('form[data-form="create"]')?._remoteLoaded,
    );
    const url = base + '/api/drafts?key=create:new';
    const original = await (await page.request.get(url)).json();
    const remoteContent = { fields: { title: ['另一设备的版本'] }, slots: [], files: [] };
    assert.equal(
      (
        await page.request.put(url, {
          data: { content: remoteContent, expectedRevision: original.revision },
        })
      ).status(),
      200,
    );
    await page.locator('#dialog [name="title"]').fill('本机版本');
    await page.locator('[data-draft-choice="local"]').waitFor();
    await page.locator('#dialog [name="title"]').fill('本机继续输入');
    await page.waitForTimeout(650); // Cross the 500ms autosave debounce.
    const unchanged = await (await page.request.get(url)).json();
    assert.equal(unchanged.content.fields.title[0], '另一设备的版本');
    assert.equal(await page.locator('[data-draft-choice="local"]').count(), 1);
    await page.locator('[data-draft-choice="local"]').click();
    await page.waitForFunction(() =>
      document.querySelector('.draft-status').textContent.includes('草稿已同步'),
    );
    assert.equal(
      (await (await page.request.get(url)).json()).content.fields.title[0],
      '本机继续输入',
    );
    const savedLocal = await (await page.request.get(url)).json();
    assert.equal(
      (
        await page.request.put(url, {
          data: {
            content: { fields: { title: ['选择账号版本'] }, slots: [], files: [] },
            expectedRevision: savedLocal.revision,
          },
        })
      ).status(),
      200,
    );
    await page.locator('#dialog [name="title"]').fill('第二次本机修改');
    await page.locator('[data-draft-choice="remote"]').waitFor();
    await page.locator('[data-draft-choice="remote"]').click();
    assert.equal(await page.locator('#dialog [name="title"]').inputValue(), '选择账号版本');
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(
      'Browser boundary state:',
      await page.evaluate(() => ({
        hash: location.hash,
        draftStatus: document.querySelector('.draft-status')?.textContent,
        formError: document.querySelector('#dialog .form-error')?.textContent,
        formReady: document.querySelector('#dialog form')?._draftReady,
        draftKey: document.querySelector('#dialog form')?._remoteDraftKey,
        choiceForm: Boolean(document.querySelector('[data-draft-choice="local"]')?.closest('form')),
      })),
      errors,
      draftRequests,
    );
    throw error;
  } finally {
    gate.resolve();
    await page.close();
  }
}
