import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseOffice } from 'officeparser';
import { createCanvas, loadImage, PDFDocument } from '@napi-rs/canvas';
import { unzipSync, zipSync } from 'fflate';
import { createApp } from '../server/app.mjs';
import { renderScannedPdfPagesInWorker } from '../server/assistant-pdf-pages.mjs';

const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XKZkAAAAASUVORK5CYII=',
  'base64',
);

async function docxWithImage() {
  const source = await parseOffice(Buffer.from('# 活动图示\n请根据图中的信息说明安排。'), {
    fileType: 'md',
  });
  const generated = await source.to('docx');
  const parts = unzipSync(generated.value);
  const document = Buffer.from(parts['word/document.xml']).toString('utf8');
  parts['word/document.xml'] = Buffer.from(
    document.replace(
      '</w:body>',
      '<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body>',
    ),
  );
  const relationships = Buffer.from(parts['word/_rels/document.xml.rels']).toString('utf8');
  parts['word/_rels/document.xml.rels'] = Buffer.from(
    relationships.replace(
      '</Relationships>',
      '<Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>',
    ),
  );
  parts['word/media/image1.png'] = tinyPng;
  return zipSync(parts);
}

async function scannedPdf(pages = 2) {
  const scan = createCanvas(320, 450);
  const context = scan.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 320, 450);
  context.fillStyle = '#1e2a42';
  context.fillRect(40, 75, 240, 50);
  context.fillStyle = '#ffffff';
  context.font = '28px sans-serif';
  context.fillText('SCAN', 105, 110);
  const picture = await loadImage(scan.toBuffer('image/png'));
  const document = new PDFDocument();
  for (let index = 0; index < pages; index++) {
    document.beginPage(320, 450).drawImage(picture, 0, 0, 320, 450);
    document.endPage();
  }
  return document.close();
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-chat-attachments-'));
  const uploadDir = join(dir, 'uploads');
  const calls = [];
  let providerStatus = 200;
  const app = createApp({
    demo: true,
    uploadDir,
    llmApiKey: 'test-only-key',
    assistantCredentialKey: 'chat-image-test-encryption-key-32-chars',
    llmFetch: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      if (providerStatus !== 200)
        return new Response('{}', {
          status: providerStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '我已读取可提取的文字。' } }] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function login(account) {
    const response = await fetch(base + '/api/web/demo', {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  async function request(path, cookie, { method = 'GET', data } = {}) {
    const isForm = data instanceof FormData;
    const response = await fetch(base + path, {
      method,
      headers: {
        Cookie: cookie,
        ...(method === 'GET' ? {} : { Origin: base }),
        ...(data && !isForm ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data ? (isForm ? data : JSON.stringify(data)) : undefined,
    });
    const type = response.headers.get('content-type') || '';
    const body = type.includes('ndjson')
      ? (await response.text())
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : type.includes('json')
        ? await response.json()
        : await response.arrayBuffer();
    return { status: response.status, body };
  }
  return {
    app,
    base,
    calls,
    uploadDir,
    login,
    request,
    setProviderStatus: (status) => (providerStatus = status),
  };
}

function chatForm(question, attachments, extra = {}) {
  const form = new FormData();
  form.append('payload', JSON.stringify({ question, stream: true, ...extra }));
  for (const { bytes, mime, name } of attachments)
    form.append('attachments', new Blob([bytes], { type: mime }), name);
  return form;
}

test('小宣读取文档附件、保存原件、按账号限制下载，并在追问中复用摘录', async (t) => {
  const f = await fixture(t);
  const owner = await f.login('member-b');
  const other = await f.login('minister');
  const source = await parseOffice(Buffer.from('# 校对要求\n发布前必须检查标题中的错别字。'), {
    fileType: 'md',
  });
  const document = await source.to('docx');
  const answer = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('请总结这份附件', [
      { bytes: document.value, mime: docxMime, name: '校对要求.docx' },
    ]),
  });
  assert.equal(answer.status, 200);
  const done = answer.body.find((event) => event.type === 'done');
  assert.equal(done.attachments.length, 1);
  assert.match(f.calls.at(-1).messages.at(-1).content, /检查标题中的错别字/);
  assert.equal(f.calls.at(-1).messages.at(-1).content.includes('test-only-key'), false);
  const fileId = done.attachments[0].id;
  const conversation = await f.request(
    '/api/assistant/conversations/' + done.conversationId,
    owner,
  );
  assert.equal(conversation.body.messages[0].content, '请总结这份附件');
  assert.equal(conversation.body.messages[0].attachments[0].id, fileId);
  assert.equal((await f.request('/api/attachments/' + fileId, owner)).status, 200);
  assert.equal((await f.request('/api/attachments/' + fileId, other)).status, 403);

  const followup = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: { question: '标题要检查什么？', conversationId: done.conversationId },
  });
  assert.equal(followup.status, 200);
  assert.match(
    f.calls
      .at(-1)
      .messages.map((item) => item.content)
      .join('\n'),
    /错别字/,
  );
  assert.equal(
    (
      await f.request('/api/assistant/conversations/' + done.conversationId, owner, {
        method: 'DELETE',
        data: {},
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/attachments/' + fileId, owner)).status, 404);
  assert.equal(readdirSync(f.uploadDir).filter((name) => name.endsWith('.docx')).length, 0);
});

test('小宣可收图片并明确不识图；无效文档拒绝且清除临时文件', async (t) => {
  const f = await fixture(t);
  const owner = await f.login('member-b');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const image = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('这张图片写了什么？', [{ bytes: png, mime: 'image/png', name: '截图.png' }]),
  });
  assert.equal(image.status, 200);
  assert.match(f.calls.at(-1).messages.at(-1).content, /暂不进行 OCR 或识图/);

  const fileOnly = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('', [{ bytes: png, mime: 'image/png', name: '单独附件.png' }]),
  });
  assert.equal(fileOnly.status, 200);
  assert.match(f.calls.at(-1).messages.at(-1).content, /请概述我上传的附件/);

  const enabled = await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: { transport: 'server', visionEnabled: true },
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.preferences.visionEnabled, true);
  const visual = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('这张图里有什么？', [{ bytes: png, mime: 'image/png', name: '识图.png' }]),
  });
  assert.equal(visual.status, 200);
  const visualContent = f.calls.at(-1).messages.at(-1).content;
  assert.equal(visualContent[0].type, 'text');
  assert.match(visualContent[0].text, /识图.png/);
  assert.equal(visualContent[1].type, 'image_url');
  assert.deepEqual(Buffer.from(visualContent[1].image_url.url.split(',')[1], 'base64'), png);
  assert.ok(visualContent[1].image_url.url.startsWith('data:image/png;base64,'));
  const visualConversation = visual.body.find((event) => event.type === 'done');
  const followup = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: { question: '再说明一下', conversationId: visualConversation.conversationId },
  });
  assert.equal(followup.status, 200);
  assert.equal(typeof f.calls.at(-1).messages.at(-1).content, 'string');
  assert.ok(
    f.calls
      .at(-1)
      .messages.some((message) => String(message.content).includes('后续追问不会自动重复发送原图')),
  );
  const disabled = await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: { transport: 'server', visionEnabled: false },
  });
  assert.equal(disabled.body.preferences.visionEnabled, false);
  const textOnly = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('再看一张', [{ bytes: png, mime: 'image/png', name: '不识图.png' }]),
  });
  assert.equal(textOnly.status, 200);
  assert.match(f.calls.at(-1).messages.at(-1).content, /暂不进行 OCR 或识图/);

  const tooMany = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm(
      '检查数量',
      Array.from({ length: 6 }, (_, index) => ({
        bytes: png,
        mime: 'image/png',
        name: `截图-${index}.png`,
      })),
    ),
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /最多提交 5 个附件/);

  const tooLarge = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('检查大小', [
      {
        bytes: Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]),
        mime: 'image/png',
        name: '过大的截图.png',
      },
    ]),
  });
  assert.equal(tooLarge.status, 413);

  const beforeFailure = f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n;
  f.setProviderStatus(401);
  const failed = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('模型失败时不保存', [{ bytes: png, mime: 'image/png', name: '失败.png' }]),
  });
  assert.equal(failed.status, 200);
  assert.ok(failed.body.some((event) => event.type === 'error'));
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, beforeFailure);
  f.setProviderStatus(200);

  const invalid = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('读这个文档', [
      { bytes: Buffer.from('not a docx'), mime: docxMime, name: '损坏.docx' },
    ]),
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /文件内容与扩展名不匹配/);
  assert.deepEqual(readdirSync(join(f.uploadDir, '.pending')), []);
});

