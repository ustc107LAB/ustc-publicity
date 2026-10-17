import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onboardingKey, onboardingSteps } from '../web/onboarding.js';

test('新手引导根据职务和助手开关展示当前可用功能', () => {
  const staff = onboardingSteps({ accessRole: 'staff' }, { assistantEnabled: false });
  assert.equal(staff.length, 5);
  assert.ok(!JSON.stringify(staff).includes('问问小宣'));
  assert.ok(!staff.some((step) => step.location.startsWith('成果审核')));
  const vice = onboardingSteps({ accessRole: 'vice_minister' }, { assistantEnabled: true });
  assert.equal(vice.length, 6);
  assert.match(JSON.stringify(vice), /副部长只能管理和审核自己负责的任务/);
  assert.match(JSON.stringify(vice), /问问小宣/);
  const minister = onboardingSteps({ access_role: 'minister' }, {});
  assert.match(JSON.stringify(minister), /处理入部申请/);
  assert.ok(!JSON.stringify(minister).includes('副部长只能'));
});

test('新手引导完成状态的键按账号隔离', () => {
  assert.notEqual(onboardingKey('member-a'), onboardingKey('member-b'));
  assert.notEqual(onboardingKey('a/b'), onboardingKey('a%2Fb'));
});
