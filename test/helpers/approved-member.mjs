import assert from 'node:assert/strict';

// Task/attachment fixtures must go through the same review gate as real members.
export async function approvedMember(call, chairmanCookie, profile = {}) {
  const data = {
    studentId: 'PB25331946',
    name: '同学',
    nickname: '同学',
    position: '干事',
    password: 'Student-pass-1',
    ...profile,
  };
  const registration = await call('/api/web/register', { ...data, passwordConfirm: data.password });
  assert.equal(registration.status, 200);
  assert.equal(registration.body.pending, true);
  assert.equal(registration.cookie, undefined);
  const review = await call(
    '/api/admin/registrations/' + registration.body.user.id + '/review',
    { decision: 'approved' },
    chairmanCookie,
  );
  assert.equal(review.status, 200);
  const login = await call('/api/web/login', {
    studentId: data.studentId,
    password: data.password,
  });
  assert.equal(login.status, 200);
  return login;
}