test('小宣在识图开启后读取 DOCX 内嵌图片，同时保留正文与权限边界', async (t) => {
  const f = await fixture(t);
  const owner = await f.login('member-b');
  const document = await docxWithImage();
  const files = [{ bytes: document, mime: docxMime, name: '活动图示.docx' }];
  const before = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('图中有什么？', files),
  });
  assert.equal(before.status, 200);
  assert.equal(typeof f.calls.at(-1).messages.at(-1).content, 'string');
  await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: { transport: 'server', visionEnabled: true },
  });
  const answer = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('识别文档里的图片', files),
  });
  assert.equal(answer.status, 200);
  const instructions = f.calls.at(-1).messages[0].content;
  assert.match(instructions, /本轮图片已随请求发送给模型/);
  assert.match(instructions, /本轮实际附上的图片和 PDF 扫描页可根据可见内容回答/);
  const content = f.calls.at(-1).messages.at(-1).content;
  assert.match(content[0].text, /活动图示/);
  assert.match(content[0].text, /文档内 1 张图片已发送/);
  assert.match(content[1].text, /内嵌图片 1/);
  assert.equal(content[2].type, 'image_url');
  assert.deepEqual(Buffer.from(content[2].image_url.url.split(',')[1], 'base64'), tinyPng);
  const done = answer.body.find((event) => event.type === 'done');
  const followup = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: { question: '请继续', conversationId: done.conversationId },
  });
  assert.equal(followup.status, 200);
  assert.equal(typeof f.calls.at(-1).messages.at(-1).content, 'string');
});

