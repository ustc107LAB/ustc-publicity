import assert from 'node:assert/strict';
import { join } from 'node:path';
import { prepareReturningUser } from './browser-onboarding.mjs';

export async function verifyBrowserSemesterSummary({ browser, base, dir }) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(15000);
  await prepareReturningUser(page);
  const errors = [],
    requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST')
      requests.push(new URL(request.url()).pathname.replace(/^\/functions\/v1\/app/, ''));
  });
  try {
    await page.goto(base);
    await page.locator('[data-account="member-b"]').click();
    await page.locator('#cards').waitFor();
    await page.locator('[data-action="assistant-open"]').first().click();
    await page.locator('#assistant-question').waitFor();
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
    await page.locator('[data-mode="work"][aria-pressed="true"]').waitFor();
    const oldId = await page.evaluate(
      async () => (await import('/assistant-state.js')).assistantState.activeConversation.id,
    );
    await page.locator('#assistant-question').fill('这份未发送的草稿需要保留');
    await page.setViewportSize({ width: 390, height: 844 });
    const start = requests.length;
    await page.locator('[data-action="assistant-semester-summary"]').click();
    await page.locator('.assistant-message-assistant').last().waitFor();
    await page.locator('[data-action="assistant-semester-summary"]:not(:disabled)').waitFor();
    assert.equal(requests.slice(start).filter((path) => path === '/api/assistant/chat').length, 1);
    assert.equal(
      requests.slice(start).filter((path) => path === '/api/assistant/work/plan').length,
      0,
    );
    assert.equal(await page.locator('.assistant-message-user').count(), 1);
    assert.match(await page.locator('.assistant-message-user').textContent(), /本学期/);
    assert.equal(
      await page.evaluate(async () => (await import('/assistant-state.js')).operationMode()),
      'chat',
    );
    // The deployment package prefixes same-origin API paths, so match the suffix.
    const source = page.locator('.assistant-source[href*="/api/reports/my-semester?"]');
    await source.waitFor();
    const download = await page.request.get(base + (await source.getAttribute('href')));
    assert.equal(download.status(), 200);
    assert.match(await download.text(), /我的工作记录/);
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await page.locator('[data-action="assistant-semester-summary"]').isVisible());
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () => document.querySelector('.assistant-history-panel').getBoundingClientRect().right <= 0,
    );
    await page.screenshot({ path: join(dir, 'assistant-semester-mobile.png') });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.screenshot({ path: join(dir, 'assistant-semester-desktop.png') });
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
    await page.locator('[data-mode="work"][aria-pressed="true"]').waitFor();
    assert.equal(
      await page.evaluate(
        async () => (await import('/assistant-state.js')).assistantState.activeConversation.id,
      ),
      oldId,
    );
    assert.equal(
      await page.locator('#assistant-question').inputValue(),
      '这份未发送的草稿需要保留',
    );
    await page.locator('input[name="attachments"]').setInputFiles({
      name: 'keep.png',
      mimeType: 'image/png',
      buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    });
    const beforeFiles = requests.length;
    await page.locator('[data-action="assistant-semester-summary"]').click();
    assert.match(await page.locator('.form-error').textContent(), /先发送或移除/);
    assert.equal(requests.length, beforeFiles);
    assert.equal(await page.locator('.assistant-selected-file').count(), 1);
    await page.locator('[data-action="assistant-remove-file"]').click();
    await page.evaluate(async () => {
      const { assistantState } = await import('/assistant-state.js');
      assistantState.settings.preferences.shareLiveData = false;
      // A normal rerender follows a preference update without replacing its source.
      const { handleAssistantAction } = await import('/actions/assistant-actions.js');
      await handleAssistantAction('assistant-semester-summary', {});
    });
    assert.equal(
      await page.locator('[data-action="assistant-semester-summary"]').isDisabled(),
      true,
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
