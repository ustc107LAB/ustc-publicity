import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserRelay } from '../server/assistant-browser-relay.mjs';
import { createApp } from '../server/app.mjs';
import { hydrateBrowserImages } from '../web/browser-model.js';

test("browser fills only this request's image references before calling the model", async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const files = [
    new File(['%PDF-'], 'note.pdf', { type: 'application/pdf' }),
    new File([png], 'screen.png', { type: 'image/png' }),
  ];
  const payload = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '请看图' },
          { type: 'image_url', image_url: { url: 'assistant-upload:1', detail: 'auto' } },
        ],
      },
    ],
  };
  const hydrated = await hydrateBrowserImages(payload, files);
  assert.equal(payload.messages[0].content[1].image_url.url, 'assistant-upload:1');
  const url = hydrated.messages[0].content[1].image_url.url;
  assert.ok(url.startsWith('data:image/png;base64,'));
  assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), png);
  await assert.rejects(hydrateBrowserImages(payload, files.slice(0, 1)), /图片附件不存在/);
});

test('browser fetches DOCX pictures only for the active request', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const relay = createBrowserRelay();
  const controller = new AbortController();
  let event;
  const result = relay.request({
    userId: 'owner',
    payload: {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'assistant-document:0' } }],
        },
      ],
    },
    images: [{ bytes: png, mime: 'image/png' }],
    signal: controller.signal,
    emit: (value) => (event = value),
  });
  assert.throws(() => relay.image('other', event.requestId, 0), { status: 404 });
  assert.deepEqual(relay.image('owner', event.requestId, 0).bytes, png);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => {
    assert.equal(path, `/api/assistant/browser-image/${event.requestId}/0`);
    assert.equal(options.credentials, 'same-origin');
    const image = relay.image('owner', event.requestId, 0);
    return new Response(image.bytes, { headers: { 'Content-Type': image.mime } });
  };
  try {
    const hydrated = await hydrateBrowserImages(event.payload, [], event.requestId);
    const url = hydrated.messages[0].content[0].image_url.url;
    assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), png);
  } finally {
    globalThis.fetch = originalFetch;
    controller.abort();
  }
  await assert.rejects(result);
  assert.throws(() => relay.image('owner', event.requestId, 0), { status: 404 });
});

test('browser relay enforces owner and sequence, streams chunks and removes completed requests', async () => {
  const relay = createBrowserRelay();
  const controller = new AbortController();
  let event;
  const result = relay.request({
    userId: 'a',
    payload: { model: 'test' },
    signal: controller.signal,
    emit: (value) => {
      event = value;
    },
  });
  assert.equal(event.type, 'browser-provider-request');
  assert.throws(() => relay.receive('b', event.requestId, { sequence: 0 }), { status: 404 });
  assert.throws(() => relay.receive('a', event.requestId, { sequence: 1 }), { status: 409 });
  relay.receive('a', event.requestId, {
    sequence: 0,
    status: 200,
    contentType: 'text/event-stream',
  });
  const response = await result;
  const reader = response.body.getReader();
  relay.receive('a', event.requestId, { sequence: 1, chunk: 'first' });
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  relay.receive('a', event.requestId, { sequence: 2, chunk: 'second', done: true });
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'second');
  assert.equal((await reader.read()).done, true);
  assert.throws(() => relay.receive('a', event.requestId, { sequence: 3 }), { status: 404 });
});

test('browser relay rejects disconnects, explicit failures and oversized fragments', async () => {
  const relay = createBrowserRelay();
  for (const scenario of ['abort', 'failure', 'size']) {
    let event;
    const controller = new AbortController();
    const response = relay.request({
      userId: 'a',
      payload: {},
      signal: controller.signal,
      emit: (e) => {
        event = e;
      },
    });
    const rejection = assert.rejects(response);
    if (scenario === 'size') {
      assert.throws(
        () =>
          relay.receive('a', event.requestId, {
            sequence: 0,
            status: 200,
            contentType: 'application/json',
            chunk: 'a'.repeat(16385),
          }),
        { status: 413 },
      );
      controller.abort();
    } else if (scenario === 'abort') controller.abort();
    else relay.receive('a', event.requestId, { sequence: 0, failed: true });
    await rejection;
    assert.throws(() => relay.receive('a', event.requestId, { sequence: 0 }), { status: 404 });
  }
});

test('browser relay gives a specific message when the selected image is unavailable', async () => {
  const relay = createBrowserRelay();
  let event;
  const response = relay.request({
    userId: 'a',
    payload: {},
    signal: new AbortController().signal,
    emit: (value) => {
      event = value;
    },
  });
  relay.receive('a', event.requestId, { sequence: 0, failed: true, reason: 'image' });
  await assert.rejects(response, /重新添加附件/);
});

test('browser chat works without any server model credentials or outbound provider fetch', async (t) => {
  let outbound = 0;
  const app = createApp({
    demo: true,
    database: ':memory:',
    assistantCredentialKey: 'browser-test-encryption-key-32-chars',
    llmFetch: async () => {
      outbound++;
      throw Error('Server provider request forbidden');
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const page = await fetch(base);
  const policy = page.headers.get('content-security-policy');
  assert.ok(policy.includes("connect-src 'self' https://api.llm.ustc.edu.cn;"));
  assert.ok(!policy.includes('connect-src *'));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  const login = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'member-b' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
  const prefs = await fetch(base + '/api/assistant/settings', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      transport: 'browser',
      apiKey: 'fixture-key',
      baseUrl: 'https://api.llm.ustc.edu.cn/v1',
      model: 'test',
      shareHistory: false,
    }),
  });
  assert.equal(prefs.status, 200);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM assistant_provider_settings').get().n, 0);
  const res = await fetch(base + '/api/assistant/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      question: '我有哪些待办？',
      transport: 'browser',
      browserRevision: app.db.prepare('SELECT revision FROM assistant_browser_settings').get()
        .revision,
      stream: true,
    }),
  });
  assert.equal(res.status, 200);
  const events = [];
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += new TextDecoder().decode(chunk);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const event = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      events.push(event);
      if (event.type === 'browser-provider-request') {
        assert.ok(event.payload.messages[0].content.includes('协作台'));
        assert.equal(event.payload.model, 'test');
        const path = base + '/api/assistant/browser-response/' + event.requestId;
        const reply = await fetch(path, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sequence: 0,
            status: 200,
            contentType: 'application/json',
            chunk: JSON.stringify({ choices: [{ message: { content: '浏览器生成的回答' } }] }),
            done: true,
          }),
        });
        assert.equal(reply.status, 200);
      }
    }
  }
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).answer, '浏览器生成的回答');
  assert.equal(outbound, 0);
  assert.equal(
    app.db.prepare("SELECT COUNT(*) AS n FROM assistant_messages WHERE role='assistant'").get().n,
    1,
  );
  assert.equal(
    app.db.prepare("SELECT COUNT(*) AS n FROM assistant_usage WHERE provider_source='shared'").get()
      .n,
    0,
  );
});