test('扫描版 PDF 逐页渲染并在识图开启时交给模型，超出页数限制会注明', async (t) => {
  const pdf = await scannedPdf();
  const directory = mkdtempSync(join(tmpdir(), 'publicity-scanned-pdf-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'scan.pdf');
  writeFileSync(path, pdf);
  const limited = await renderScannedPdfPagesInWorker(path, 1);
  assert.equal(limited.totalPages, 2);
  assert.equal(limited.images.length, 1);
  assert.equal(limited.omitted, 1);
  assert.equal(limited.images[0].mime, 'image/png');
  assert.deepEqual(limited.images[0].bytes.subarray(0, 8), tinyPng.subarray(0, 8));

  const f = await fixture(t);
  const owner = await f.login('member-b');
  const files = [{ bytes: pdf, mime: 'application/pdf', name: '扫描材料.pdf' }];
  const before = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('读一下扫描页', files),
  });
  assert.equal(before.status, 200);
  assert.equal(typeof f.calls.at(-1).messages.at(-1).content, 'string');
  assert.match(f.calls.at(-1).messages.at(-1).content, /需开启识图/);
  await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: { transport: 'server', visionEnabled: true },
  });
  const answer = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('识别每页内容', files),
  });
  assert.equal(answer.status, 200);
  assert.match(f.calls.at(-1).messages[0].content, /本轮图片已随请求发送给模型/);
  assert.match(
    f.calls.at(-1).messages[0].content,
    /本轮实际附上的图片和 PDF 扫描页可根据可见内容回答/,
  );
  const content = f.calls.at(-1).messages.at(-1).content;
  assert.match(content[0].text, /第 1、2 页已发送/);
  const pictures = content.filter((part) => part.type === 'image_url');
  assert.equal(pictures.length, 2);
  assert.ok(pictures.every((part) => part.image_url.url.startsWith('data:image/png;base64,')));
  const rendered = await loadImage(Buffer.from(pictures[0].image_url.url.split(',')[1], 'base64'));
  assert.ok(rendered.width >= 320);
  assert.ok(rendered.height >= 450);
  const inspected = createCanvas(rendered.width, rendered.height);
  const pixels = inspected.getContext('2d');
  pixels.drawImage(rendered, 0, 0);
  const dark = pixels.getImageData(
    Math.round(rendered.width * 0.2),
    Math.round(rendered.height * 0.2),
    1,
    1,
  ).data;
  const white = pixels.getImageData(5, 5, 1, 1).data;
  assert.ok(dark[0] < 100 && white[0] > 230);
});

