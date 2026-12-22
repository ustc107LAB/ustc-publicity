import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSiteHandler, handlerFromEnvironment } from '../functions/handler.mjs';
import {
  apiPath,
  signature,
  signatureHeader,
  nonceHeader,
  timestampHeader,
} from '../functions/protocol.mjs';
import { createSiteTestWorkspace, testProxySecret } from '../scripts/site-test-workspace.mjs';
import { unzipSync } from 'fflate';
import { Readable } from 'node:stream';
import { createSiteClientAddressResolver } from '../functions/client-address.mjs';
import { checkWorkspaceHealth } from '../scripts/check-workspace-health.mjs';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-site-gateway-'));
  const workspace = await createSiteTestWorkspace({
    demo: true,
    database: ':memory:',
    uploadDir: join(dir, 'uploads'),
    ...options,
  });
  t.after(async () => {
    await workspace.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, cookie = '', method = 'GET', data, extraHeaders = {}) {
    return fetch(workspace.base + '/functions/v1/app' + path, {
      method,
      headers: {
        origin: workspace.base,
        cookie,
        ...extraHeaders,
        ...(data !== undefined && !(data instanceof FormData)
          ? { 'content-type': 'application/json' }
          : {}),
      },
      ...(data !== undefined
        ? { body: data instanceof FormData ? data : JSON.stringify(data) }
        : {}),
    });
  }
  async function login(account) {
    const response = await request('/api/web/demo', '', 'POST', { account });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Path=\//);
    return response.headers.get('set-cookie').split(';')[0];
  }
  return { ...workspace, request, login };
}

const taskPayload = (title = '云端完整流程') => ({
  title,
  description: '交付宣传文案',
  deadline: new Date(Date.now() + 86400000).toISOString(),
  slots: [{ name: '文案', capacity: 1, hours: 2 }],
});

test('部署健康检查对受保护后端签名，错误密钥和演示服务不会判为上线成功', async (t) => {
  const f = await fixture(t, { demo: false });
  const url = f.backendBase + '/health';
  const env = { SITE_PROXY_SECRET: testProxySecret, SITE_PUBLIC_ORIGINS: f.base };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await checkWorkspaceHealth({ url, env })).ok, true);
  await assert.rejects(
    checkWorkspaceHealth({
      url,
      env: { ...env, SITE_PROXY_SECRET: 'invalid-secret-value-at-least-32-characters' },
    }),
  );
  const demo = await fixture(t);
  await assert.rejects(
    checkWorkspaceHealth({
      url: demo.backendBase + '/health',
      env: { ...env, SITE_PUBLIC_ORIGINS: demo.base },
    }),
    /Production workspace/,
  );
});

test('原生部署健康检查保持无签名模式，并拒绝非健康响应和向外部发送密钥', async (t) => {
  let captured;
  assert.equal(
    (
      await checkWorkspaceHealth({
        url: 'http://127.0.0.1:8789/health',
        fetch: async (url, options) => {
          captured = options;
          return Response.json({ ok: true, demo: false });
        },
      })
    ).ok,
    true,
  );
  assert.equal(captured.headers.get(signatureHeader), null);
  for (const response of [
    Response.json({ ok: false, demo: false }),
    new Response('HTML error'),
    Response.json({}, { status: 503 }),
  ])
    await assert.rejects(
      checkWorkspaceHealth({ url: 'http://127.0.0.1:8789/health', fetch: async () => response }),
    );
  for (const url of ['https://evil.example/health', 'http://127.0.0.1:8789/api/me'])
    await assert.rejects(
      checkWorkspaceHealth({
        url,
        env: { SITE_PROXY_SECRET: testProxySecret },
        fetch: async () => assert.fail('不能对外发送配置密钥'),
      }),
    );
});

test('Qoder 前缀、网关重写和健康检查只匹配完整 API 路径', () => {
  for (const path of ['/api/config', '/functions/v1/app/api/config', '/app-release-123/api/config'])
    assert.equal(apiPath(path), '/api/config');
  assert.equal(apiPath('/functions/v1/app/api/health'), '/health');
  for (const path of [
    '/evil/api/config',
    '/functions/v1/application/api/config',
    '/api//config',
    '/api/%2fconfig',
    '/.env',
  ])
    assert.equal(apiPath(path), null);
});

