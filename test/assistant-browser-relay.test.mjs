import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserRelay } from '../server/assistant-browser-relay.mjs';
import { createApp } from '../server/app.mjs';
import { hydrateBrowserImages, relayBrowserModel } from '../web/browser-model.js';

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

test('browser relay acknowledges a repeated delivery without duplicating the fragment', async () => {
  const relay = createBrowserRelay();
  let event;
  const result = relay.request({
    userId: 'a',
    payload: {},
    signal: new AbortController().signal,
    emit: (value) => {
      event = value;
    },
  });
  relay.receive('a', event.requestId, {
    sequence: 0,
    status: 200,
    contentType: 'text/event-stream',
  });
  const response = await result;
  const reader = response.body.getReader();
  const first = { sequence: 1, chunk: 'first' };
  relay.receive('a', event.requestId, first);
  assert.deepEqual(relay.receive('a', event.requestId, first), { ok: true });
  assert.throws(() => relay.receive('a', event.requestId, { sequence: 1, chunk: 'changed' }), {
    status: 409,
  });
  relay.receive('a', event.requestId, { sequence: 2, chunk: 'second', done: true });
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'first');
  assert.equal(decoder.decode((await reader.read()).value), 'second');
  assert.equal((await reader.read()).done, true);
});

test('browser model relay retries a transient platform failure with the same sequence', async () => {
  const calls = [];
  let failedOnce = false;
  const sse = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith('https://campus-model.example.test/'))
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (target.startsWith('/api/assistant/browser-response/')) {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (!failedOnce && body.sequence === 1) {
        failedOnce = true;
        return Response.json({ error: '平台模型响应邮箱暂不可用' }, { status: 503 });
      }
      return Response.json({ ok: true });
    }
    throw Error('unexpected fetch ' + target);
  };
  try {
    await relayBrowserModel(
      { requestId: '11111111-1111-4111-8111-111111111111', payload: { messages: [] } },
      { baseUrl: 'https://campus-model.example.test/v1', apiKey: 'k', model: 'm' },
      new AbortController().signal,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(
    calls.map((call) => call.sequence),
    [0, 1, 1, 2],
  );
  assert.deepEqual(calls[1], calls[2]);
  assert.equal(calls[1].chunk, sse);
  assert.equal(calls[2].chunk, sse);
  assert.equal(calls.at(-1).done, true);
});

test('browser relay accepts many small queued fragments without misclassifying backpressure as oversized', async () => {
  const relay = createBrowserRelay();
  let event;
  const controller = new AbortController();
  const result = relay.request({
    userId: 'a',
    payload: {},
    signal: controller.signal,
    emit: (value) => {
      event = value;
    },
  });
  relay.receive('a', event.requestId, {
    sequence: 0,
    status: 200,
    contentType: 'text/event-stream',
  });
  const response = await result;
  const expected = [];
  for (let index = 0; index < 300; index++) {
    const chunk = '片段' + index;
    expected.push(chunk);
    assert.deepEqual(relay.receive('a', event.requestId, { sequence: index + 1, chunk }), {
      ok: true,
    });
  }
  assert.deepEqual(
    relay.receive('a', event.requestId, { sequence: 301, chunk: 'end', done: true }),
    {
      ok: true,
    },
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.equal(text, expected.join('') + 'end');
});

test('browser relay still rejects responses above the 2 MiB fragment cap', async () => {
  const relay = createBrowserRelay();
  let event;
  const result = relay.request({
    userId: 'a',
    payload: {},
    signal: new AbortController().signal,
    emit: (value) => {
      event = value;
    },
  });
  relay.receive('a', event.requestId, { sequence: 0, status: 200, contentType: 'text/plain' });
  const response = await result;
  const reader = response.body.getReader();
  const chunk = 'a'.repeat(16384);
  for (let index = 0; index < 128; index++)
    assert.deepEqual(relay.receive('a', event.requestId, { sequence: index + 1, chunk }), {
      ok: true,
    });
  assert.throws(() => relay.receive('a', event.requestId, { sequence: 129, chunk }), {
    status: 413,
  });
  await assert.rejects(reader.read(), (error) => error.status === 413);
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
