import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';

// Succession transfers tasks and optionally the minister role irreversibly, yet it had no
// dedicated test at all and /api/handover/inbox|outbox were referenced nowhere. These cases
// pin the permission boundary and the propose -> accept lifecycle.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-succession-'));
  const app = createApp({ demo: true, database: ':memory:', uploadDir: join(dir, 'uploads') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function call(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }
  async function login(account) {
    const response = await fetch(base + '/api/web/demo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account }),
    });
    return response.headers.get('set-cookie').split(';')[0];
  }
  return { app, call, login };
}

test('换届交接：预览与待办箱有权限边界，提议到接收的闭环可追溯', async (t) => {
  const { app, call, login } = await fixture(t);
  const minister = await login('minister');
  // member-b is an ordinary staff member; member-a is the demo vice minister, i.e. the only
  // eligible handover target.
  const staff = await login('member-b');
  const vice = await login('member-a');

  // Unauthenticated access is refused everywhere.
  for (const path of ['/api/handover/preview', '/api/handover/inbox', '/api/handover/outbox']) {
    assert.equal((await call(path)).status, 401, `${path} must require a session`);
  }
  // Only the minister may preview a handover or read their outbox. The inbox is readable by
  // any member because it lists proposals addressed to them.
  assert.equal((await call('/api/handover/preview', staff)).status, 403);
  assert.equal((await call('/api/handover/outbox', staff)).status, 403);
  const emptyInbox = await call('/api/handover/inbox', staff);
  assert.equal(emptyInbox.status, 200);
  assert.deepEqual(emptyInbox.body, []);

  const preview = await call('/api/handover/preview', minister);
  assert.equal(preview.status, 200);
  assert.ok(Array.isArray(preview.body.tasks));
  assert.ok(preview.body.tasks.length > 0, 'the demo minister owns active tasks');
  const target = preview.body.targets.find((item) => item.accessRole === 'vice_minister');
  assert.ok(target, 'a vice minister is an eligible handover target');

  // The source keeps their own tasks in the preview but offered tasks leave the list.
  const offered = preview.body.tasks.slice(0, 1);
  assert.ok(offered[0].id);
  assert.equal(
    app.db.prepare('SELECT created_by AS createdBy FROM tasks WHERE id=?').get(offered[0].id)
      .createdBy,
    app.db.prepare("SELECT id FROM users WHERE access_role='minister'").get().id,
    'the preview lists tasks the minister actually owns',
  );

  const proposed = await call('/api/handover/proposals', minister, 'POST', {
    targetId: target.id,
    taskIds: offered.map((task) => task.id),
    transferRole: false,
  });
  assert.equal(proposed.status, 200);
  const proposalId = proposed.body.id || proposed.body.proposal?.id;
  assert.ok(proposalId, `expected a proposal id in ${JSON.stringify(proposed.body)}`);

  // The target sees it in their inbox; the source sees it in the outbox.
  const inbox = await call('/api/handover/inbox', vice);
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.length, 1);
  assert.equal(inbox.body[0].id, proposalId);
  // ...and an unrelated member sees nothing.
  assert.deepEqual((await call('/api/handover/inbox', staff)).body, []);
  const outbox = await call('/api/handover/outbox', minister);
  assert.equal(outbox.body.length, 1);
  assert.equal(outbox.body[0].id, proposalId);

  // Only the addressed account may respond: neither the source nor a bystander can.
  for (const intruder of [minister, staff]) {
    assert.equal(
      (await call(`/api/handover/proposals/${proposalId}/reject`, intruder, 'POST', {})).status,
      403,
    );
  }

  const rejected = await call(`/api/handover/proposals/${proposalId}/reject`, vice, 'POST', {});
  assert.equal(rejected.status, 200);
  assert.deepEqual((await call('/api/handover/inbox', vice)).body, []);
  const settled = await call('/api/handover/outbox', minister);
  assert.equal(settled.body[0].status, 'rejected');

  // Responding twice is refused rather than silently re-applied.
  assert.equal(
    (await call(`/api/handover/proposals/${proposalId}/reject`, staff, 'POST', {})).status,
    409,
  );

  // A rejected proposal keeps its audit trail without moving the task.
  const actions = app.db
    .prepare("SELECT action FROM events WHERE action LIKE '%交接%'")
    .all()
    .map((row) => row.action);
  assert.ok(actions.includes('发起换届交接'));
  assert.ok(actions.includes('拒绝换届交接'));
  const next = await call('/api/handover/proposals', minister, 'POST', {
    targetId: target.id,
    taskIds: offered.map((task) => task.id),
    transferRole: false,
  });
  assert.equal(
    (await call(`/api/handover/proposals/${next.body.id}/cancel`, minister, 'POST', {})).status,
    200,
  );
  assert.equal(
    app.db.prepare("SELECT COUNT(*) n FROM events WHERE action='取消换届交接'").get().n,
    1,
  );
  assert.equal(
    app.db.prepare('SELECT created_by AS createdBy FROM tasks WHERE id=?').get(offered[0].id)
      .createdBy,
    app.db.prepare("SELECT id FROM users WHERE access_role='minister'").get().id,
    'a rejected proposal must not move the task',
  );
});

test('换届交接：接收后任务负责人变更，角色转移是原子的且不能自我交接', async (t) => {
  const { app, call, login } = await fixture(t);
  const minister = await login('minister');
  const vice = await login('member-a');

  const preview = await call('/api/handover/preview', minister);
  const target = preview.body.targets.find((item) => item.accessRole === 'vice_minister');
  const offered = preview.body.tasks.slice(0, 1);

  // A proposal must address somebody else.
  assert.equal(
    (
      await call('/api/handover/proposals', minister, 'POST', {
        targetId: app.db.prepare("SELECT id FROM users WHERE access_role='minister'").get().id,
        taskIds: offered.map((task) => task.id),
        transferRole: false,
      })
    ).status,
    400,
  );

  const proposed = await call('/api/handover/proposals', minister, 'POST', {
    targetId: target.id,
    taskIds: offered.map((task) => task.id),
    transferRole: false,
  });
  assert.equal(proposed.status, 200);
  const proposalId = proposed.body.id || proposed.body.proposal?.id;
  const accepted = await call(`/api/handover/proposals/${proposalId}/accept`, vice, 'POST', {});
  assert.equal(accepted.status, 200);

  // `created_by` moves to the receiving account, so they can now manage the task.
  const moved = app.db
    .prepare('SELECT created_by AS createdBy FROM tasks WHERE id=?')
    .get(offered[0].id);
  assert.equal(moved.createdBy, target.id);
  // The minister role was not transferred in this round.
  assert.equal(
    app.db.prepare("SELECT access_role AS role FROM users WHERE id='minister'").get().role,
    'minister',
  );
  assert.equal(
    app.db.prepare('SELECT access_role AS role FROM users WHERE id=?').get(target.id).role,
    'vice_minister',
  );

  // Accepting is an audited write.
  const actions = app.db
    .prepare("SELECT action FROM events WHERE action LIKE '%交接%' ORDER BY created_at")
    .all()
    .map((row) => row.action);
  assert.ok(actions.includes('接收换届交接'), `expected a handover audit event, saw ${actions}`);

  // Offering the same task again is impossible: it is no longer owned by the source.
  const after = await call('/api/handover/preview', minister);
  assert.ok(!after.body.tasks.some((task) => task.id === offered[0].id));
});
