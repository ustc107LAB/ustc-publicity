// Optional browser QA: uses isolated demo data and a local model stub only.
// Set NODE_PATH to an existing Playwright installation, or install it outside the source package.
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createSiteTestWorkspace } from './site-test-workspace.mjs';
import { createNativeTestWorkspace } from './native-test-workspace.mjs';
import { recoverInterruptedWorkProposals } from '../server/assistant-work.mjs';
import { createStatements } from '../server/store.mjs';
import { createCanvas, PDFDocument } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { verifyBrowserWriteBoundaries } from './browser-write-boundaries.mjs';
import { prepareReturningUser, verifyBrowserOnboarding } from './browser-onboarding.mjs';
import { verifyBrowserSemesterSummary } from './browser-semester-summary.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-browser-ux-'));
  const appOptions = {
    demo: true,
    database: ':memory:',
    uploadDir: join(dir, 'uploads'),
    llmApiKey: 'local-browser-fixture-key',
    assistantCredentialKey: 'local-browser-fixture-credential-key-32-chars',
    llmFetch: async (url, options) => {
      const payload = JSON.parse(options.body);
      if (payload.messages?.[0]?.content?.includes('当前处于 work 模式')) {
        const writing = /生成新闻稿|修改新闻稿/.test(
          JSON.stringify(payload.messages.at(-1).content),
        );
        const embedded = payload.messages[0].content.includes('"ref":"assistant-document:0"');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify(
                    writing
                      ? {
                          kind: 'document',
                          data: {
                            documentType: 'news',
                            title: '浏览器新闻稿草稿',
                            subtitle: '',
                            byline: '学生会宣传部',
                            lead: '9月30日，校园活动在报告厅举行。',
                            sections: [
                              { heading: '活动现场', paragraphs: ['同学们分享了实践成果。'] },
                            ],
                            images: [
                              {
                                ref: embedded ? 'assistant-document:0' : 'upload:0',
                                caption: '活动现场',
                              },
                            ],
                          },
                        }
                      : {
                          kind: 'proposal',
                          action: 'create',
                          data: {
                            title: '浏览器 Work 测试任务',
                            description: '整理活动新闻稿',
                            deadline: new Date(Date.now() + 5 * 86400000).toISOString(),
                            slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
                            checklist: [],
                            ...(JSON.stringify(payload.messages.at(-1).content).includes('附上海报')
                              ? { attachmentRefs: ['upload:0'] }
                              : {}),
                          },
                        },
                  ),
                },
              },
            ],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (!payload.stream)
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Local fixture response' } }] }),
        );
      let index = 0;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            if (index++ < 180)
              controller.enqueue(
                new TextEncoder().encode(
                  'data: ' +
                    JSON.stringify({
                      choices: [
                        { delta: { content: '本地阅读测试第 ' + index + ' 行，检验滚动行为。\n' } },
                      ],
                    }) +
                    '\n\n',
                ),
              );
            else {
              controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
              controller.close();
            }
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  };
  const siteWorkspace =
    process.env.SITE_TEST_NATIVE === 'true'
      ? await createNativeTestWorkspace(appOptions)
      : process.env.SITE_TEST_PROXY === 'true'
        ? await createSiteTestWorkspace(appOptions)
        : null;
  const app = siteWorkspace?.app || createApp(appOptions);
  if (!siteWorkspace) await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = siteWorkspace?.base || `http://127.0.0.1:${app.server.address().port}`;
  const apiBase = base + (siteWorkspace ? '/functions/v1/app' : '');
  let browser;
  try {
    browser = await chromium.launch({
      ...(process.env.UX_BROWSER_CHANNEL === 'chromium'
        ? {}
        : { channel: process.env.UX_BROWSER_CHANNEL || 'msedge' }),
      headless: true,
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    await prepareReturningUser(page);
    const errors = [];
    const directApiRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/'))
        directApiRequests.push(request.url());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => dialog.accept());
    await page.goto(base);
    await page.screenshot({ path: join(dir, 'desktop-login.png'), fullPage: true });
    await page.locator('[data-account="minister"]').click();
    await page.locator('#cards .task-card').first().waitFor();
    assert.ok((await page.locator('.sidebar .nav').textContent()).includes('通知中心'));
    await page.locator('.sidebar [data-view="review"]').click();
    await page.locator('.review-queue .empty').waitFor();
    await page.locator('.sidebar [data-view="all"]').click();
    await page.locator('#cards .task-card').first().waitFor();
    // Check the shared layout at phone, tablet and desktop sizes, including disclosure access.
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `task hall should fit ${width}px`,
      );
      assert.equal(await page.locator('.mobile-brand').isVisible(), width <= 760);
      assert.equal(await page.locator('.sidebar').isVisible(), width > 760);
    }
    assert.equal(await page.locator('.focus-items button:visible').count(), 2);
    await page.locator('.focus-more summary').click();
    assert.equal(await page.locator('.focus-items button:visible').count(), 3);
    await page.locator('.focus-more summary').click();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(dir, 'desktop-home.png'), fullPage: true });
    await page.locator('.sidebar [data-action="about"]').click();
    assert.match(await page.locator('#dialog .about-copy').textContent(), /让每一份热情都有回响/);
    await page.locator('#dialog [data-action="close"]').click();
    await page.locator('#search').fill('临时搜索');
    await page.locator('[data-action="create"]').click();
    await page.waitForTimeout(450);
    assert.equal(await page.locator('#dialog').evaluate((el) => el.open), true);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      assert.ok(
        await page.locator('#dialog').evaluate((el) => el.scrollWidth <= el.clientWidth),
        `task form should fit ${width}px`,
      );
      await page.screenshot({ path: join(dir, `task-form-${width}.png`) });
    }
    await page
      .locator('#dialog [name="title"]')
      .fill('Browser draft title · 网络安全宣传周科普推送与校园活动摄影协作任务（长标题验证）');
    await page.locator('#dialog [name="description"]').fill('Draft requirements');
    await page.locator('#dialog [name="slotName"]').fill('Writing');
    await page.locator('#dialog [data-action="add-slot"]').click();
    await page.locator('#dialog [name="slotName"]').nth(1).fill('Photography');
    await page.locator('#dialog header [data-action="close"]').click();
    await page.locator('[data-action="create"]').click();
    assert.equal(
      await page.locator('#dialog [name="title"]').inputValue(),
      'Browser draft title · 网络安全宣传周科普推送与校园活动摄影协作任务（长标题验证）',
    );
    assert.equal(await page.locator('#dialog [name="slotName"]').count(), 2);
    await page.reload();
    await page.locator('[data-action="create"]').waitFor();
    await page.locator('[data-action="create"]').click();
    assert.equal(
      await page.locator('#dialog [name="title"]').inputValue(),
      'Browser draft title · 网络安全宣传周科普推送与校园活动摄影协作任务（长标题验证）',
    );
    await page.locator('#dialog [type="submit"]').click();
    await page
      .locator('h1')
      .filter({
        hasText: 'Browser draft title · 网络安全宣传周科普推送与校园活动摄影协作任务（长标题验证）',
      })
      .waitFor();
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      const summary = await page.locator('.task-summary').boundingBox();
      const body = await page.locator('.detail-body').boundingBox();
      assert.ok(width > 1200 ? summary.x > body.x : summary.y < body.y);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `task detail should fit ${width}px`,
      );
    }
    await page.screenshot({ path: join(dir, 'desktop-task.png'), fullPage: true });
    await page
      .locator('[data-action="edit-task"]')
      .evaluate((el) => (el.closest('details').open = true));
    await page.locator('[data-action="edit-task"]').click();
    await page.locator('#dialog [name="description"]').fill('A changed draft');
    await page.locator('#dialog [name="attachments"]').setInputFiles([
      {
        name: 'tiny.png',
        mimeType: 'image/png',
        buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      },
    ]);
    assert.equal(await page.locator('.selected-file').count(), 1);
    await page.locator('[data-action="remove-file"]').click();
    assert.equal(await page.locator('.selected-file').count(), 0);
    await page.locator('#dialog [type="submit"]').click();
    await page.waitForFunction(() => !document.querySelector('#dialog').open);
    assert.equal(await page.locator('.task-requirements .text').textContent(), 'A changed draft');
    const createdHash = await page.evaluate(() => location.hash);
    await page.locator('[data-action="nav"][data-view="all"]').first().click();
    await page.locator('#search').fill('Browser draft');
    await page
      .locator('#cards .task-card')
      .filter({ hasText: 'Browser draft title' })
      .locator('[data-action="task"]')
      .click();
    await page.locator('.back').click();
    assert.equal(await page.locator('#search').inputValue(), 'Browser draft');
    await page.locator('[data-action="nav"][data-view="materials"]').first().click();
    await page.locator('[data-action="create-material"]').click();
    await page.locator('#dialog [name="title"]').fill('Browser writing rules');
    await page.locator('#dialog [name="audience"]').fill('文案,摄影');
    await page.locator('#dialog [name="link"]').fill('https://example.com/rules');
    await page.locator('#dialog [name="pinned"]').check();
    await page.locator('#dialog [type="submit"]').scrollIntoViewIfNeeded();
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('.material-card').waitFor();
    await page.locator('#material-search').fill('writing');
    assert.equal(await page.locator('.material-card').count(), 1);
    await page.locator('#material-audience').selectOption('摄影');
    assert.equal(await page.locator('.material-card').count(), 1);
    await page.evaluate((hash) => (location.hash = hash), createdHash);
    await page.waitForFunction(
      (hash) => location.hash === hash && document.querySelector('.task-requirements'),
      createdHash,
    );
    await page.locator('.task-more summary').click();
    await page.locator('[data-action="edit-task"]').click();
    await page.locator('[data-action="choose-materials"]').click();
    await page.locator('[name="materialIds"]').check();
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('.linked-resources').waitFor();
    await page
      .locator('[data-action="edit-task"]')
      .evaluate((el) => (el.closest('details').open = true));
    await page.locator('[data-action="edit-task"]').click();
    await page.locator('#dialog [name="materialIds"]').uncheck();
    await page.locator('#dialog [name="attachments"]').setInputFiles({
      name: 'clear-materials.png',
      mimeType: 'image/png',
      buffer: createCanvas(1, 1).toBuffer('image/png'),
    });
    await page.locator('#dialog [type="submit"]').click();
    await page.waitForFunction(
      () => !document.querySelector('#dialog').open && document.querySelector('.task-requirements'),
    );
    assert.equal(await page.locator('.linked-resources').count(), 0);
    await page.locator('[data-action="nav"][data-view="team"]').first().click();
    await page.locator('#team-search').fill('林');
    assert.equal(await page.locator('.member-table tbody tr').count(), 1);
    await page.locator('#team-search').fill('');
    await page.locator('#team-sort').selectOption('name');
    await page.locator('[data-form="team-range"] [type="submit"]').click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-form="team-range"] button[type="submit"]').textContent ===
        '应用期间',
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(dir, 'mobile-members.png'), fullPage: true });
    assert.equal(await page.locator('.mobile-bottom-nav').isVisible(), true);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile page should not overflow',
    );
    await page.locator('.mobile-bottom-nav [data-view="all"]').click();
    await page.locator('#cards').waitFor();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await page.screenshot({ path: join(dir, 'mobile-home.png'), fullPage: true });
    await page.locator('#cards [data-action="task"]').first().click();
    await page.screenshot({ path: join(dir, 'mobile-task.png'), fullPage: true });
    assert.equal(await page.locator('.task-actionbar').isVisible(), true);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile task should not overflow',
    );
    // Real forms across two isolated role sessions.
    await page.setViewportSize({ width: 1440, height: 960 });
    const staff = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await prepareReturningUser(staff);
    staff.on('pageerror', (e) => errors.push(e.message));
    staff.on('dialog', (d) => d.accept());
    await staff.goto(base);
    await staff.locator('[data-account="member-b"]').click();
    await staff.locator('#cards .task-card').first().waitFor();
    await staff.evaluate((hash) => (location.hash = hash), createdHash);
    await staff.locator('[data-action="claim"]').first().click();
    await staff.locator('#dialog [type="submit"]').click();
    await staff.locator('[data-action="submit"]').first().waitFor();
    await staff.locator('[data-action="submit"]').first().click();
    await staff.locator('#dialog [name="note"]').fill('Keep after session expiry');
    await staff.locator('#dialog [name="hours"]').fill('2');
    app.db.prepare("DELETE FROM sessions WHERE user_id='member-b'").run();
    await staff.locator('#dialog [type="submit"]').click();
    await staff.locator('[data-account="member-b"]').waitFor();
    await staff.locator('[data-account="member-b"]').click();
    await staff.locator('#dialog [name="note"]').waitFor();
    assert.equal(
      await staff.locator('#dialog [name="note"]').inputValue(),
      'Keep after session expiry',
    );
    await staff.locator('#dialog [type="submit"]').click();
    await staff.waitForFunction(() => !document.querySelector('#dialog').open);
    await staff.locator('.claim .badge').filter({ hasText: '待审核' }).waitFor();
    await page.locator('[data-action="nav"][data-view="review"]').first().click();
    await page.locator('[data-action="queue-review"]').click();
    assert.ok(
      (await page.locator('.review-preview').textContent()).includes('Keep after session expiry'),
    );
    await page.locator('[data-action="review-phrase"]').first().click();
    await page.locator('#dialog [type="submit"]').click();
    await page.waitForFunction(() => !document.querySelector('#dialog').open);
    await staff.reload();
    await staff.locator('[data-action="submit"]').first().click();
    assert.ok((await staff.locator('#dialog .review-note').textContent()).includes('事实来源'));
    await staff.locator('#dialog [name="note"]').fill('Revision submitted with sources');
    await staff.locator('#dialog [name="changeSummary"]').fill('补充了事实来源和出处。');
    const poster = createCanvas(900, 450);
    const posterContext = poster.getContext('2d');
    posterContext.fillStyle = '#245dcc';
    posterContext.fillRect(0, 0, 900, 450);
    posterContext.fillStyle = '#ffffff';
    posterContext.font = 'bold 64px sans-serif';
    posterContext.fillText('Campus', 80, 240);
    const proofPdf = new PDFDocument();
    proofPdf.beginPage(320, 450).fillRect(40, 40, 200, 100);
    proofPdf.endPage();
    const proofPdfBytes = proofPdf.close();
    await staff.locator('#dialog [name="attachments"]').setInputFiles([
      { name: 'campus.png', mimeType: 'image/png', buffer: poster.toBuffer('image/png') },
      { name: 'campus-proof.pdf', mimeType: 'application/pdf', buffer: proofPdfBytes },
    ]);
    await staff.locator('#dialog [type="submit"]').click();
    await staff.waitForFunction(() => !document.querySelector('#dialog').open);
    await page.reload();
    await page.locator('[data-action="queue-review"]').click();
    assert.ok(
      (await page.locator('#dialog .review-comparison').first().textContent()).includes('事实来源'),
    );
    await page.locator('#dialog [type="submit"]').click();
    await page
      .waitForFunction(() => !document.querySelector('#dialog').open)
      .catch(async (error) => {
        throw new Error(
          `${error.message}; review form: ${await page.locator('#dialog').innerText()}`,
        );
      });
    await staff.locator('.mobile-bottom-nav [data-view="mine"]').click();
    await staff.locator('[data-filter="已验收"]').click();
    await staff.locator('#cards .task-card').first().waitFor();
    assert.equal(await staff.locator('#cards .task-card').count(), 1);
    await staff.locator('.mobile-bottom-nav [data-view="notifications"]').click();
    await staff.locator('#notification-type').selectOption('review');
    await staff.locator('[data-action="notification-open"]').first().click();
    await staff.waitForFunction(() => document.activeElement?.id.startsWith('submission-'));
    await staff.screenshot({ path: join(dir, 'mobile-submission-focus.png'), fullPage: true });
    // A slow, cancellable multipart upload leaves the form intact and does not save a submission.
    await staff.locator('[data-action="claim"]').first().click();
    await staff.locator('#dialog [type="submit"]').click();
    await staff.locator('[data-action="submit"]').first().click();
    await staff.locator('#dialog [name="note"]').fill('Cancel this upload');
    await staff.locator('#dialog [name="hours"]').fill('1');
    await staff.locator('#dialog [name="attachments"]').setInputFiles([
      {
        name: 'slow.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(128 * 1024, 32)]),
      },
    ]);
    const cdp = await staff.context().newCDPSession(staff);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 20,
      downloadThroughput: 1024 * 1024,
      uploadThroughput: 8192,
    });
    const before = app.db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n;
    await staff.locator('#dialog [type="submit"]').click();
    await staff.locator('[data-action="cancel-upload"]').waitFor({ state: 'visible' });
    await staff.locator('[data-action="cancel-upload"]').click();
    await staff.locator('.form-error').filter({ hasText: '传输已停止' }).waitFor();
    assert.equal(await staff.locator('#dialog [name="note"]').inputValue(), 'Cancel this upload');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n, before);
    await staff.close();
    await page.evaluate((hash) => (location.hash = hash), createdHash);
    await page
      .locator('.version p.text')
      .first()
      .evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
      });
    await page.locator('.version [data-action="annotation-select"]').first().click();
    assert.ok((await page.locator('#dialog [name="anchorText"]').inputValue()).length > 0);
    await page.locator('#dialog [name="content"]').fill('请核对原文中的时间');
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('.task-comment').filter({ hasText: '请核对原文中的时间' }).waitFor();
    await page
      .locator('.task-comment')
      .filter({ hasText: '请核对原文中的时间' })
      .locator('[data-action="annotation-status"][data-status="confirmed"]')
      .click();
    await page
      .locator('.task-comment')
      .filter({ hasText: '请核对原文中的时间' })
      .getByText('已确认')
      .waitFor();
    await page.locator('[data-action="annotation-new"]').click();
    const imageId = await page
      .locator('#dialog [name="anchorAttachmentId"] option')
      .filter({ hasText: 'campus.png' })
      .getAttribute('value');
    await page.locator('#dialog [name="anchorAttachmentId"]').selectOption(imageId);
    await page.locator('#dialog [data-action="annotation-preview"]').click();
    await page.waitForFunction(
      () => document.querySelector('.annotation-preview img')?.naturalWidth === 900,
    );
    await page.locator('.annotation-preview img').click({ position: { x: 100, y: 50 } });
    await page.locator('#dialog [name="content"]').fill('核验图片定位预览');
    await page.locator('#dialog [type="submit"]').click();
    const imageComment = page.locator('.task-comment').filter({ hasText: '核验图片定位预览' });
    await imageComment.locator('[data-action="annotation-view"]').click();
    await page.waitForFunction(
      () => document.querySelector('.annotation-image-view img')?.naturalWidth === 900,
    );
    assert.ok(await page.locator('.annotation-marker').isVisible());
    await page.locator('#dialog header [data-action="close"]').click();
    await page.locator('[data-action="annotation-new"]').click();
    const pdfId = await page
      .locator('#dialog [name="anchorAttachmentId"] option')
      .filter({ hasText: 'campus-proof.pdf' })
      .getAttribute('value');
    await page.locator('#dialog [name="anchorAttachmentId"]').selectOption(pdfId);
    await page.locator('#dialog [data-action="annotation-preview"]').click();
    const pdfHref = await page.locator('.annotation-preview a').getAttribute('href');
    assert.equal(
      pdfHref,
      `${siteWorkspace ? '/functions/v1/app' : ''}/api/attachments/${pdfId}?preview=1`,
    );
    const pdfResponse = await page.request.get(base + pdfHref);
    assert.equal(pdfResponse.status(), 200);
    assert.deepEqual(await pdfResponse.body(), proofPdfBytes);
    await page.locator('#dialog [name="anchorPage"]').fill('1');
    await page.locator('#dialog [name="anchorX"]').fill('25');
    await page.locator('#dialog [name="anchorY"]').fill('50');
    await page.locator('#dialog [name="content"]').fill('核验 PDF 定位预览');
    await page.locator('#dialog [type="submit"]').click();
    const pdfComment = page.locator('.task-comment').filter({ hasText: '核验 PDF 定位预览' });
    await pdfComment.locator('[data-action="annotation-view"]').click();
    assert.equal(await page.locator('#dialog a').getAttribute('href'), pdfHref + '#page=1');
    await page.locator('#dialog header [data-action="close"]').click();
    // The annotation marker is positioned through CSSOM because the page CSP is
    // `style-src 'self'` without 'unsafe-inline': a style attribute written in markup is
    // parsed but dropped, which used to leave the marker in the top-left corner. Both
    // directions are asserted here against the real CSP and the real collaboration.css.
    const markerPositioning = await page.evaluate(() => {
      const view = document.createElement('div');
      view.className = 'annotation-image-view';
      view.style.width = '400px';
      view.style.height = '300px';
      view.style.position = 'relative';
      const inline = document.createElement('span');
      inline.className = 'annotation-marker';
      inline.setAttribute('style', 'left:70%;top:60%');
      const cssom = document.createElement('span');
      cssom.className = 'annotation-marker';
      view.append(inline, cssom);
      document.body.append(view);
      cssom.style.left = '70%';
      cssom.style.top = '60%';
      const box = view.getBoundingClientRect();
      const expected = { x: box.left + box.width * 0.7, y: box.top + box.height * 0.6 };
      const centre = (node) => {
        const rect = node.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      };
      const cssomCentre = centre(cssom);
      const inlineCentre = centre(inline);
      view.remove();
      return {
        cssomOk:
          Math.abs(cssomCentre.x - expected.x) < 2 && Math.abs(cssomCentre.y - expected.y) < 2,
        inlineBlocked:
          Math.abs(inlineCentre.x - expected.x) > 50 || Math.abs(inlineCentre.y - expected.y) > 50,
      };
    });
    assert.ok(markerPositioning.cssomOk, 'CSSOM positioning must work under the page CSP');
    assert.ok(
      markerPositioning.inlineBlocked,
      'an inline style attribute is expected to be dropped by the page CSP; if the CSP was deliberately relaxed, update this assertion and the check:source guard together',
    );
    await page.locator('[data-action="save-task-template"]').click();
    await page.locator('#dialog [name="title"]').fill('浏览器验证模板');
    await page.locator('#dialog [type="submit"]').click();
    await page.waitForFunction(() => !document.querySelector('#dialog').open);
    await page.locator('[data-action="nav"][data-view="team"]').first().click();
    await page.getByText('运行状态', { exact: true }).waitFor();
    await page.getByText(/共享模型：可接收请求/).waitFor();
    await page.locator('[data-action="restore-drill-record"]').click();
    await page.locator('#dialog [name="note"]').fill('浏览器演示：隔离备份已验证');
    await page.locator('#dialog [type="submit"]').click();
    await page.getByText('浏览器演示：隔离备份已验证').waitFor();
    await page.screenshot({ path: join(dir, 'desktop-operations.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(dir, 'mobile-operations.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-action="handover-start"]').click();
    await page.locator('#dialog [data-form="handover-propose"]').waitFor();
    await page.locator('#dialog [data-action="close"]').first().click();
    await page.locator('[data-action="semester-report"]').click();
    const semesterOptions = await page
      .locator('#dialog [name="semester"] option')
      .evaluateAll((options) =>
        options.map((option) => ({ value: option.value, label: option.textContent })),
      );
    assert.ok(semesterOptions.length > 0);
    assert.ok(semesterOptions.every((option) => Number(option.value.slice(0, 4)) >= 2026));
    assert.ok(semesterOptions.every((option) => /年(?:春季|秋季)学期/.test(option.label)));
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('.semester-report').waitFor();
    assert.ok((await page.locator('.semester-report').textContent()).includes('任务与交接清单'));
    assert.doesNotMatch(await page.locator('#dialog').textContent(), /spring|autumn|Markdown/i);
    assert.equal(await page.locator('[data-action="semester-print"]').count(), 1);
    const reportDownload = page.waitForEvent('download');
    await page.locator('[data-action="semester-download"]').click();
    assert.match(
      (await reportDownload).suggestedFilename(),
      /^宣传部-20\d{2}年[春秋]季学期-报告\.md$/,
    );
    await page.evaluate(() => {
      window.print = () => {
        window.__reportPrintRequested = true;
      };
    });
    await page.locator('[data-action="semester-print"]').click();
    assert.equal(await page.evaluate(() => window.__reportPrintRequested), true);
    await page.pdf({
      path: join(dir, 'semester-report-print.pdf'),
      printBackground: true,
      preferCSSPageSize: true,
    });
    await page.locator('#dialog [data-action="close"]').first().click();
    await page.locator('.profile-trigger').click();
    await page
      .locator('[data-form="notification-preferences"] [name="deadlineMode"]')
      .selectOption('day');
    await page.locator('[data-form="notification-preferences"] [name="dailyDigest"]').check();
    await page.locator('[data-form="notification-preferences"] [name="quietStart"]').fill('22:00');
    await page.locator('[data-form="notification-preferences"] [name="quietEnd"]').fill('08:00');
    await page.locator('[data-form="notification-preferences"] [type="submit"]').click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-form="notification-preferences"] [name="deadlineMode"]')
          ?.value === 'day',
    );
    assert.equal(
      await page.locator('[data-form="notification-preferences"] [name="quietStart"]').inputValue(),
      '22:00',
    );
    await page.screenshot({
      path: join(dir, 'desktop-notification-preferences.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({
      path: join(dir, 'mobile-notification-preferences.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-action="nav"][data-view="mine"]').first().click();
    await page.locator('.view-tabs a[href="#mine/month"]').click();
    await page.locator('.month-grid').waitFor();
    await page.locator('[data-action="month-shift"][data-months="1"]').click();
    await page.locator('[data-action="month-today"]').click();
    const calendarDownload = page.waitForEvent('download');
    await page.locator('[data-action="month-export"]').click();
    assert.match((await calendarDownload).suggestedFilename(), /\.xlsx$/);
    await page.screenshot({ path: join(dir, 'desktop-my-work-month.png'), fullPage: true });
    await page.setViewportSize({ width: 1024, height: 900 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(dir, 'mobile-my-work-month.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-action="nav"][data-view="materials"]').first().click();
    await page.locator('.view-tabs a[href="#materials/showcase"]').click();
    await page.locator('.showcase-card').first().waitFor();
    await page.waitForFunction(
      () => document.querySelector('.showcase-thumb')?.naturalWidth === 480,
    );
    await page.locator('.showcase-card [data-action="showcase-edit"]').first().click();
    assert.equal(
      await page.locator('#dialog [name="publishedAt"]').getAttribute('placeholder'),
      '年/月/日',
    );
    await page.evaluate(() => {
      document.querySelector('.published-date-picker').showPicker = () =>
        (window.publishedPickerOpened = true);
    });
    await page.locator('[data-action="showcase-pick-date"]').click();
    assert.equal(await page.evaluate(() => window.publishedPickerOpened), true);
    await page.screenshot({ path: join(dir, 'desktop-published-date-placeholder.png') });
    await page.locator('#dialog [name="channel"]').fill('学院公众号');
    await page.locator('#dialog [name="url"]').fill('https://example.com/news');
    await page.locator('#dialog [name="publishedAt"]').fill('2026年2月30日');
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('#dialog .form-error').getByText('发布时间不是有效日期').waitFor();
    await page.locator('#dialog [name="publishedAt"]').fill('2026年09月27日');
    await page.locator('#dialog [name="category"]').selectOption('新闻稿');
    await page.locator('#dialog [name="activityType"]').selectOption('德');
    await page.locator('#dialog [name="tags"]').fill('校园,活动');
    await page.locator('#dialog [type="submit"]').click();
    await page.locator('.showcase-card').filter({ hasText: '校园' }).first().waitFor();
    await page.locator('.showcase-card [data-action="showcase-edit"]').first().click();
    assert.equal(await page.locator('#dialog [name="publishedAt"]').inputValue(), '2026年09月27日');
    await page.locator('#dialog header [data-action="close"]').click();
    assert.equal(await page.locator('[data-form="showcase-search"] [type="submit"]').count(), 0);
    const activityFilter = page.waitForResponse(
      (response) =>
        response.url().includes('/api/showcase?') && response.url().includes('activity=%E5%BE%B7'),
    );
    await page.locator('[data-form="showcase-search"] [name="activity"]').selectOption('德');
    assert.equal((await activityFilter).status(), 200);
    await page.locator('.showcase-card').first().waitFor();
    await page.locator('.showcase-filter-status').getByText('已显示').waitFor();
    await page.locator('.showcase-card [data-action="showcase-favorite"]').first().click();
    const favoriteFilter = page.waitForResponse(
      (response) =>
        response.url().includes('/api/showcase?') && response.url().includes('favorites=1'),
    );
    await page.locator('[data-form="showcase-search"] [name="favorites"]').check();
    assert.equal((await favoriteFilter).status(), 200);
    await page.locator('.showcase-card').first().waitFor();
    const tagFilter = page.waitForResponse(
      (response) =>
        response.url().includes('/api/showcase?') &&
        response.url().includes('tag=%E6%A0%A1%E5%9B%AD'),
    );
    await page.locator('[data-form="showcase-search"] [name="tag"]').fill('校园');
    assert.equal((await tagFilter).status(), 200);
    await page.locator('.showcase-filter-status').getByText('已显示').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.name), 'tag');
    await page.screenshot({ path: join(dir, 'desktop-showcase-favorites.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(dir, 'mobile-showcase-favorites.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('.showcase-card [data-action="showcase-favorite"]').first().click();
    await page.locator('.showcase-grid .empty').waitFor();
    // Streaming must respect reading history; the provider is a local stub, no model network calls.
    await page.locator('[data-action="assistant-open"]').first().click();
    await page.locator('[data-action="assistant-settings"]').first().click();
    await page.locator('#dialog [name="transport"]').selectOption('browser');
    assert.equal(
      await page.locator('#dialog [name="apiKey"]').evaluate((input) => input.required),
      true,
    );
    await page.locator('#dialog [name="transport"]').selectOption('server');
    assert.equal(
      await page.locator('#dialog [name="apiKey"]').evaluate((input) => input.required),
      false,
    );
    await page.locator('#dialog [data-action="close"]').first().click();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
      const empty = page.locator('.assistant-page-conversation');
      await empty.locator('.assistant-suggestions button').first().waitFor();
      assert.equal(await empty.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.equal(
        await page.locator('.assistant-mode-switch').evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2) <= 2;
        }),
        true,
      );
      assert.ok((await empty.textContent()).includes('帮我根据活动通知起草任务'));
      assert.ok(!(await empty.textContent()).includes('```json'));
      const inputHelp = await page.locator('.assistant-page-form').textContent();
      assert.ok(inputHelp.includes('附件最多 5 个'));
      assert.ok(inputHelp.includes('识图未开启'));
      assert.ok(!inputHelp.includes('Shift+Enter'));
      assert.ok(!inputHelp.includes('只向模型发送'));
      if (width === 390)
        assert.equal(
          await empty.evaluate(
            (el) =>
              el.querySelector('.assistant-page-empty strong').getBoundingClientRect().top >=
              el.getBoundingClientRect().top,
          ),
          true,
        );
      await page.screenshot({
        path: join(
          dir,
          width === 390 ? 'assistant-empty-mobile.png' : 'assistant-empty-desktop.png',
        ),
        fullPage: true,
      });
    }
    await page.locator('#assistant-question').fill('请写一个简单的校园故事');
    await page.locator('.assistant-form [type="submit"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.assistant-page-conversation');
      return el && el.scrollHeight > el.clientHeight + 500;
    });
    await page.locator('.assistant-page-conversation').evaluate((el) => (el.scrollTop = 0));
    await page.locator('#assistant-latest').waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('.assistant-page-conversation').evaluate((el) => el.scrollTop),
      0,
    );
    await page.locator('#assistant-latest').click();
    await page.locator('.copy-answer').waitFor();
    await page.locator('.copy-answer').click();
    await page.waitForFunction(
      () =>
        document.querySelector('#dialog')?.open ||
        document.querySelector('#toast')?.textContent === '回答已复制',
    );
    if (await page.locator('#dialog').evaluate((dialog) => dialog.open)) {
      assert.match(await page.locator('#dialog').textContent(), /当前浏览器限制自动复制/);
      await page.locator('#dialog [data-action="close"]').first().click();
    }
    // Drafts survive feedback and switching conversations. Streaming completion
    // after navigating away must not paint the assistant over another view.
    const readingId = await page
      .locator('.assistant-history-item.active .assistant-history-open')
      .getAttribute('data-id');
    const sourceHref = `/api/attachments/${imageId}?preview=1`;
    app.db
      .prepare(
        "UPDATE assistant_messages SET sources_json=? WHERE conversation_id=? AND role='assistant'",
      )
      .run(
        JSON.stringify([{ kind: 'material', title: '活动资料引用', href: sourceHref }]),
        readingId,
      );
    await page
      .locator(`[data-action="assistant-select-conversation"][data-id="${readingId}"]`)
      .click();
    const sourceLink = page
      .locator('.assistant-source.is-material')
      .filter({ hasText: '活动资料引用' });
    await sourceLink.waitFor();
    const citationHref = await sourceLink.getAttribute('href');
    assert.equal(citationHref, `${siteWorkspace ? '/functions/v1/app' : ''}${sourceHref}`);
    const citationResponse = await page.request.get(base + citationHref);
    assert.equal(citationResponse.status(), 200);
    assert.deepEqual(await citationResponse.body(), poster.toBuffer('image/png'));
    const unsent = '这段问题草稿尚未发送，重绘后必须保留。';
    await page.locator('#assistant-question').fill(unsent);
    await page.locator('[data-action="assistant-feedback-up"]').last().click();
    await page.locator('[data-action="assistant-feedback-up"].active').waitFor();
    assert.equal(await page.locator('#assistant-question').inputValue(), unsent);
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.waitForFunction(() => document.querySelector('#assistant-question')?.value === '');
    await page
      .locator(`[data-action="assistant-select-conversation"][data-id="${readingId}"]`)
      .click();
    await page.waitForFunction(
      (value) => document.querySelector('#assistant-question')?.value === value,
      unsent,
    );
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.waitForFunction(() => document.querySelector('#assistant-question')?.value === '');
    await page.locator('#assistant-question').fill('导航离开后的回答');
    await page.locator('.assistant-form [type="submit"]').click();
    await page.locator('.assistant-thinking.is-streaming').waitFor();
    await page.locator('[data-action="assistant-back"]').click();
    await page.locator('.showcase-grid').waitFor();
    await page.waitForFunction(async () => {
      const { apiUrl } = await import('/api-url.js');
      const history = await fetch(apiUrl('/api/assistant/history')).then((response) =>
        response.json(),
      );
      return (
        history.messages?.some(
          (message) => message.role === 'user' && message.content === '导航离开后的回答',
        ) && history.messages?.some((message) => message.role === 'assistant')
      );
    });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(await page.locator('.assistant-workspace').count(), 0);
    assert.equal(await page.locator('.showcase-grid').count(), 1);
    await page.locator('[data-action="assistant-open"]').first().click();
    await page.locator('.copy-answer').waitFor();
    // Plain JSON and timezone-bearing timestamps fill the actual task form.
    await page.evaluate(async () => {
      const { draftTaskFromAssistant } = await import('/actions/task-actions.js');
      await draftTaskFromAssistant(
        JSON.stringify({
          title: '结构化任务草稿',
          description: '核对后发布',
          deadline: '2026-10-05T10:00:00Z',
          reference: 'https://example.com/source',
          checklist: ['初稿', '定稿'],
          slots: [
            { name: '摄影', capacity: 2, hours: 3, stageDeadline: '2026-10-04T14:30:00+08:00' },
          ],
        }),
      );
    });
    assert.equal(await page.locator('#dialog [name="title"]').inputValue(), '结构化任务草稿');
    assert.equal(await page.locator('#dialog [name="deadline"]').inputValue(), '2026-10-05T18:00');
    assert.equal(
      await page.locator('#dialog [name="stageDeadline"]').inputValue(),
      '2026-10-04T14:30',
    );
    assert.equal(await page.locator('#dialog [name="slotName"]').inputValue(), '摄影');
    assert.equal(await page.locator('#dialog [name="checklistText"]').inputValue(), '初稿\n定稿');
    assert.equal(
      await page.locator('#dialog [name="reference"]').inputValue(),
      'https://example.com/source',
    );
    await page.locator('#dialog [data-action="close"]').first().click();
    const beforeWork = app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.locator('[data-action="assistant-mode"][data-mode="work"]').isDisabled(),
      true,
    );
    await page.locator('.assistant-mobile-history').click();
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
    await page
      .locator('[data-action="assistant-mode"][data-mode="work"][aria-pressed="true"]')
      .waitFor();
    assert.ok((await page.locator('.assistant-page-form').textContent()).includes('添加附件'));
    assert.equal(
      (await page.locator('.assistant-history-list').textContent()).includes(
        '请写一个简单的校园故事',
      ),
      false,
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.locator('#assistant-question').fill('请发布一个浏览器测试任务');
    await page.locator('.assistant-form [type="submit"]').click();
    await page.locator('.assistant-work-proposal [data-action="assistant-work-confirm"]').waitFor();
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, beforeWork);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.equal(
      await page
        .locator('.assistant-work-proposal')
        .last()
        .evaluate((element) => {
          const card = element.getBoundingClientRect();
          const list = element.closest('.assistant-page-conversation').getBoundingClientRect();
          return card.bottom > list.top && card.top < list.bottom;
        }),
      true,
    );
    await page.screenshot({ path: join(dir, 'assistant-work-confirm-mobile.png'), fullPage: true });
    await page.locator('.assistant-work-proposal [data-action="assistant-work-reject"]').click();
    await page.locator('.assistant-work-proposal').last().getByText('已取消').waitFor();
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, beforeWork);
    await page.locator('#assistant-question').fill('请发布一个浏览器测试任务并附上海报');
    const workPoster = createCanvas(2, 2);
    await page.locator('.assistant-page-form [name="attachments"]').setInputFiles([
      {
        name: 'work-poster.png',
        mimeType: 'image/png',
        buffer: workPoster.toBuffer('image/png'),
      },
    ]);
    assert.ok(
      (await page.locator('.assistant-selected-files').textContent()).includes('work-poster.png'),
    );
    await page.locator('.assistant-form [type="submit"]').click();
    await page.locator('.assistant-work-proposal').last().getByText('work-poster.png').waitFor();
    let releaseConfirmation;
    const confirmationGate = new Promise((resolve) => {
      releaseConfirmation = resolve;
    });
    let reachedConfirmation;
    const confirmationStarted = new Promise((resolve) => {
      reachedConfirmation = resolve;
    });
    const confirmPattern = '**/api/assistant/work/proposals/*/confirm';
    await page.route(confirmPattern, async (route) => {
      reachedConfirmation();
      await confirmationGate;
      await route.continue();
    });
    const confirmationFinished = page.waitForResponse((response) =>
      /\/work\/proposals\/[^/]+\/confirm$/.test(response.url()),
    );
    await page
      .locator('.assistant-work-proposal [data-action="assistant-work-confirm"]')
      .last()
      .click();
    await confirmationStarted;
    await page.locator('.assistant-mobile-history').click();
    await page.locator('[data-action="assistant-back"]').click();
    await page.locator('.showcase-grid').waitFor();
    releaseConfirmation();
    assert.equal((await confirmationFinished).status(), 200);
    await page.unroute(confirmPattern);
    assert.equal(await page.locator('.assistant-workspace').count(), 0);
    await page.locator('[data-action="mobile-more"]').click();
    await page.locator('#dialog [data-action="assistant-open"]').click();
    await page.locator('.assistant-work-proposal').last().getByText('已执行').waitFor();
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, beforeWork + 1);
    assert.equal(
      app.db
        .prepare(
          "SELECT COUNT(*) AS n FROM task_attachments ta JOIN tasks t ON t.id=ta.task_id WHERE t.title='浏览器 Work 测试任务'",
        )
        .get().n,
      1,
    );
    assert.equal(
      await page.locator('[data-action="assistant-mode"][data-mode="chat"]').isDisabled(),
      true,
    );
    await page.locator('.assistant-mobile-history').click();
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.locator('[data-action="assistant-mode"][data-mode="chat"]').click();
    await page
      .locator('[data-action="assistant-mode"][data-mode="chat"][aria-pressed="true"]')
      .waitFor();
    assert.equal(
      (await page.locator('.assistant-history-list').textContent()).includes(
        '请写一个简单的校园故事',
      ),
      true,
    );
    assert.equal(
      (await page.locator('.assistant-history-list').textContent()).includes(
        '请发布一个浏览器测试任务',
      ),
      false,
    );
    await page.reload();
    await page
      .locator('[data-action="assistant-mode"][data-mode="chat"][aria-pressed="true"]')
      .waitFor();
    assert.ok(
      (await page.locator('.assistant-history-list').textContent()).includes(
        '请写一个简单的校园故事',
      ),
    );
    await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
    await page
      .locator('[data-action="assistant-mode"][data-mode="work"][aria-pressed="true"]')
      .waitFor();
    assert.ok(
      (await page.locator('.assistant-history-list').textContent()).includes(
        '请发布一个浏览器测试任务',
      ),
    );
    await page.locator('#assistant-question').fill('请根据活动信息生成新闻稿');
    await page
      .locator('.assistant-page-form [name="attachments"]')
      .setInputFiles([
        { name: '现场.png', mimeType: 'image/png', buffer: workPoster.toBuffer('image/png') },
      ]);
    await page.locator('.assistant-form [type="submit"]').click();
    await page.locator('.assistant-message-assistant .assistant-message-files a').first().waitFor();
    const documentLinks = await page
      .locator('.assistant-message-assistant .assistant-message-files a')
      .all();
    assert.equal(documentLinks.length, 2);
    let originalDocx;
    for (const link of documentLinks) {
      const href = await link.getAttribute('href');
      const response = await page.request.get(base + href);
      assert.equal(response.status(), 200);
      const bytes = await response.body();
      assert.ok(bytes.length > 1000);
      if ((await link.textContent()).includes('.docx')) originalDocx = bytes;
    }
    assert.ok(originalDocx);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('[data-action="assistant-new-conversation"]').click();
    await page.locator('[data-action="assistant-mode"][data-mode="work"]').click();
    await page
      .locator('[data-action="assistant-mode"][data-mode="work"][aria-pressed="true"]')
      .waitFor();
    await page.locator('#assistant-question').fill('请检查并修改新闻稿，保留原稿照片');
    await page.locator('.assistant-page-form [name="attachments"]').setInputFiles([
      {
        name: '原稿.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: originalDocx,
      },
    ]);
    await page.locator('.assistant-form [type="submit"]').click();
    const revisedLinks = page.locator('.assistant-message-assistant .assistant-message-files a');
    await revisedLinks.first().waitFor();
    assert.equal(await revisedLinks.count(), 2);
    for (const link of await revisedLinks.all()) {
      const response = await page.request.get(base + (await link.getAttribute('href')));
      assert.equal(response.status(), 200);
      if ((await link.textContent()).includes('.docx')) {
        const parts = unzipSync(await response.body());
        assert.equal(Object.keys(parts).filter((name) => name.startsWith('word/media/')).length, 1);
      }
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    // Deleting the only Work conversation must keep Chat history in client memory.
    const modePage = await browser.newPage();
    await prepareReturningUser(modePage);
    try {
      await modePage.goto(base);
      await modePage.locator('[data-account="member-b"]').click();
      await modePage.locator('#cards').waitFor();
      const previousConversations = await (
        await modePage.request.get(apiBase + '/api/assistant/conversations')
      ).json();
      for (const conversation of previousConversations.conversations)
        assert.equal(
          (
            await modePage.request.delete(
              apiBase + '/api/assistant/conversations/' + conversation.id,
              { headers: { origin: base } },
            )
          ).status(),
          200,
        );
      const chat = await (
        await modePage.request.post(apiBase + '/api/assistant/conversations', {
          headers: { origin: base },
          data: { title: '必须保留的 Chat 历史', mode: 'chat' },
        })
      ).json();
      const work = await (
        await modePage.request.post(apiBase + '/api/assistant/conversations', {
          headers: { origin: base },
          data: { title: '待删除的唯一 Work 历史', mode: 'work' },
        })
      ).json();
      const timestamp = new Date().toISOString();
      for (const conversation of [chat.conversation, work.conversation])
        app.db
          .prepare(
            'INSERT INTO assistant_messages (id,conversation_id,user_id,role,content,sources_json,actions_json,mode,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          .run(
            crypto.randomUUID(),
            conversation.id,
            'member-b',
            'assistant',
            conversation.title + '的已保存正文',
            '[]',
            '[]',
            'general',
            timestamp,
          );
      app.db
        .prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?')
        .run(new Date(Date.now() + 1000).toISOString(), work.conversation.id);
      const messageId = app.db
        .prepare('SELECT id FROM assistant_messages WHERE conversation_id=?')
        .get(work.conversation.id).id;
      const proposalId = crypto.randomUUID();
      app.db
        .prepare(
          `INSERT INTO assistant_work_proposals (id,user_id,conversation_id,message_id,action,request_json,snapshot_json,preview,status,expires_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          proposalId,
          'member-b',
          work.conversation.id,
          messageId,
          'claim',
          '{}',
          JSON.stringify({
            operation: { path: '/api/slots/example/claim', targetHref: '#mine' },
            state: {},
          }),
          '恢复演示方案',
          'executing',
          new Date(Date.now() + 60000).toISOString(),
          timestamp,
        );
      recoverInterruptedWorkProposals(createStatements(app.db));
      await modePage.locator('[data-action="assistant-open"]').click();
      await modePage
        .locator('[data-action="assistant-mode"][data-mode="work"][aria-pressed="true"]')
        .waitFor();
      await modePage
        .getByText('服务重启中断了操作确认，请先查看任务或成果的实际状态，再决定是否重新生成方案。')
        .waitFor();
      assert.equal(await modePage.locator('[data-action="assistant-work-confirm"]').count(), 0);
      await modePage
        .locator(`[data-action="assistant-delete-conversation"][data-id="${work.conversation.id}"]`)
        .click();
      await modePage
        .locator('#dialog [data-form="assistant-conversation-delete"] [type="submit"]')
        .click();
      await modePage.locator('#dialog').waitFor({ state: 'hidden' });
      await modePage.locator('[data-action="assistant-mode"][data-mode="chat"]').click();
      const savedChat = modePage.locator(
        `[data-action="assistant-select-conversation"][data-id="${chat.conversation.id}"]`,
      );
      await savedChat.waitFor();
      await savedChat.click();
      await modePage
        .locator('.assistant-message-assistant')
        .getByText('必须保留的 Chat 历史的已保存正文')
        .waitFor();
      const assistantRequests = [];
      modePage.on('request', (request) => {
        if (new URL(request.url()).pathname.includes('/api/assistant/'))
          assistantRequests.push(request.url());
      });
      await modePage.evaluate(async () => {
        const { S } = await import('/state.js');
        S.config.assistantEnabled = false;
        const { navigate } = await import('/router.js');
        await navigate();
      });
      assert.equal(new URL(modePage.url()).hash, '#all');
      assert.equal(await modePage.locator('.assistant-workspace').count(), 0);
      assert.equal(await modePage.locator('[data-action="assistant-open"]').count(), 0);
      assert.deepEqual(assistantRequests, []);
    } finally {
      await modePage.close();
    }
    await page.locator('[data-action="assistant-back"]').click();
    await page.locator('[data-action="nav"][data-view="all"]').first().click();
    await page.locator('#search').fill('不存在的任务 visual-empty');
    await page.locator('#cards .empty').waitFor();
    await page.screenshot({ path: join(dir, 'desktop-empty.png'), fullPage: true });
    await page.locator('[data-action="clear-task-filter"]').click();
    await page.locator('#cards .task-card').first().waitFor();
    assert.deepEqual(errors, []);
    await verifyBrowserWriteBoundaries({ app, browser, base, apiBase, dir });
    await verifyBrowserOnboarding({ app, browser, base, dir });
    await verifyBrowserSemesterSummary({ browser, base, dir });
    if (siteWorkspace)
      assert.deepEqual(directApiRequests, [], 'Qoder 页面不应绕过 Function 请求 API');
    console.log(
      JSON.stringify(
        {
          ok: true,
          dir,
          checks: [
            'assistant-one-click-semester-summary-and-record-download',
            'assistant-semester-summary-preserves-draft-files-and-data-preferences',
            'onboarding-real-target-clicks-and-safe-practice',
            'onboarding-live-search-more-menu-and-empty-state',
            'onboarding-first-login-role-aware-completion-reload',
            'onboarding-skip-account-switch-and-manual-replay',
            'onboarding-mobile-keyboard-and-blocked-storage',
            'responsive-layout-320-390-768-1024-1440',
            'priority-disclosure',
            'about-dialog-module',
            'form-width-and-detail-reading-order',
            'empty-filter-recovery',
            'search-does-not-close-new-task-form',
            'draft-close-restore',
            'draft-reload-restore',
            'draft-conflict-keeps-remote-until-explicit-choice',
            'successful-form-clears-account-draft',
            'late-opening-draft-read-preserves-autosave-revision',
            'late-task-page-after-logout-login',
            'mobile-participation-history-and-return-filter',
            'clear-materials-with-new-upload',
            'dynamic-slots',
            'create-edit',
            'file-remove',
            'return-filter',
            'material-search-tags-pin-link',
            'member-query-sort-period',
            'mobile-width-nav-actions',
            'expired-session-draft-recovery',
            'review-revision-resubmission',
            'personal-completion',
            'notification-deep-link',
            'throttled-upload-cancel',
            'department-template-save',
            'semester-report-preview',
            'handover-preview-operations-and-restore-drill-record',
            'selected-text-annotation-and-resolution',
            'image-annotation-preview-pick-and-view',
            'pdf-annotation-preview-and-page-link',
            'assistant-material-citation-preview',
            'all-browser-api-requests-use-configured-ingress',
            'quiet-hours-preferences-and-calendar-download',
            'showcase-activity-tags-favorites-and-thumbnail',
            'assistant-empty-layout-and-reading-scroll-copy',
            'assistant-question-draft-feedback-and-conversation-restore',
            'assistant-streaming-cursor-and-navigation-away',
            'assistant-work-confirm-navigation-away',
            'assistant-api-key-required-by-transport',
            'assistant-plain-json-task-draft-with-zoned-dates',
            'assistant-work-mobile-confirm-cancel-and-once-only-execution',
            'assistant-work-news-draft-downloads',
            'assistant-work-docx-image-revision',
            'assistant-delete-last-work-keeps-chat-history',
            'assistant-disabled-route-redirects-without-api-calls',
            'assistant-interrupted-confirmation-recovery-message',
            'operations-shared-model-budget-status',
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
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
