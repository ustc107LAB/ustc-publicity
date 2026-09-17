import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';

const setupCode = 'setup-code-at-least-16',
  inviteCode = 'invite-code-at-least-16';
async function fixture(t, options = {}) {
  const app = createApp({ setupCode, inviteCode, ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  async function call(path, data, cookie = '', extraHeaders = {}) {
    const response = await fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  return { app, call };
}

test('反向代理限流只在显式信任时读取转发地址，并始终限制目标账号', async (t) => {
  const direct = await fixture(t);
  for (let index = 1; index <= 31; index += 1) {
    const result = await direct.call(
      '/api/web/login',
      {
        studentId: `PX${String(index).padStart(8, '0')}`,
        password: 'Wrong-pass-123',
      },
      '',
      { 'X-Forwarded-For': `203.0.113.${index}` },
    );
    assert.equal(result.status, index <= 30 ? 401 : 429);
  }

  const proxied = await fixture(t, { trustProxy: true });
  for (let index = 1; index <= 31; index += 1) {
    const result = await proxied.call(
      '/api/web/login',
      {
        studentId: `PY${String(index).padStart(8, '0')}`,
        password: 'Wrong-pass-123',
      },
      '',
      { 'X-Forwarded-For': `203.0.113.${index}` },
    );
    assert.equal(result.status, 401);
  }

  for (let index = 1; index <= 31; index += 1) {
    const result = await proxied.call(
      '/api/web/login',
      { studentId: 'PZ99999999', password: 'Wrong-pass-123' },
      '',
      { 'X-Forwarded-For': `198.51.100.${index}` },
    );
    assert.equal(result.status, index <= 30 ? 401 : 429);
  }
});
const chairman = {
  studentId: 'PB25331945',
  name: '部长',
  position: '部长',
  nickname: '宣传部长',
  password: 'Chair-pass-123',
  passwordConfirm: 'Chair-pass-123',
  setupCode,
};
const applicant = {
  studentId: 'PB25331946',
  name: '张同学',
  position: '副部长',
  nickname: '小张',
  password: 'Member-pass-123',
  passwordConfirm: 'Member-pass-123',
};

test('一次性邀请码只能自动入职为干事，且成功后立即轮换', async (t) => {
  const f = await fixture(t);
  const chair = await f.call('/api/web/setup', chairman);
  const before = f.app.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  for (const payload of [
    { username: 'legacy', name: '旧参数', password: applicant.password },
    {
      username: 'legacy',
      name: '旧参数',
      password: applicant.password,
      inviteCode,
      role: 'admin',
      status: 'approved',
    },
    { ...applicant, studentId: undefined },
    { ...applicant, passwordConfirm: undefined },
  ]) {
    const r = await f.call('/api/web/register', payload);
    assert.equal(r.status, 400);
    assert.equal(r.cookie, undefined);
  }
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM users').get().n, before);
  const registration = await f.call('/api/web/register', {
    ...applicant,
    role: 'admin',
    position: '副部长',
    status: 'approved',
    pending: false,
    inviteCode,
  });
  assert.equal(registration.status, 200);
  assert.equal(registration.body.pending, undefined);
  assert.equal(registration.body.user.role, 'member');
  assert.equal(registration.body.user.status, 'approved');
  assert.equal(registration.body.user.accessRole, 'staff');
  assert.equal(registration.body.user.position, '干事');
  assert.ok(registration.cookie);
  assert.equal(registration.body.token, undefined);
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?')
      .get(registration.body.user.id).n,
    1,
  );
  assert.equal((await f.call('/api/tasks', undefined, registration.cookie)).status, 200);
  const currentInvite = await f.call('/api/invite', undefined, chair.cookie);
  assert.equal(currentInvite.status, 200);
  assert.notEqual(currentInvite.body.inviteCode, inviteCode);
  assert.match(currentInvite.body.inviteCode, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(
    (
      await f.call('/api/web/register', {
        ...applicant,
        studentId: 'PB25331947',
        nickname: '旧码申请者',
        inviteCode,
      })
    ).status,
    403,
  );
  const secondRegistration = await f.call('/api/web/register', {
    ...applicant,
    studentId: 'PB25331947',
    nickname: '新码申请者',
    inviteCode: currentInvite.body.inviteCode,
  });
  assert.equal(secondRegistration.status, 200);
  const nextInvite = await f.call('/api/invite', undefined, chair.cookie);
  assert.notEqual(nextInvite.body.inviteCode, currentInvite.body.inviteCode);
  const reviewPath = '/api/admin/registrations/' + registration.body.user.id + '/review';
  assert.equal((await f.call('/api/admin/registrations', undefined, chair.cookie)).body.length, 0);
  assert.equal((await f.call(reviewPath, { decision: 'approved' }, chair.cookie)).status, 409);
  const login = await f.call('/api/web/login', {
    studentId: applicant.studentId,
    password: applicant.password,
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.accessRole, 'staff');
  for (const [path, data] of [
    ['/api/admin/registrations', undefined],
    [reviewPath, { decision: 'approved' }],
    ['/api/admin/users/' + chair.body.user.id + '/delete', {}],
    [
      '/api/admin/users/' + chair.body.user.id + '/reset-password',
      { newPassword: 'New-pass-123', newPasswordConfirm: 'New-pass-123' },
    ],
    ['/api/exports/work-records?from=2026-09-01&to=2026-09-11', undefined],
    ['/api/tasks', { title: 'unauthorized' }],
  ])
    assert.equal((await f.call(path, data, login.cookie)).status, 403, path);
  assert.equal((await f.call('/api/web/demo', { account: 'minister' })).status, 404);
});

test('被退回申请须原密码重交并再次审核，停用账号不能重注册', async (t) => {
  const f = await fixture(t),
    chair = await f.call('/api/web/setup', chairman);
  const registration = await f.call('/api/web/register', applicant);
  assert.equal(registration.body.pending, true);
  assert.equal(registration.cookie, undefined);
  const reviewPath = '/api/admin/registrations/' + registration.body.user.id + '/review';
  assert.equal(
    (await f.call(reviewPath, { decision: 'rejected', note: '请核实资料' }, chair.cookie)).status,
    200,
  );
  assert.equal(
    (
      await f.call('/api/web/login', {
        studentId: applicant.studentId,
        password: applicant.password,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call('/api/web/register', {
        ...applicant,
        password: 'Attacker-pass-123',
        passwordConfirm: 'Attacker-pass-123',
      })
    ).status,
    403,
  );
  const retry = await f.call('/api/web/register', applicant);
  assert.equal(retry.body.pending, true);
  assert.equal(retry.cookie, undefined);
  assert.equal(retry.body.user.id, registration.body.user.id);
  assert.equal(
    (
      await f.call('/api/web/login', {
        studentId: applicant.studentId,
        password: applicant.password,
      })
    ).status,
    403,
  );
  assert.equal((await f.call(reviewPath, { decision: 'approved' }, chair.cookie)).status, 200);
  assert.equal(
    (await f.call('/api/admin/users/' + registration.body.user.id + '/delete', {}, chair.cookie))
      .status,
    200,
  );
  assert.equal((await f.call('/api/web/register', applicant)).status, 409);
});

test('学号格式、密码确认和部长注册审核流程', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/web/setup', chairman)).status, 200);
  assert.equal(
    (await f.call('/api/web/register', { ...applicant, studentId: 'pb25331946' })).status,
    400,
  );
  assert.equal(
    (await f.call('/api/web/register', { ...applicant, passwordConfirm: 'different-pass-1' }))
      .status,
    400,
  );
  const registered = await f.call('/api/web/register', applicant);
  assert.equal(registered.status, 200);
  assert.equal(registered.body.pending, true);
  assert.equal(registered.cookie, undefined);
  assert.equal(registered.body.user.studentId, applicant.studentId);
  assert.equal(registered.body.user.nickname, applicant.nickname);
  assert.equal(registered.body.user.position, '副部长');
  assert.equal((await f.call('/api/web/register', applicant)).status, 409);
  assert.equal(
    (
      await f.call('/api/web/login', {
        studentId: applicant.studentId,
        password: applicant.password,
      })
    ).status,
    403,
  );
  const chairmanCookie = (
    await f.call('/api/web/login', { studentId: chairman.studentId, password: chairman.password })
  ).cookie;
  assert.equal(
    (await f.call('/api/admin/registrations', undefined, chairmanCookie)).body.length,
    1,
  );
  assert.equal((await f.call('/api/admin/registrations', undefined, undefined)).status, 401);
  assert.equal(
    (
      await f.call(
        '/api/admin/registrations/' + registered.body.user.id + '/review',
        { decision: 'approved', note: '' },
        chairmanCookie,
      )
    ).status,
    200,
  );
  const login = await f.call('/api/web/login', {
    studentId: applicant.studentId,
    password: applicant.password,
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.studentId, applicant.studentId);
  assert.equal(login.body.user.status, 'approved');
});

test('部长可以重置成员密码，停用后可永久删除账号及个人工作记录', async (t) => {
  const f = await fixture(t),
    setup = await f.call('/api/web/setup', chairman),
    chairmanCookie = setup.cookie;
  const registered = await f.call('/api/web/register', applicant);
  assert.equal(
    (
      await f.call(
        '/api/admin/registrations/' + registered.body.user.id + '/review',
        { decision: 'approved' },
        chairmanCookie,
      )
    ).status,
    200,
  );
  const member = await f.call('/api/web/login', {
    studentId: applicant.studentId,
    password: applicant.password,
  });
  const created = await f.call(
    '/api/tasks',
    {
      title: '账号管理测试任务',
      description: '保留工作记录',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '文案', capacity: 1, hours: 1 }],
    },
    chairmanCookie,
  );
  const task = await f.call('/api/tasks/' + created.body.id, undefined, member.cookie);
  const claim = await f.call('/api/slots/' + task.body.slots[0].id + '/claim', {}, member.cookie);
  assert.equal(claim.status, 200);
  assert.equal(
    (
      await f.call(
        '/api/admin/users/' + registered.body.user.id + '/reset-password',
        { newPassword: 'Reset-pass-456', newPasswordConfirm: 'Reset-pass-456' },
        chairmanCookie,
      )
    ).status,
    200,
  );
  assert.equal((await f.call('/api/tasks', undefined, member.cookie)).status, 401);
  const resetMember = await f.call('/api/web/login', {
    studentId: applicant.studentId,
    password: 'Reset-pass-456',
  });
  assert.equal(resetMember.status, 200);
  assert.equal(
    (
      await f.call(
        '/api/claims/' + claim.body.id + '/submit',
        { note: '等待修改的初稿', link: '', hours: 1 },
        resetMember.cookie,
      )
    ).status,
    200,
  );
  const submittedTask = await f.call('/api/tasks/' + created.body.id, undefined, chairmanCookie),
    submissionId = submittedTask.body.slots[0].claims[0].submissions[0].id;
  assert.equal(
    (
      await f.call(
        '/api/claims/' + claim.body.id + '/review',
        { decision: 'revision', note: '请修改后重交', submissionId },
        chairmanCookie,
      )
    ).status,
    200,
  );
  const blockedDeletion = await f.call(
    '/api/admin/users/' + registered.body.user.id + '/delete',
    {},
    chairmanCookie,
  );
  assert.equal(blockedDeletion.status, 409);
  assert.match(blockedDeletion.body.error, /仍有未结束的岗位/);
  assert.equal(
    (
      await f.call(
        '/api/admin/users/' + registered.body.user.id + '/purge',
        { confirmation: '永久删除' },
        chairmanCookie,
      )
    ).status,
    409,
  );
  assert.equal((await f.call('/api/tasks', undefined, resetMember.cookie)).status, 200);
  assert.equal(
    (
      await f.call(
        '/api/claims/' + claim.body.id + '/withdraw',
        { reason: '账号停用前完成工作交接' },
        resetMember.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (await f.call('/api/admin/users/' + registered.body.user.id + '/delete', {}, chairmanCookie))
      .status,
    200,
  );
  assert.equal((await f.call('/api/tasks', undefined, resetMember.cookie)).status, 401);
  assert.equal(
    f.app.db.prepare('SELECT status FROM users WHERE id=?').get(registered.body.user.id).status,
    'deleted',
  );
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM claims WHERE user_id=?')
      .get(registered.body.user.id).n,
    1,
  );
  assert.equal(
    f.app.db.prepare('SELECT status FROM claims WHERE id=?').get(claim.body.id).status,
    'withdrawn',
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE claim_id=?').get(claim.body.id).n,
    1,
  );
  const missingConfirmation = await f.call(
    '/api/admin/users/' + registered.body.user.id + '/purge',
    { confirmation: '删除' },
    chairmanCookie,
  );
  assert.equal(missingConfirmation.status, 400);
  const purged = await f.call(
    '/api/admin/users/' + registered.body.user.id + '/purge',
    { confirmation: '永久删除' },
    chairmanCookie,
  );
  assert.equal(purged.status, 200);
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM users WHERE id=?').get(registered.body.user.id).n,
    0,
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM claims WHERE id=?').get(claim.body.id).n,
    0,
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE claim_id=?').get(claim.body.id).n,
    0,
  );
  assert.equal(
    (await f.call('/api/stats', undefined, chairmanCookie)).body.some(
      (item) => item.id === registered.body.user.id,
    ),
    false,
  );
  const registeredAgain = await f.call('/api/web/register', applicant);
  assert.equal(registeredAgain.status, 200);
  assert.equal(registeredAgain.body.pending, true);
});

test('永久删除副部长时公共任务转交部长，受影响成果重新进入待审核', async (t) => {
  const f = await fixture(t),
    setup = await f.call('/api/web/setup', chairman),
    chairmanCookie = setup.cookie,
    viceRegistration = await f.call('/api/web/register', applicant),
    staffApplicant = {
      ...applicant,
      studentId: 'PB25331947',
      name: '李同学',
      nickname: '小李',
    },
    staffRegistration = await f.call('/api/web/register', staffApplicant);
  await f.call(
    '/api/admin/registrations/' + viceRegistration.body.user.id + '/review',
    { decision: 'approved', accessRole: 'vice_minister' },
    chairmanCookie,
  );
  await f.call(
    '/api/admin/registrations/' + staffRegistration.body.user.id + '/review',
    { decision: 'approved', accessRole: 'staff' },
    chairmanCookie,
  );
  const vice = await f.call('/api/web/login', {
      studentId: applicant.studentId,
      password: applicant.password,
    }),
    staff = await f.call('/api/web/login', {
      studentId: staffApplicant.studentId,
      password: staffApplicant.password,
    }),
    created = await f.call(
      '/api/tasks',
      {
        title: '副部长发布的公共任务',
        description: '删除账号后任务应保留',
        deadline: new Date(Date.now() + 86400000).toISOString(),
        slots: [{ name: '文案', capacity: 1, hours: 2 }],
      },
      vice.cookie,
    ),
    detail = await f.call('/api/tasks/' + created.body.id, undefined, staff.cookie),
    claim = await f.call('/api/slots/' + detail.body.slots[0].id + '/claim', {}, staff.cookie);
  await f.call(
    '/api/claims/' + claim.body.id + '/submit',
    { note: '待验收成果', link: '', hours: 2 },
    staff.cookie,
  );
  const submitted = await f.call('/api/tasks/' + created.body.id, undefined, vice.cookie),
    submissionId = submitted.body.slots[0].claims[0].submissions[0].id;
  assert.equal(
    (
      await f.call(
        '/api/claims/' + claim.body.id + '/review',
        { decision: 'approved', note: '', submissionId },
        vice.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.call(
        '/api/admin/users/' + viceRegistration.body.user.id + '/delete',
        {},
        chairmanCookie,
      )
    ).status,
    200,
  );
  const purged = await f.call(
    '/api/admin/users/' + viceRegistration.body.user.id + '/purge',
    { confirmation: '永久删除' },
    chairmanCookie,
  );
  assert.equal(purged.status, 200);
  assert.equal(purged.body.transferredTasks, 1);
  assert.equal(purged.body.reopenedClaims, 1);
  assert.equal(
    f.app.db.prepare('SELECT created_by FROM tasks WHERE id=?').get(created.body.id).created_by,
    setup.body.user.id,
  );
  assert.equal(
    f.app.db.prepare('SELECT status FROM claims WHERE id=?').get(claim.body.id).status,
    'submitted',
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE submission_id=?').get(submissionId).n,
    0,
  );
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE instr(detail,?)>0')
      .get(applicant.studentId).n,
    0,
  );
  const preserved = await f.call('/api/tasks/' + created.body.id, undefined, chairmanCookie);
  assert.equal(preserved.status, 200);
  assert.equal(preserved.body.slots[0].claims[0].status, 'submitted');
  assert.deepEqual(f.app.db.prepare('PRAGMA foreign_key_check').all(), []);
});
