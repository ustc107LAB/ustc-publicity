import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { approvedMember } from './helpers/approved-member.mjs';
async function fixture(t) {
  const uploadDir = mkdtempSync(join(tmpdir(), 'ustc-publicity-web-uploads-'));
  const app = createApp({
    setupCode: 'setup-code-at-least-16',
    inviteCode: 'invite-code-at-least-16',
    uploadDir,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => app.server.close(r));
    app.db.close();
    rmSync(uploadDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  return {
    ...app,
    base,
    async call(path, data, cookie = '', origin = base) {
      const r = await fetch(base + path, {
        method: data ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
        body: data ? JSON.stringify(data) : undefined,
      });
      return {
        status: r.status,
        body: await r.json(),
        cookie: r.headers.get('set-cookie')?.split(';')[0],
        headers: r.headers,
      };
    },
  };
}
const admin = {
  name: '部长',
  username: 'minister',
  password: 'A-secure-password-1',
  setupCode: 'setup-code-at-least-16',
};
test('demo cookie cannot replace the real workspace session', async (t) => {
  const f = await fixture(t),
    real = await f.call('/api/web/setup', admin),
    demo = createApp({ demo: true });
  await new Promise((r) => demo.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => demo.server.close(r));
    demo.db.close();
  });
  const base = 'http://127.0.0.1:' + demo.server.address().port;
  const login = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'minister' }),
  });
  assert.equal(login.status, 200);
  const demoCookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(demoCookie, /^publicity_demo_session=/);
  const combined = real.cookie + '; ' + demoCookie;
  assert.equal((await f.call('/api/me', undefined, combined)).body.name, '部长');
  assert.equal(
    (await (await fetch(base + '/api/me', { headers: { Cookie: combined } })).json()).name,
    '部长（演示）',
  );
});
test('web setup is guarded and邀请码注册只能自动创建干事账号', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/web/setup', { ...admin, setupCode: 'wrong' })).status, 403);
  const a = await f.call('/api/web/setup', admin);
  assert.equal(a.status, 200);
  assert.equal(a.body.user.role, 'admin');
  assert.equal(a.body.token, undefined);
  assert.match(a.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await f.call('/api/web/setup', { ...admin, username: 'another' })).status, 409);
  assert.equal((await f.call('/api/config')).body.setupRequired, false);
  assert.equal((await f.call('/api/me', undefined, a.cookie)).body.name, '部长');
  assert.equal(
    (
      await f.call('/api/web/register', {
        name: '同学',
        studentId: 'PB25331946',
        passwordConfirm: 'Student-pass-1',
        password: 'Student-pass-1',
        inviteCode: 'bad',
      })
    ).status,
    403,
  );
  const m = await f.call('/api/web/register', {
    name: '同学',
    studentId: 'PB25331946',
    passwordConfirm: 'Student-pass-1',
    password: 'Student-pass-1',
    inviteCode: 'invite-code-at-least-16',
    role: 'admin',
  });
  assert.equal(m.status, 200);
  assert.equal(m.body.user.role, 'member');
  assert.equal(m.body.pending, undefined);
  assert.equal(m.body.user.status, 'approved');
  assert.equal(m.body.user.accessRole, 'staff');
  assert.equal(m.body.user.position, '干事');
  assert.ok(m.cookie);
  assert.equal((await f.call('/api/invite', undefined, m.cookie)).status, 403);
  assert.deepEqual((await f.call('/api/admin/registrations', undefined, a.cookie)).body, []);
  const rotatedInvite = await f.call('/api/invite', undefined, a.cookie);
  assert.notEqual(rotatedInvite.body.inviteCode, 'invite-code-at-least-16');
  const memberLogin = await f.call('/api/web/login', {
    studentId: 'PB25331946',
    password: 'Student-pass-1',
  });
  assert.equal((await f.call('/api/invite', undefined, memberLogin.cookie)).status, 403);
  assert.equal(
    (await f.call('/api/invite', undefined, a.cookie)).body.inviteCode,
    rotatedInvite.body.inviteCode,
  );
  assert.equal((await f.call('/api/logout', {}, a.cookie, 'https://attacker.example')).status, 403);
  assert.equal((await f.call('/api/me', undefined, a.cookie)).status, 200);
  const logout = await f.call('/api/logout', {}, a.cookie);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await f.call('/api/me', undefined, a.cookie)).status, 401);
  assert.equal(
    f.db
      .prepare('SELECT password_hash FROM credentials WHERE username=?')
      .get('minister')
      .password_hash.includes(admin.password),
    false,
  );
});
test('password login and change revoke all previous sessions', async (t) => {
  const f = await fixture(t),
    a = await f.call('/api/web/setup', admin);
  assert.equal(
    (await f.call('/api/web/login', { username: 'minister', password: 'wrong-pass-123' })).status,
    401,
  );
  const b = await f.call('/api/web/login', { username: 'MINISTER', password: admin.password });
  assert.equal(b.status, 200);
  assert.equal(
    (
      await f.call(
        '/api/web/password',
        { oldPassword: 'wrong-pass-123', newPassword: 'new-strong-pass-456' },
        a.cookie,
      )
    ).status,
    403,
  );
  const changed = await f.call(
    '/api/web/password',
    { oldPassword: admin.password, newPassword: 'new-strong-pass-456' },
    a.cookie,
  );
  assert.equal(changed.status, 200);
  assert.equal((await f.call('/api/me', undefined, a.cookie)).status, 401);
  assert.equal((await f.call('/api/me', undefined, b.cookie)).status, 401);
  assert.equal((await f.call('/api/me', undefined, changed.cookie)).status, 200);
  assert.equal(
    (await f.call('/api/web/login', { username: 'minister', password: admin.password })).status,
    401,
  );
  assert.equal(
    (await f.call('/api/web/login', { username: 'minister', password: 'new-strong-pass-456' }))
      .status,
    200,
  );
});
test('members update their own nickname and image avatar through the profile endpoint', async (t) => {
  const f = await fixture(t),
    session = await f.call('/api/web/setup', admin);
  const profile = await fetch(f.base + '/api/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: session.cookie, Origin: f.base },
    body: JSON.stringify({ nickname: '新昵称' }),
  });
  assert.equal(profile.status, 200);
  assert.equal((await profile.json()).user.nickname, '新昵称');

  const form = new FormData();
  form.append('nickname', '新昵称');
  form.append(
    'avatar',
    new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }),
    'portrait.png',
  );
  const uploaded = await fetch(f.base + '/api/profile', {
    method: 'PUT',
    headers: { Cookie: session.cookie, Origin: f.base },
    body: form,
  });
  assert.equal(uploaded.status, 200);
  const user = (await uploaded.json()).user;
  assert.equal(user.nickname, '新昵称');
  assert.match(user.avatarUrl, /^\/api\/avatars\/[a-f0-9-]{36}$/);
  const avatar = await fetch(f.base + user.avatarUrl, { headers: { Cookie: session.cookie } });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.headers.get('content-type'), 'image/png');
  assert.match(avatar.headers.get('content-disposition'), /^inline;/);
  assert.equal((await avatar.arrayBuffer()).byteLength, 8);
  const firstAvatarId = f.db
    .prepare('SELECT avatar_attachment_id FROM users WHERE id=?')
    .get(session.body.user.id).avatar_attachment_id;
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);

  const replacement = new FormData();
  replacement.append('nickname', '新昵称');
  replacement.append(
    'avatar',
    new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }),
    'replacement.png',
  );
  const replaced = await fetch(f.base + '/api/profile', {
    method: 'PUT',
    headers: { Cookie: session.cookie, Origin: f.base },
    body: replacement,
  });
  assert.equal(replaced.status, 200);
  assert.notEqual(
    f.db.prepare('SELECT avatar_attachment_id FROM users WHERE id=?').get(session.body.user.id)
      .avatar_attachment_id,
    firstAvatarId,
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);

  const invalid = new FormData();
  invalid.append('nickname', '新昵称');
  invalid.append('avatar', new Blob(['not an image'], { type: 'application/pdf' }), 'profile.pdf');
  const rejected = await fetch(f.base + '/api/profile', {
    method: 'PUT',
    headers: { Cookie: session.cookie, Origin: f.base },
    body: invalid,
  });
  assert.equal(rejected.status, 400);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);
});
test('web assets available; secret files and source never served; security headers', async (t) => {
  const f = await fixture(t);
  for (const path of ['/', '/app.js', '/style.css', '/favicon.svg']) {
    const r = await fetch(f.base + path);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.notEqual(r.headers.get('content-type'), 'application/json; charset=utf-8');
  }
  for (const path of ['/.env', '/server/app.mjs', '/data/production.sqlite', '/../.env']) {
    const r = await fetch(f.base + path);
    assert.notEqual(r.status, 200);
  }
  // Revisits validate with ETag instead of downloading the module again.
  const asset = await fetch(f.base + '/app.js');
  const etag = asset.headers.get('etag');
  assert.ok(etag);
  assert.equal(asset.headers.get('cache-control'), 'no-cache');
  const revalidated = await fetch(f.base + '/app.js', { headers: { 'If-None-Match': etag } });
  assert.equal(revalidated.status, 304);
  assert.equal((await revalidated.text()).length, 0);
  const changed = await fetch(f.base + '/app.js', { headers: { 'If-None-Match': '"stale"' } });
  assert.equal(changed.status, 200);
  assert.equal((await changed.text()).length > 0, true);
  const r = await fetch(f.base + '/api/web/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(admin),
  });
  assert.equal(r.status, 415);
});
test('cookie-based browser accounts complete publish, claim, submit and approve', async (t) => {
  const f = await fixture(t),
    a = await f.call('/api/web/setup', admin),
    m = await approvedMember(f.call, a.cookie);
  const created = await f.call(
    '/api/tasks',
    {
      title: '网页闭环测试',
      description: '提交推送初稿',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '文案', capacity: 1, hours: 2 }],
    },
    a.cookie,
  );
  assert.equal(created.status, 200);
  const task = (await f.call('/api/tasks/' + created.body.id, undefined, m.cookie)).body;
  const c = await f.call('/api/slots/' + task.slots[0].id + '/claim', {}, m.cookie);
  assert.equal(c.status, 200);
  assert.equal(
    (
      await f.call(
        '/api/claims/' + c.body.id + '/submit',
        { note: '已完成', link: 'https://example.com/draft', hours: 2 },
        m.cookie,
      )
    ).status,
    200,
  );
  const d = (await f.call('/api/tasks/' + task.id, undefined, a.cookie)).body;
  assert.equal(
    (
      await f.call(
        '/api/claims/' + c.body.id + '/review',
        { decision: 'approved', submissionId: d.slots[0].claims[0].submissions[0].id },
        a.cookie,
      )
    ).status,
    200,
  );
  assert.equal((await f.call('/api/tasks', undefined, m.cookie)).body[0].complete, true);
});
