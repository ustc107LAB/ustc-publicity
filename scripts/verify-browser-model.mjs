// Isolated browser-transport QA. The model endpoint is intercepted by Playwright, never contacted.
import { createRequire } from 'node:module';
import { prepareReturningUser } from './browser-onboarding.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createSiteTestWorkspace } from './site-test-workspace.mjs';
import { createNativeTestWorkspace } from './native-test-workspace.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const dir = mkdtempSync(join(tmpdir(), 'publicity-browser-model-'));
let serverRequests = 0;
let providerRequests = 0;
let blocked = false;
let pauseProvider = false;
let pausedRoute;
let toolRequests = 0;
const providerPaused = Promise.withResolvers();
const browserKey = 'browser-only-fixture-key-not-a-real-credential';
const appOptions = {
  demo: true,
  database: ':memory:',
  assistantCredentialKey: 'browser-test-encryption-key-32-chars',
  assistantBrowserOrigins: ['https://campus-model.example.test'],
  uploadDir: join(dir, 'uploads'),
  llmFetch: async () => {
    serverRequests++;
    throw Error('Server must not request the provider');
  },
};
let browser;
const siteWorkspace =
  process.env.SITE_TEST_NATIVE === 'true'
    ? await createNativeTestWorkspace(appOptions)
    : process.env.SITE_TEST_PROXY === 'true'
      ? await createSiteTestWorkspace(appOptions)
      : null;
