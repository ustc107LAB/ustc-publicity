import assert from 'node:assert/strict';
import { join } from 'node:path';
import { onboardingKey } from '../web/onboarding.js';

export async function prepareReturningUser(page) {
  await page.addInitScript((keys) => {
    for (const key of keys) localStorage.setItem(key, 'done');
  }, ['minister', 'member-a', 'member-b'].map(onboardingKey));
}

async function step(page, id) {
  await page.locator(`#onboarding[data-step="${id}"][data-ready="true"]`).waitFor();
}
async function next(page, id, target = false) {
  await page.locator(target ? '[data-onboarding-target]' : '[data-tour="next"]').click();
  await step(page, id);
}
async function restored(page, hash) {
  await page.waitForFunction(
    (expected) =>
      !document.querySelector('#onboarding') &&
      location.hash === expected &&
      document.querySelector('#main h1'),
    hash,
  );
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}
async function finish(page) {
  for (let index = 0; index < 25 && (await page.locator('#onboarding').count()); index++) {
    await page.locator('#onboarding[data-ready="true"]').waitFor();
    await page.locator('[data-tour="next"]').click();
    await page.waitForFunction(
      () =>
        !document.querySelector('#onboarding') ||
        document.querySelector('#onboarding').dataset.ready === 'true',
    );
  }
  assert.equal(await page.locator('#onboarding').count(), 0);
}

