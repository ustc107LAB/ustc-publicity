import assert from 'node:assert/strict';
import { join } from 'node:path';
import { onboardingKey } from '../web/onboarding.js';

// Other browser suites exercise returning users; the tour has its own fresh context below.
export async function prepareReturningUser(page) {
  await page.addInitScript((keys) => {
    for (const key of keys) localStorage.setItem(key, 'done');
  }, ['minister', 'member-a', 'member-b'].map(onboardingKey));
}

export async function verifyBrowserOnboarding({ app, browser, base, dir }) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  const writes = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() !== 'GET' && !/\/api\/(web\/demo|logout)$/.test(request.url()))
      writes.push(request.url());
  });
  const tour = page.locator('#onboarding');
  const next = page.locator('[data-tour="next"]');
  const counts = () =>
    ['tasks', 'claims', 'submissions'].map(
      (table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    );
  const before = counts();
  try {
    await page.goto(base);
    await page.locator('[data-account="member-b"]').waitFor();
    assert.equal(await tour.count(), 0, 'no tour before authentication');
    await page.locator('[data-account="member-b"]').click();
    await tour.waitFor();
    assert.equal(await tour.locator('.onboarding-count').textContent(), '1 / 5');
    assert.equal(await tour.getAttribute('aria-labelledby'), 'onboarding-title');
    assert.equal(await page.locator('[data-tour="previous"]').isDisabled(), true);
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: width <= 390 ? 640 : 960 });
      assert.ok(await tour.evaluate((el) => el.scrollWidth <= el.clientWidth));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if ([390, 1440].includes(width))
        await page.screenshot({ path: join(dir, `onboarding-${width}.png`) });
    }
    await next.click();
    assert.match(await tour.locator('h2').textContent(), /任务大厅/);
    await page.locator('[data-tour="previous"]').click();
    assert.match(await tour.locator('h2').textContent(), /欢迎/);
    for (let index = 1; index < 5; index++) await next.click();
    assert.equal(await next.textContent(), '开始使用');
    await next.click();
    assert.equal(await tour.count(), 0);
    assert.deepEqual(counts(), before, 'reading the tour must not write work records');
    assert.deepEqual(writes, []);
    assert.equal(
      await page.evaluate((key) => localStorage.getItem(key), onboardingKey('member-b')),
      'done',
    );
    await page.reload();
    await page.locator('.onboarding-entry').waitFor();
    assert.equal(await tour.count(), 0, 'completed tour stays closed after reload');
    await page.locator('.onboarding-entry').click();
    await tour.waitFor();
    await page.keyboard.press('Tab');
    assert.ok(await tour.evaluate((el) => el.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    assert.equal(await tour.count(), 0);
    assert.ok(
      await page.locator('.onboarding-entry').evaluate((el) => el === document.activeElement),
    );

    await page.locator('.profile-trigger').click();
    await page.locator('[name="nickname"]').fill('尚未保存的昵称');
    await page.locator('#main [data-action="onboarding"]').click();
    await tour.waitFor();
    await page.locator('[data-tour="skip"]').click();
    assert.equal(await page.locator('[name="nickname"]').inputValue(), '尚未保存的昵称');
    assert.equal(new URL(page.url()).hash, '#account');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-action="mobile-more"]').click();
    await page.locator('#dialog [data-action="onboarding"]').click();
    await tour.waitFor();
    assert.equal(await page.locator('#dialog').evaluate((el) => el.open), false);
    await page.keyboard.press('Escape');

    assert.ok(
      await page
        .locator('[data-action="mobile-more"]')
        .evaluate((el) => el === document.activeElement),
      'closing a tour launched from the hidden more menu returns focus to its visible entry',
    );
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="member-a"]').click();
    await tour.waitFor();
    assert.equal(await tour.locator('.onboarding-count').textContent(), '1 / 6');
    for (let index = 0; index < 3; index++) await next.click();
    assert.match(await tour.textContent(), /副部长只能管理和审核自己负责的任务/);
    await page.locator('[data-tour="skip"]').click();
    await page.reload();
    await page.locator('#cards').waitFor();
    assert.equal(await tour.count(), 0, 'skipped tour stays closed after reload');
    await page.evaluate(() => (location.hash = '#account'));
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="minister"]').click();
    await tour.waitFor();
    for (let index = 0; index < 3; index++) await next.click();
    assert.match(await tour.textContent(), /成员与账号/);
    await page.locator('[data-tour="skip"]').click();
    await page.evaluate(() => (location.hash = '#account'));
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-account="member-b"]').click();
    await page.locator('#cards').waitFor();
    assert.equal(await tour.count(), 0, 'account completion survives logout and switching');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }

  const blocked = await browser.newPage({ viewport: { width: 320, height: 568 } });
  try {
    await blocked.addInitScript(() => {
      for (const method of ['getItem', 'setItem']) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function (key, ...args) {
          if (key.startsWith('publicity:onboarding:'))
            throw new DOMException('Blocked', 'SecurityError');
          return original.call(this, key, ...args);
        };
      }
    });
    await blocked.goto(base);
    await blocked.locator('[data-account="member-b"]').click();
    await blocked.locator('#onboarding').waitFor();
    await blocked.locator('[data-tour="skip"]').click();
    await blocked.evaluate(() => (location.hash = '#account'));
    await blocked.locator('[data-action="logout"]').click();
    await blocked.locator('[data-account="member-b"]').click();
    await blocked.locator('#cards').waitFor();
    assert.equal(await blocked.locator('#onboarding').count(), 0);
    await blocked.evaluate(() => (location.hash = '#account'));
    await blocked.locator('#main [data-action="onboarding"]').click();
    await blocked.locator('#onboarding').waitFor();
    // Session expiration closes the independent guide as well as the account view.
    await blocked.evaluate(async () => {
      const { S } = await import('/state.js');
      S.me = null;
      const { renderAuth } = await import('/views/auth.js');
      renderAuth();
    });
    assert.equal(await blocked.locator('#onboarding').count(), 0);
  } finally {
    await blocked.close();
  }
}