test('本机直连只允许当前账号在当前模型请求中获取 DOCX 图片和 PDF 扫描页', async (t) => {
  const f = await fixture(t);
  const owner = await f.login('member-b');
  const other = await f.login('minister');
  const settings = await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: {
      transport: 'browser',
      baseUrl: 'https://api.llm.ustc.edu.cn/v1',
      model: 'vision-test',
      apiKey: 'browser-fixture-key',
      visionEnabled: true,
    },
  });
  assert.equal(settings.status, 200);
  const revision = f.app.db
    .prepare('SELECT revision FROM assistant_browser_settings LIMIT 1')
    .get()?.revision;
  assert.ok(revision);
  for (const file of [
    { bytes: await docxWithImage(), mime: docxMime, name: '图示.docx' },
    { bytes: await scannedPdf(), mime: 'application/pdf', name: '扫描材料.pdf' },
  ]) {
    const response = await fetch(f.base + '/api/assistant/chat', {
      method: 'POST',
      headers: { Cookie: owner, Origin: f.base },
      body: chatForm('识别附件图片', [file], {
        transport: 'browser',
        browserRevision: revision,
      }),
    });
    assert.equal(response.status, 200);
    let buffer = '';
    let requestId;
    let completed;
    for await (const chunk of response.body) {
      buffer += new TextDecoder().decode(chunk);
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.type === 'browser-provider-request') {
          requestId = event.requestId;
          assert.ok(
            event.payload.messages
              .at(-1)
              .content.some((part) => part.image_url?.url === 'assistant-document:0'),
          );
          const path = f.base + `/api/assistant/browser-image/${requestId}/0`;
          assert.equal((await fetch(path, { headers: { Cookie: other } })).status, 404);
          const image = await fetch(path, { headers: { Cookie: owner } });
          assert.equal(image.status, 200);
          assert.equal(image.headers.get('content-type'), 'image/png');
          const bytes = Buffer.from(await image.arrayBuffer());
          if (file.name.endsWith('.docx')) assert.deepEqual(bytes, tinyPng);
          else assert.ok((await loadImage(bytes)).width >= 320);
          const reply = await fetch(f.base + `/api/assistant/browser-response/${requestId}`, {
            method: 'POST',
            headers: { Cookie: owner, Origin: f.base, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sequence: 0,
              status: 200,
              contentType: 'application/json',
              chunk: JSON.stringify({ choices: [{ message: { content: '我看到了图示。' } }] }),
              done: true,
            }),
          });
          assert.equal(reply.status, 200);
        }
        if (event.type === 'done') completed = event;
      }
    }
    assert.equal(completed.answer, '我看到了图示。');
    assert.equal(
      (
        await fetch(f.base + `/api/assistant/browser-image/${requestId}/0`, {
          headers: { Cookie: owner },
        })
      ).status,
      404,
    );
  }
  assert.equal(f.calls.length, 0);
});

test('不支持图片的模型拒绝请求时提示关闭识图且不保存附件', async (t) => {
  const f = await fixture(t);
  const owner = await f.login('member-b');
  const saved = await f.request('/api/assistant/settings', owner, {
    method: 'PUT',
    data: { transport: 'server', visionEnabled: true },
  });
  assert.equal(saved.body.preferences.visionEnabled, true);
  f.setProviderStatus(400);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const response = await f.request('/api/assistant/chat', owner, {
    method: 'POST',
    data: chatForm('请读图', [{ bytes: png, mime: 'image/png', name: '不支持.png' }]),
  });
  assert.equal(response.status, 200);
  assert.match(response.body.find((event) => event.type === 'error').error, /模型和接口支持识图/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 0);
  assert.deepEqual(readdirSync(join(f.uploadDir, '.pending')), []);
});