const app = siteWorkspace?.app || createApp(appOptions);
try {
  if (!siteWorkspace) await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = siteWorkspace?.base || `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({
    ...(process.env.UX_BROWSER_CHANNEL === 'chromium'
      ? {}
      : { channel: process.env.UX_BROWSER_CHANNEL || 'msedge' }),
    headless: true,
  });
  const page = await browser.newPage();
  await prepareReturningUser(page);
  const workspaceBodies = [];
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.url().startsWith(base))
      workspaceBodies.push({
        path: new URL(request.url()).pathname.replace(/^\/functions\/v1\/app/, ''),
        method: request.method(),
        body: request.postData() || '',
      });
  });
  const mockProvider = async (route) => {
    providerRequests++;
    assert.equal(route.request().headers().authorization, `Bearer ${browserKey}`);
    if (blocked) return route.abort('failed');
    if (pauseProvider) {
      pausedRoute = route;
      providerPaused.resolve();
      return;
    }
    const payload = route.request().postDataJSON();
    assert.equal(payload.model, 'campus-fixture');
    const writing = payload.messages?.[0]?.content?.includes('当前处于 work 模式');
    const answer = writing
      ? JSON.stringify({
          kind: 'document',
          data: {
            documentType: 'news',
            title: '本机直连文稿',
            lead: '活动时间[待核实]。',
            sections: [{ paragraphs: ['活动内容待用户确认。'] }],
            images: [],
            formatSources: [],
            layout: { styles: { title: { font: 'SimHei' }, body: { font: 'SimHei' } } },
            reviewNotes: ['请核对活动信息。'],
          },
        })
      : payload.stream
        ? '这是从本机浏览器发出的回答。'
        : '连接成功';
    if (payload.tools) toolRequests++;
    const response = payload.tools
      ? {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'read-only-work',
                    type: 'function',
                    function: { name: 'query_my_work', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        }
      : { choices: [{ message: { content: answer } }] };
    const streamed = payload.stream
      ? Array.from({ length: Math.ceil(answer.length / 2) }, (_, index) =>
          answer.slice(index * 2, index * 2 + 2),
        )
          .map(
            (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
          )
          .join('') + 'data: [DONE]\n\n'
      : null;
    await route.fulfill({
      status: 200,
      contentType: payload.stream ? 'text/event-stream' : 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: streamed ?? JSON.stringify(response),
    });
  };
  await page.route('https://campus-model.example.test/**', mockProvider);
  await page.goto(base);
  await page.locator('[data-account="member-b"]').click();
  await page.locator('[data-action="assistant-open"]').first().click();
  await page.locator('[data-action="assistant-settings"]').first().click();
  await page.locator('#dialog [name="transport"]').selectOption('browser');
  await page.locator('#dialog [name="apiKey"]').fill(browserKey);
  await page.locator('#dialog [name="baseUrl"]').fill('https://campus-model.example.test/v1');
  await page.locator('#dialog [name="model"]').fill('campus-fixture');
  await page.locator('#dialog [type="submit"]').click();
  await page.waitForFunction(() => !document.querySelector('#dialog').open);
  assert.ok(
    (await page.locator('.assistant-provider-summary').textContent()).includes('本机校园网直连'),
  );
  await page.locator('#assistant-question').fill('我有哪些待办？');
  await page.locator('.assistant-form [type="submit"]').click();
  await page.locator('.copy-answer').waitFor();
  assert.ok(
    (await page.locator('.assistant-conversation').textContent()).includes('从本机浏览器发出'),
  );
  assert.equal(serverRequests, 0);
  assert.ok(providerRequests >= 2);
  const relayPosts = workspaceBodies.filter(
    ({ path, method }) => method === 'POST' && path.startsWith('/api/assistant/browser-response/'),
  ).length;
  assert.ok(
    relayPosts >= 2 && relayPosts <= 8,
    `streamed chunks should be batched into few relay requests (${relayPosts})`,
  );
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM assistant_provider_settings').get().n, 0);
  assert.ok(
    workspaceBodies.every(
      ({ path, method, body }) =>
        (path === '/api/assistant/settings' && method === 'PUT') || !body.includes(browserKey),
    ),
  );
  await page.locator('#assistant-question').fill('当前协作台有什么值得关注的事情？');
  await page.locator('.assistant-form [type="submit"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.copy-answer').length === 2);
  assert.ok(toolRequests > 0, 'read-only tool planning also uses the browser transport');
  await page.reload();
  await page.locator('#assistant-question').waitFor();
  assert.ok(
    (await page.locator('.assistant-provider-summary').textContent()).includes('本机校园网直连'),
  );
  const stored = app.db
    .prepare('SELECT * FROM assistant_browser_settings WHERE user_id=?')
    .get('member-b');
  assert.ok(stored && !stored.api_key_ciphertext.includes(browserKey));
  assert.equal(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }).includes('browser-only-fixture'),
    ),
    false,
  );
  // An independent context represents another device: no shared cookies or storage.
  const secondContext = await browser.newContext();
  const second = await secondContext.newPage();
  await prepareReturningUser(second);
  await second.route('https://campus-model.example.test/**', mockProvider);
  await second.goto(base);
  await second.locator('[data-account="member-b"]').click();
  await second.locator('[data-action="assistant-open"]').first().click();
  await second.locator('#assistant-question').waitFor();
  assert.ok(
    (await second.locator('.assistant-provider-summary').textContent()).includes('本机校园网直连'),
  );
  await second.locator('#assistant-question').fill('请写一句问候');
  await second.locator('.assistant-form [type="submit"]').click();
  await second.locator('.copy-answer').last().waitFor();
  await second.waitForFunction(() => !document.querySelector('[data-action="assistant-stop"]'));
  assert.ok(
    (await second.locator('.assistant-conversation').textContent()).includes('从本机浏览器发出'),
  );
  assert.equal(serverRequests, 0);
  await secondContext.close();
  blocked = true;
  await page.locator('#assistant-question').fill('请写一个校园故事');
  await page.locator('.assistant-form [type="submit"]').click();
  await page.locator('.assistant-form .form-error').filter({ hasText: '本机直连失败' }).waitFor();
  assert.equal(serverRequests, 0);
  blocked = false;
  pauseProvider = true;
  await page.locator('#assistant-question').fill('请写一个新故事');
  await page.locator('.assistant-form [type="submit"]').click();
  await providerPaused.promise;
  await page.locator('[data-action="assistant-stop"]').click();
  await page.locator('.assistant-form .form-error').filter({ hasText: '已停止生成' }).waitFor();
  await pausedRoute.abort().catch(() => {});
  assert.equal(serverRequests, 0);
  assert.ok(
    workspaceBodies.every(
      ({ path, method, body }) =>
        (path === '/api/assistant/settings' && method === 'PUT') || !body.includes(browserKey),
    ),
  );
  await page.locator('[data-action="assistant-back"]').click();
  await page.locator('[data-action="nav"][data-view="account"]').click();
  await page.locator('[data-action="logout"]').click();
  await page.locator('[data-account="member-b"]').waitFor();
  assert.equal(
    await page.evaluate(
      () =>
        Object.keys(sessionStorage).filter((key) => key.startsWith('publicity.browser-model.'))
          .length,
    ),
    0,
  );
  pauseProvider = false;
  await page.locator('[data-account="member-b"]').click();
  await page.locator('[data-action="assistant-open"]').first().click();
  await page.locator('#assistant-question').waitFor();
  assert.ok(
    (await page.locator('.assistant-provider-summary').textContent()).includes('本机校园网直连'),
  );
  await page.locator('[data-action="assistant-new-conversation"]').click();
  await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
  await page
    .locator('[data-action="assistant-mode"][data-mode="work"][aria-pressed="true"]')
    .waitFor();
  const beforeWriting = providerRequests;
  await page.locator('#assistant-question').fill('请写一篇新闻稿');
  await page.locator('.assistant-form [type="submit"]').click();
  await page.locator('.assistant-message-assistant .assistant-message-files a').first().waitFor();
  assert.equal(providerRequests - beforeWriting, 2);
  assert.equal(serverRequests, 0);
  assert.equal(
    await page.locator('.assistant-message-assistant .assistant-message-files a').count(),
    2,
  );
  assert.match(await page.locator('.assistant-message-assistant').last().textContent(), /复核提醒/);
  const beforeSemester = providerRequests;
  await page.locator('[data-action="assistant-semester-summary"]').click();
  // The deployment package prefixes same-origin API paths, so match the suffix.
  await page
    .locator('.assistant-message-assistant .assistant-source[href*="/api/reports/my-semester?"]')
    .waitFor();
  await page.locator('[data-action="assistant-semester-summary"]:not(:disabled)').waitFor();
  assert.equal(providerRequests - beforeSemester, 1);
  assert.equal(serverRequests, 0);
  await page.locator('[data-action="assistant-settings"]').first().click();
  await page.locator('[data-action="assistant-remove-settings"]').click();
  await page.locator('#dialog [type="submit"]').click();
  await page.waitForFunction(() => !document.querySelector('#dialog').open);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM assistant_browser_settings').get().n, 0);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        ok: true,
        providerRequests,
        serverRequests,
        checks: [
          'browser-one-click-personal-semester-summary',
          'browser-origin-provider-call',
          'key-only-in-explicit-settings-save',
          'encrypted-account-key-storage',
          'cross-device-account-sync',
          'no-key-in-browser-storage',
          'account-config-delete',
          'streaming-answer',
          'same-tab-reload',
          'cors-failure-no-fallback',
          'browser-tool-round',
          'cancel-pending-provider',
          'logout-retains-account-config',
          'browser-work-writing-review-and-downloads',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await siteWorkspace?.closeProxy();
  app.close();
  await new Promise((resolve) => app.server.close(resolve));
  app.db.close();
}
