import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testProviderConnection } from '../server/assistant-connection.mjs';
import { testBrowserModel } from '../web/browser-model.js';

const provider = {
  endpoint: new URL('https://models.example.test/v1/chat/completions'),
  apiKey: 'fixture-key',
  model: 'fixture-model',
};

test('连接检测使用流式接口，临时错误重试后按响应确认连接', async () => {
  const requests = [];
  const result = await testProviderConnection(provider, async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return new Response('', { status: 503 });
    return new Response('data: {"choices":[{"delta":{"content":"连接成功"}}]}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].model, provider.model);
});

test('连接检测不把短回答为空误判为网络不通，但拒绝无效响应', async () => {
  const emptyAnswer = () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), {
      headers: { 'Content-Type': 'application/json' },
    });
  assert.equal((await testProviderConnection(provider, emptyAnswer)).ok, true);
  await assert.rejects(
    testProviderConnection(
      provider,
      async () =>
        new Response(JSON.stringify({ error: 'invalid' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
    ),
    /无法识别/,
  );
});

test('本机直连检测也使用流式接口，并在临时错误后重试', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  try {
    globalThis.fetch = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) return new Response('', { status: 503 });
      return new Response('data: {"choices":[{"delta":{"content":"连接成功"}}]}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const result = await testBrowserModel({
      baseUrl: 'https://models.example.test/v1',
      apiKey: 'fixture-key',
      model: 'fixture-model',
    });
    assert.ok(result.latencyMs >= 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].stream, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
