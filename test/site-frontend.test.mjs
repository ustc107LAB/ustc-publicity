import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiUrl } from '../web/api-url.js';
import { api, apiStream } from '../web/api.js';
import { attachmentList, avatar } from '../web/ui.js';
import { S } from '../web/state.js';
import { assistantState } from '../web/assistant-state.js';
import { assistantWorkspaceMarkup } from '../web/views/assistant-workspace.js';

function documentFixture(t, base) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { head: { querySelector: () => ({ content: base }) } };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
}

test('接口地址在本地与 Qoder 共用一处配置，拒绝跨域凭证传输', (t) => {
  documentFixture(t, '');
  assert.equal(apiUrl('/api/tasks'), '/api/tasks');
  globalThis.document.head.querySelector = () => ({ content: '/functions/v1/app' });
  assert.equal(apiUrl('/api/tasks?cursor=abc'), '/functions/v1/app/api/tasks?cursor=abc');
  assert.throws(() => apiUrl('https://evil.example/api/tasks'));
  globalThis.document.head.querySelector = () => ({ content: 'https://evil.example' });
  assert.throws(() => apiUrl('/api/tasks'));
});

test('头像、附件下载与预览均使用云端接口前缀', (t) => {
  documentFixture(t, '/functions/v1/app');
  assert.match(
    avatar({ name: '成员', avatarUrl: '/api/avatars/member' }),
    /src="\/functions\/v1\/app\/api\/avatars\/member"/,
  );
  const attachments = attachmentList([
    { id: 'attachment', mime: 'image/png', original_name: '图片.png' },
  ]);
  assert.match(attachments, /href="\/functions\/v1\/app\/api\/attachments\/attachment\?preview=1"/);
  assert.match(attachments, /href="\/functions\/v1\/app\/api\/attachments\/attachment"/);
});

test('普通请求和流式请求使用相同前缀，保留会话与幂等键', async (t) => {
  documentFixture(t, '/functions/v1/app');
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return url.endsWith('/chat')
      ? new Response('{"type":"delta","text":"回答"}\n{"type":"done"}\n')
      : Response.json({ ok: true });
  };
  await api('/api/tasks', 'POST', { title: '任务' }, { idempotencyKey: 'request-1' });
  const events = [];
  await apiStream('/api/assistant/chat', {}, (event) => events.push(event));
  assert.equal(requests[0].url, '/functions/v1/app/api/tasks');
  assert.equal(requests[0].options.headers['Idempotency-Key'], 'request-1');
  assert.equal(requests[1].url, '/functions/v1/app/api/assistant/chat');
  assert.ok(requests.every(({ options }) => options.credentials === 'same-origin'));
  assert.deepEqual(
    events.map((event) => event.type),
    ['delta', 'done'],
  );
});

test('小宣材料引用使用当前接口地址，同时保持引用链接校验', (t) => {
  documentFixture(t, '/functions/v1/app');
  const previousUser = S.me;
  const previousMessages = assistantState.messages;
  t.after(() => {
    S.me = previousUser;
    assistantState.messages = previousMessages;
  });
  S.me = { id: 'fixture', name: '成员', accessRole: 'staff' };
  const file = '/api/attachments/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa?preview=1';
  assistantState.messages = [
    {
      role: 'assistant',
      content: '引用资料',
      sources: [
        { kind: 'material', title: '活动资料', href: file },
        { kind: 'material', title: '恶意链接', href: 'https://evil.example/api/attachments/file' },
        { kind: 'live', title: '任务列表', href: '#all' },
      ],
    },
  ];
  const cloud = assistantWorkspaceMarkup();
  assert.ok(cloud.includes(`href="/functions/v1/app${file}"`));
  assert.ok(cloud.includes('href="#all"'));
  assert.ok(!cloud.includes('href="https://evil.example'));
  globalThis.document.head.querySelector = () => ({ content: '' });
  assert.ok(assistantWorkspaceMarkup().includes(`href="${file}"`));
});