test('未配置后端时返回明确 503，线上配置拒绝 HTTP 与带路径的后端', async () => {
  const response = await handlerFromEnvironment(() => undefined)(
    new Request('https://site.example/api/config'),
  );
  assert.equal(response.status, 503);
  for (const backendUrl of [
    'http://127.0.0.1:8789',
    'https://backend.example/path',
    'https://user:pass@backend.example',
  ])
    assert.throws(() =>
      createSiteHandler({ backendUrl, secret: testProxySecret, origins: ['https://site.example'] }),
    );
});

test('完整登录、权限、认领竞争、提交、审核、导出和备份经过真实 Function 转发', async (t) => {
  const f = await fixture(t),
    minister = await f.login('minister'),
    vice = await f.login('member-a'),
    staff = await f.login('member-b');
  assert.equal((await f.request('/api/me')).status, 401);
  const me = await (await f.request('/api/me', staff)).json();
  assert.equal(me.accessRole, 'staff');
  assert.ok(me.id && me.name && !me.user, 'me keeps the original flat response contract');
  assert.equal((await f.request('/api/tasks', staff, 'POST', taskPayload())).status, 403);
  const created = await (await f.request('/api/tasks', minister, 'POST', taskPayload())).json();
  assert.ok(created.id);
  const detail = await (await f.request('/api/tasks/' + created.id, minister)).json();
  const slotId = detail.slots[0].id;
  const claims = await Promise.all(
    [staff, vice].map((cookie) => f.request('/api/slots/' + slotId + '/claim', cookie, 'POST', {})),
  );
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 409]);
  const winner = claims[0].status === 200 ? staff : vice;
  const claim = (await (await f.request('/api/tasks/' + created.id, winner)).json()).slots[0]
    .claims[0];
  assert.equal(
    (
      await f.request('/api/claims/' + claim.id + '/submit', winner, 'POST', {
        note: '初稿完成',
        hours: 2.5,
      })
    ).status,
    200,
  );
  const submitted = (await (await f.request('/api/tasks/' + created.id, minister)).json()).slots[0]
    .claims[0];
  const reviewed = await f.request('/api/claims/' + claim.id + '/review', minister, 'POST', {
    submissionId: submitted.submissions.at(-1).id,
    decision: 'approved',
    note: '通过',
  });
  assert.equal(reviewed.status, 200, await reviewed.clone().text());
  const latest = await (await f.request('/api/tasks/' + created.id, minister)).json();
  assert.equal(latest.slots[0].claims[0].status, 'approved');
  const exported = await f.request(
    '/api/exports/work-records?from=2026-01-01&to=2026-12-31',
    minister,
  );
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /spreadsheetml/);
  assert.ok(unzipSync(new Uint8Array(await exported.arrayBuffer()))['xl/workbook.xml']);
  assert.equal((await f.request('/api/admin/backups/latest', staff)).status, 403);
  const backup = await f.request('/api/admin/backups/latest', minister);
  assert.equal(backup.status, 200);
  const files = unzipSync(new Uint8Array(await backup.arrayBuffer()));
  assert.ok(Object.keys(files).some((key) => key.endsWith('.sqlite')));
  assert.ok(Object.keys(files).some((key) => key.includes('manifest')));
  assert.equal((await f.request('/api/logout', staff, 'POST', {})).status, 200);
  assert.equal((await f.request('/api/me', staff)).status, 401);
});

test('multipart 上传与图片预览通过 Function 返回原始文件字节', async (t) => {
  const f = await fixture(t),
    cookie = await f.login('minister');
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const form = new FormData();
  for (const [name, value] of Object.entries(taskPayload('带附件的任务')))
    form.set(name, typeof value === 'object' ? JSON.stringify(value) : value);
  form.append('attachments', new Blob([image], { type: 'image/png' }), '示例.png');
  const response = await f.request('/api/tasks', cookie, 'POST', form);
  assert.equal(response.status, 200, await response.clone().text());
  const { id } = await response.json();
  const detail = await (await f.request('/api/tasks/' + id, cookie)).json();
  const file = await f.request(
    '/api/attachments/' + detail.attachments[0].id + '?preview=1',
    cookie,
  );
  assert.match(file.headers.get('content-type'), /image\/png/);
  assert.match(file.headers.get('content-disposition'), /^inline;/);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), image);
});