export async function verifyBrowserOnboarding({ app, browser, base, dir }) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  const errors = [],
    writes = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() !== 'GET' && !/\/api\/(web\/demo|logout)$/.test(request.url()))
      writes.push(request.url());
  });
  const counts = () =>
    ['tasks', 'claims', 'submissions'].map(
      (table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    );
  const before = counts();
  try {
    await page.goto(base);
    await page.locator('[data-account="member-b"]').waitFor();
    assert.equal(await page.locator('#onboarding').count(), 0);
    await page.locator('[data-account="member-b"]').click();
    await step(page, 'hall');
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: width <= 390 ? 640 : 960 });
      await step(page, 'hall');
      await page.waitForFunction(() => {
        const target = document.querySelector('[data-onboarding-target]');
        const card = document.querySelector('.onboarding-card');
        if (!target || !card) return false;
        const a = target.getBoundingClientRect(),
          b = card.getBoundingClientRect();
        return (
          a.width > 0 &&
          b.left >= 0 &&
          b.right <= innerWidth &&
          b.top >= 0 &&
          b.bottom <= innerHeight
        );
      });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if ([390, 1440].includes(width))
        await page.screenshot({ path: join(dir, `onboarding-${width}.png`) });
    }
    await next(page, 'search', true);
    assert.equal(new URL(page.url()).hash, '#all');
    await page.locator('[data-onboarding-target]').fill('没有匹配的练习关键词');
    await page.locator('#cards .empty').waitFor();
    // Search rerenders the shell: the spotlight must follow the replacement input.
    assert.equal(await page.locator('[data-onboarding-target]').getAttribute('id'), 'search');
    await next(page, 'task');
    assert.equal(
      await page.locator('[data-onboarding-target]').getAttribute('data-action'),
      'task',
    );
    await next(page, 'claim', true);
    assert.match(new URL(page.url()).hash, /^#task\//);
    await page.screenshot({ path: join(dir, 'onboarding-claim.png') });
    await next(page, 'mine', true);
    assert.deepEqual(counts(), before, 'clicking the claim spotlight is a practice step');
    await next(page, 'my-task', true);
    await next(page, 'submit', true);
    await next(page, 'materials-nav', true);
    await next(page, 'materials', true);
    assert.equal(new URL(page.url()).hash, '#materials');
    assert.equal(
      await page.locator('[data-onboarding-target]').getAttribute('id'),
      'material-search',
    );
    await next(page, 'notifications');
    await next(page, 'profile', true);
    assert.equal(new URL(page.url()).hash, '#notifications');
    await next(page, 'replay', true);
    assert.equal(new URL(page.url()).hash, '#account');
    await page.locator('[data-tour="next"]').click();
    await restored(page, '#all');
    assert.deepEqual(counts(), before);
    assert.deepEqual(writes, []);
    await page.reload();
    await page.locator('.onboarding-entry').waitFor();
    assert.equal(await page.locator('#onboarding').count(), 0);
    await page.locator('.onboarding-entry').click();
    await step(page, 'hall');
    await page.keyboard.press('Tab');
    assert.ok(
      await page.evaluate(() =>
        document.activeElement.matches('[data-onboarding-target], #onboarding button'),
      ),
    );
    await page.keyboard.press('Escape');
    await restored(page, '#all');
    // Restoring the route and returning keyboard focus are separate async steps.
    // The native platform fixture can finish its render before restore()'s frame.
    await page.waitForFunction(
      () => document.querySelector('.onboarding-entry') === document.activeElement,
    );
    await page.locator('#search').fill('保留原来的筛选');
    await page.locator('#cards .empty').waitFor();
    await page.locator('.onboarding-entry').click();
    await step(page, 'hall');
    await next(page, 'search', true);
    await page.keyboard.press('Escape');
    await restored(page, '#all');
    assert.equal(await page.locator('#search').inputValue(), '保留原来的筛选');
    assert.match(await page.locator('#cards').textContent(), /暂无符合条件/);
    await page.locator('.profile-trigger').click();
    await page.locator('[name="nickname"]').fill('尚未保存的昵称');
    await page.locator('#main [data-action="onboarding"]').click();
    await step(page, 'hall');
    await next(page, 'search', true);
    await page.locator('[data-tour="skip"]').click();
    await restored(page, '#account');
    assert.equal(await page.locator('[name="nickname"]').inputValue(), '尚未保存的昵称');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-action="mobile-more"]').click();
    await page.locator('#dialog [data-action="onboarding"]').click();
    await step(page, 'hall');
    while ((await page.locator('#onboarding').getAttribute('data-step')) !== 'materials-more') {
      const id = await page.locator('#onboarding').getAttribute('data-step');
      await page.locator('[data-tour="next"]').click();
      await page.waitForFunction((previous) => {
        const el = document.querySelector('#onboarding');
        return el?.dataset.ready === 'true' && el.dataset.step !== previous;
      }, id);
    }
    await next(page, 'materials-nav', true);
    assert.equal(await page.locator('#dialog').evaluate((el) => el.open), true);
    assert.equal(
      await page.locator('[data-onboarding-target]').getAttribute('data-view'),
      'materials',
    );
    await page.setViewportSize({ width: 1440, height: 960 });
    await step(page, 'materials-nav');
    await page.waitForFunction(() => !document.querySelector('#dialog').open);
    assert.ok(
      await page
        .locator('[data-onboarding-target]')
        .evaluate((el) => Boolean(el.closest('.sidebar'))),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await step(page, 'materials-nav');
    await page.waitForFunction(() => document.querySelector('#dialog').open);
    await page.screenshot({ path: join(dir, 'onboarding-mobile-more.png') });
    await next(page, 'materials', true);
    await page.keyboard.press('Escape');
    await restored(page, '#account');
    assert.equal(await page.locator('#dialog').evaluate((el) => el.open), false);
    assert.ok(
      await page
        .locator('[data-action="mobile-more"]')
        .evaluate((el) => el === document.activeElement),
    );
    for (const account of ['member-a', 'minister']) {
      await page.locator('[data-action="logout"]').click();
      await page.locator(`[data-account="${account}"]`).click();
      await step(page, 'hall');
      await finish(page);
      await restored(page, '#all');
      await page.evaluate(() => (location.hash = '#account'));
    }
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="member-b"]').click();
    await page.locator('#cards').waitFor();
    assert.equal(await page.locator('#onboarding').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }

  const empty = await browser.newPage({ viewport: { width: 320, height: 568 } });
  try {
    await empty.addInitScript(() => {
      for (const method of ['getItem', 'setItem']) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function (key, ...args) {
          if (key.startsWith('publicity:onboarding:'))
            throw new DOMException('Blocked', 'SecurityError');
          return original.call(this, key, ...args);
        };
      }
    });
    await empty.route('**/api/tasks/page?**', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), items: [], total: 0, nextCursor: null },
      });
    });
    await empty.goto(base);
    await empty.locator('[data-account="member-b"]').click();
    await step(empty, 'hall');
    await next(empty, 'search');
    await next(empty, 'task');
    assert.match(await empty.locator('#onboarding-description').textContent(), /还没有任务/);
    await finish(empty);
    await restored(empty, '#all');
    await empty.evaluate(() => (location.hash = '#account'));
    await empty.locator('[data-action="logout"]').click();
    await empty.locator('[data-account="member-b"]').click();
    await empty.locator('#cards').waitFor();
    assert.equal(await empty.locator('#onboarding').count(), 0);
    await empty.evaluate(() => (location.hash = '#account'));
    await empty.locator('#main [data-action="onboarding"]').click();
    await step(empty, 'hall');
    await empty.evaluate(async () => {
      const { S } = await import('/state.js');
      S.me = null;
      const { renderAuth } = await import('/views/auth.js');
      renderAuth();
    });
    assert.equal(await empty.locator('#onboarding').count(), 0);
  } finally {
    await empty.close();
  }
}
