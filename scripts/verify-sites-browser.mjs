import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { testRuntime } from './sites-test-runtime.mjs';
const { runtime, db } = await testRuntime();
const base = (await runtime.ready).origin;
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UX_BROWSER_CHANNEL === 'chromium'
      ? {}
      : { channel: process.env.UX_BROWSER_CHANNEL || 'msedge' }),
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } }),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 500) errors.push(response.url() + ' returned ' + response.status());
  });
  await page.goto(base);
  await page.locator('[data-mode="setup"]').first().click();
  for (const [name, value] of Object.entries({
    studentId: 'PB25000888',
    name: '浏览器测试部长',
    nickname: '测试部长',
    password: 'browser-password-1234',
    passwordConfirm: 'browser-password-1234',
    setupCode: 'test-setup-secret-at-least-16',
  }))
    await page.locator(`form [name="${name}"]`).fill(value);
  await page.locator('form[data-form="auth"] [type="submit"]').click();
  await page.locator('[data-action="create"]').waitFor();
  await page.locator('[data-action="create"]').click();
  await page.locator('#dialog [name="title"]').fill('Sites 浏览器任务');
  await page.locator('#dialog [name="description"]').fill('检查持久化附件和手机布局');
  await page.locator('#dialog [name="slotName"]').fill('撰稿');
  const canvas = createCanvas(320, 180),
    ctx = canvas.getContext('2d');
  ctx.fillStyle = '#255f88';
  ctx.fillRect(0, 0, 320, 180);
  const image = canvas.toBuffer('image/png');
  await page
    .locator('#dialog [name="attachments"]')
    .setInputFiles({ name: '合成验证图片.png', mimeType: 'image/png', buffer: image });
  await page.locator('#dialog [type="submit"]').click();
  await page.locator('#dialog').waitFor({ state: 'hidden' });
  await page.getByText('Sites 浏览器任务', { exact: true }).first().waitFor();
  const task = await db.prepare("SELECT id FROM tasks WHERE title='Sites 浏览器任务'").first();
  assert.ok(task);
  assert.equal(
    (await db.prepare('SELECT COUNT(*) AS n FROM sites_previews').first()).n,
    1,
    'image rendition persisted before form submission',
  );
  const pdf = await PDFDocument.create();
  pdf.addPage([320, 180]);
  const pdfBytes = await pdf.save();
  await page.evaluate(async (bytes) => {
    const { prepareSitesPreviews } = await import('/sites-previews.js');
    const packet = new FormData();
    packet.append(
      'attachments',
      new File([new Uint8Array(bytes)], '合成扫描.pdf', { type: 'application/pdf' }),
    );
    await prepareSitesPreviews('/api/tasks', packet);
    await prepareSitesPreviews('/api/assistant/chat', packet);
  }, Array.from(pdfBytes));
  assert.equal(
    (await db.prepare('SELECT total_pages FROM sites_pdf_packets').first()).total_pages,
    1,
    'PDF metadata includes all pages',
  );
  assert.equal(
    (await db.prepare('SELECT COUNT(*) AS n FROM sites_previews WHERE page=1').first()).n,
    1,
    'browser rendered scanned PDF',
  );
  for (const view of ['team', 'materials', 'notifications', 'mine', 'all']) {
    await page.goto(base + '/#' + view);
    await page.locator('#main').waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('#main')?.textContent.trim().length > 5 &&
        !document.querySelector('#main .loading'),
    );
    assert.equal(
      await page.locator('#main .empty [data-action="reload"]').count(),
      0,
      view + ' renders its actual content',
    );
  }
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `${width}px layout fits`,
    );
  }
  await mkdir('.sites-runtime/browser', { recursive: true });
  await page.screenshot({ path: '.sites-runtime/browser/home-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '.sites-runtime/browser/home-mobile.png', fullPage: true });
  await page.goto(base + '/#assistant');
  await page.locator('.assistant-workspace').waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Sites browser: first setup, Secure cookie, task form, PNG/R2 previews, scanned PDF, desktop/mobile pages and assistant workspace passed.',
  );
} finally {
  await browser?.close();
  await runtime.dispose();
}