test('Function 链路完整接收 5 个各 10 MiB 的附件', async (t) => {
  const f = await fixture(t),
    cookie = await f.login('minister');
  const boundary = '----publicity-site-capacity-boundary';
  const image = Buffer.alloc(10 * 1024 * 1024);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
  function* parts() {
    for (const [name, value] of Object.entries(taskPayload('最大附件容量')))
      yield Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${typeof value === 'object' ? JSON.stringify(value) : value}\r\n`,
      );
    for (let index = 0; index < 5; index++) {
      yield Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="limit-${index}.png"\r\nContent-Type: image/png\r\n\r\n`,
      );
      yield image;
      yield Buffer.from('\r\n');
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  }
  const response = await fetch(f.base + '/functions/v1/app/api/tasks', {
    method: 'POST',
    headers: {
      origin: f.base,
      cookie,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body: Readable.from(parts()),
    duplex: 'half',
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { id } = await response.json();
  const detail = await (await f.request('/api/tasks/' + id, cookie)).json();
  assert.equal(detail.attachments.length, 5);
  assert.ok(detail.attachments.every((file) => file.size === image.length));
});

test('转发保留幂等键与草稿修订冲突', async (t) => {
  const f = await fixture(t),
    cookie = await f.login('minister');
  const headers = { 'idempotency-key': crypto.randomUUID() };
  const payload = taskPayload();
  const first = await (await f.request('/api/tasks', cookie, 'POST', payload, headers)).json();
  assert.ok(first.id);
  const second = await (await f.request('/api/tasks', cookie, 'POST', payload, headers)).json();
  assert.equal(second.id, first.id);
  const draftPath = '/api/drafts?key=create%3Anew';
  const content = { fields: { title: ['第一版'] }, slots: [], files: [] };
  const saved = await f.request(draftPath, cookie, 'PUT', { content, expectedRevision: 0 });
  assert.equal(saved.status, 200, await saved.clone().text());
  const conflict = await f.request(draftPath, cookie, 'PUT', { content, expectedRevision: 0 });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /另一设备/);
});

test('Function 后不同客户端独立限流，伪造地址不能绕过来源或账号限制', async (t) => {
  const f = await fixture(t, { demo: false });
  const handler = createSiteHandler({
    backendUrl: f.backendBase,
    secret: testProxySecret,
    origins: [f.base],
    allowLocal: true,
  });
  async function attempt(client, account, extra = {}) {
    const response = await handler(
      new Request(f.base + '/functions/v1/app/api/web/login', {
        method: 'POST',
        headers: { origin: f.base, 'content-type': 'application/json', ...extra },
        body: JSON.stringify({ studentId: account, password: 'bad' }),
      }),
      { remoteAddr: { hostname: client } },
    );
    await response.text();
    return response.status;
  }
  for (let i = 1; i <= 31; i++)
    assert.equal(await attempt(`198.51.100.${i}`, `PA${String(i).padStart(8, '0')}`), 400);
  for (let i = 1; i <= 31; i++)
    assert.equal(
      await attempt('203.0.113.1', `PB${String(i).padStart(8, '0')}`, {
        'x-forwarded-for': `192.0.2.${i}`,
        'x-publicity-proxy-client-address': `192.0.2.${i}`,
      }),
      i <= 30 ? 400 : 429,
    );
  assert.equal(await attempt('203.0.113.2', 'PC00000001'), 400);
  for (let i = 1; i <= 31; i++)
    assert.equal(await attempt(`192.0.2.${i}`, 'PD00000001'), i <= 30 ? 400 : 429);
});

test('Function 仅采信明确配置的入口代理链，来源地址签名后不能被篡改', async (t) => {
  const resolve = createSiteClientAddressResolver(['10.0.0.0/8', '::1']);
  const request = new Request('https://site.example/api/me', {
    headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.9, 10.1.2.3' },
  });
  assert.equal(resolve(request, '10.4.5.6'), '198.51.100.9');
  assert.equal(resolve(request, '203.0.113.1'), '203.0.113.1');
  assert.equal(resolve(request, '::ffff:203.0.113.1'), '203.0.113.1');
  assert.equal(resolve(new Request('https://site.example/api/me'), '::1'), '::1');
  assert.throws(() => createSiteClientAddressResolver(['https://evil.example']));
  const f = await fixture(t);
  const headers = new Headers({
    accept: '*/*',
    'x-publicity-proxy-origin': f.base,
    'x-publicity-proxy-client-address': '198.51.100.1',
  });
  headers.set(timestampHeader, String(Date.now()));
  headers.set(nonceHeader, crypto.randomUUID());
  headers.set(signatureHeader, await signature(testProxySecret, 'GET', '/api/config', headers));
  headers.set('x-publicity-proxy-client-address', '198.51.100.2');
  assert.equal((await fetch(f.backendBase + '/api/config', { headers })).status, 403);
});

test('真实账号通过 Function 完成初始化、审核、一次性邀请码、改密和停用', async (t) => {
  const setupCode = 'site-setup-fixture-at-least-32-characters';
  const inviteCode = 'site-invite-fixture-at-least-32-characters';
  const f = await fixture(t, { demo: false, setupCode, inviteCode });
  const profile = (studentId, position = '干事') => ({
    studentId,
    position,
    name: '核验成员',
    nickname: '核验成员',
    password: 'Fixture-pass-123',
    passwordConfirm: 'Fixture-pass-123',
  });
  const session = (response) => response.headers.get('set-cookie')?.split(';')[0];
  assert.equal((await f.request('/api/me')).status, 401);
  const setup = await f.request('/api/web/setup', '', 'POST', {
    ...profile('QA00000001', '部长'),
    setupCode,
  });
  assert.equal(setup.status, 200);
  const minister = session(setup);
  assert.equal((await (await f.request('/api/me', minister)).json()).accessRole, 'minister');
  const pending = await f.request('/api/web/register', '', 'POST', profile('QA00000002', '副部长'));
  const registered = await pending.json();
  assert.equal(registered.pending, true);
  assert.equal(session(pending), undefined);
  assert.equal(
    (
      await f.request('/api/web/login', '', 'POST', {
        studentId: 'QA00000002',
        password: 'Fixture-pass-123',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request(`/api/admin/registrations/${registered.user.id}/review`, minister, 'POST', {
        decision: 'approved',
      })
    ).status,
    200,
  );
  const approved = await f.request('/api/web/login', '', 'POST', {
    studentId: 'QA00000002',
    password: 'Fixture-pass-123',
  });
  assert.equal(approved.status, 200);
  const oldSession = session(approved);
  const changed = await f.request('/api/web/password', oldSession, 'POST', {
    oldPassword: 'Fixture-pass-123',
    newPassword: 'Changed-pass-123',
    newPasswordConfirm: 'Changed-pass-123',
  });
  assert.equal(changed.status, 200);
  const newSession = session(changed);
  assert.notEqual(newSession, oldSession);
  assert.equal((await f.request('/api/me', oldSession)).status, 401);
  assert.equal((await f.request('/api/me', newSession)).status, 200);
  assert.equal(
    (
      await f.request('/api/web/register', '', 'POST', {
        ...profile('QA00000003', '部长'),
        inviteCode,
      })
    ).status,
    400,
  );
  const invited = await f.request('/api/web/register', '', 'POST', {
    ...profile('QA00000003', '副部长'),
    inviteCode,
    role: 'admin',
    status: 'approved',
  });
  assert.equal(invited.status, 200);
  const inviteUser = (await invited.json()).user;
  assert.equal(inviteUser.accessRole, 'staff');
  assert.equal(inviteUser.position, '干事');
  assert.equal((await f.request('/api/admin/registrations', session(invited))).status, 403);
  assert.equal(
    (await f.request('/api/web/register', '', 'POST', { ...profile('QA00000004'), inviteCode }))
      .status,
    403,
  );
  assert.notEqual((await (await f.request('/api/invite', minister)).json()).inviteCode, inviteCode);
  assert.equal(
    (await f.request(`/api/admin/users/${registered.user.id}/delete`, minister, 'POST', {})).status,
    200,
  );
  assert.equal((await f.request('/api/me', newSession)).status, 401);
  assert.equal(
    f.app.db.prepare('SELECT status FROM users WHERE id=?').get(registered.user.id).status,
    'deleted',
  );
});

test('跨站写入、直连、伪造签名、篡改和签名重放均拒绝', async (t) => {
  const f = await fixture(t),
    cookie = await f.login('minister');
  assert.equal(
    (
      await f.request('/api/tasks', cookie, 'POST', taskPayload(), {
        origin: 'https://evil.example',
      })
    ).status,
    403,
  );
  assert.equal((await fetch(f.backendBase + '/api/config')).status, 403);
  const headers = new Headers({
    origin: f.base,
    'x-publicity-proxy-origin': f.base,
    cookie,
    accept: '*/*',
  });
  headers.set(timestampHeader, String(Date.now()));
  headers.set(nonceHeader, crypto.randomUUID());
  headers.set(signatureHeader, await signature(testProxySecret, 'GET', '/api/me', headers));
  assert.equal((await fetch(f.backendBase + '/api/me', { headers })).status, 200);
  assert.equal((await fetch(f.backendBase + '/api/me', { headers })).status, 403);
  headers.set(nonceHeader, crypto.randomUUID());
  assert.equal((await fetch(f.backendBase + '/api/me', { headers })).status, 403);
  headers.set(signatureHeader, 'a'.repeat(64));
  assert.equal((await fetch(f.backendBase + '/api/me', { headers })).status, 403);
});

test('Function 只发送本系统 cookie；取消流和重定向不会泄露凭证', async () => {
  let captured;
  let cancelled = false;
  const handler = createSiteHandler({
    backendUrl: 'https://backend.example',
    secret: testProxySecret,
    origins: ['https://site.example'],
    fetch: async (url, options) => {
      captured = { url, options };
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'application/x-ndjson' } },
      );
    },
  });
  const response = await handler(
    new Request('https://site.example/functions/v1/app/api/me', {
      headers: {
        cookie: `qoder_secret=hidden; publicity_session=${'b'.repeat(64)}`,
        authorization: 'Bearer never-forward',
        'x-publicity-proxy-signature': 'caller-value',
      },
    }),
  );
  assert.equal(captured.options.headers.get('cookie'), `publicity_session=${'b'.repeat(64)}`);
  assert.equal(captured.options.headers.get('authorization'), null);
  assert.notEqual(captured.options.headers.get(signatureHeader), 'caller-value');
  await response.body.cancel();
  assert.ok(cancelled);
  assert.ok(captured.options.signal.aborted);
  const redirect = createSiteHandler({
    backendUrl: 'https://backend.example',
    secret: testProxySecret,
    origins: ['https://site.example'],
    fetch: async () => Response.redirect('https://evil.example'),
  });
  assert.equal((await redirect(new Request('https://site.example/api/me'))).status, 502);
});

test('NDJSON 首个事件无需等待回答结束，二进制和响应 cookie 不被 JSON 包装', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const handler = createSiteHandler({
    backendUrl: 'https://backend.example',
    secret: testProxySecret,
    origins: ['https://site.example'],
    fetch: async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('{"type":"status"}\n'));
            await gate;
            controller.enqueue(new TextEncoder().encode('{"type":"done"}\n'));
            controller.close();
          },
        }),
        {
          headers: {
            'content-type': 'application/x-ndjson',
            'set-cookie': `publicity_session=${'a'.repeat(64)}; HttpOnly; SameSite=Strict; Path=/`,
          },
        },
      ),
  });
  const response = await handler(
    new Request('https://site.example/api/assistant/chat', {
      method: 'POST',
      headers: { origin: 'https://site.example', 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  assert.match(response.headers.get('set-cookie'), /; Secure/);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /status/);
  release();
  assert.match(new TextDecoder().decode((await reader.read()).value), /done/);
  assert.ok((await reader.read()).done);
  reader.releaseLock();
});
