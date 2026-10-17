import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { openStore, seedDemo } from '../server/store.mjs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { formatPublishedDate, parsePublishedDate } from '../web/actions/showcase-actions.js';

test('发布时间按中文年月日显示并严格校验日期', () => {
  assert.equal(formatPublishedDate('2026-09-27T00:00:00.000Z'), '2026年09月27日');
  assert.equal(parsePublishedDate('2026年9月27日'), '2026-09-27');
  assert.equal(parsePublishedDate('2026/09/27'), '2026-09-27');
  assert.equal(parsePublishedDate(''), null);
  assert.throws(() => parsePublishedDate('2026年2月30日'), /有效日期/);
  assert.throws(() => parsePublishedDate('随便写'), /发布时间请按/);
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-collaboration-'));
  const app = createApp({ demo: true, database: ':memory:', uploadDir: join(dir, 'uploads') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  async function login(account) {
    const response = await request('/api/web/demo', null, 'POST', { account });
    assert.equal(response.status, 200);
    return response.cookie;
  }
  return { app, base, request, login };
}

test('提醒偏好按账号隔离并拒绝无效设置', async (t) => {
  const f = await fixture(t);
  const staff = await f.login('member-b');
  const vice = await f.login('member-a');
  assert.deepEqual((await f.request('/api/notifications/preferences', staff)).data, {
    deadlineMode: 'all',
    dailyDigest: 0,
    quietStart: '',
    quietEnd: '',
  });
  assert.equal(
    (
      await f.request('/api/notifications/preferences', staff, 'PUT', {
        deadlineMode: 'off',
        dailyDigest: true,
      })
    ).status,
    200,
  );
  assert.deepEqual((await f.request('/api/notifications/preferences', staff)).data, {
    deadlineMode: 'off',
    dailyDigest: 1,
    quietStart: '',
    quietEnd: '',
  });
  assert.deepEqual((await f.request('/api/notifications/preferences', vice)).data, {
    deadlineMode: 'all',
    dailyDigest: 0,
    quietStart: '',
    quietEnd: '',
  });
  assert.equal(
    (
      await f.request('/api/notifications/preferences', staff, 'PUT', {
        deadlineMode: 'bad',
        dailyDigest: true,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request('/api/notifications/preferences', staff, 'PUT', {
        deadlineMode: 'day',
        dailyDigest: true,
        quietStart: '22:00',
        quietEnd: '',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request('/api/notifications/preferences', staff, 'PUT', {
        deadlineMode: 'day',
        dailyDigest: true,
        quietStart: '22:00',
        quietEnd: '08:00',
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/notifications/preferences', staff)).data.quietStart, '22:00');
});

test('换届清单由接收人确认后原子转移任务和部长职务', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const preview = await f.request('/api/handover/preview', minister);
  assert.equal(preview.status, 200);
  assert.ok(preview.data.targets.some((item) => item.id === 'member-a'));
  const taskIds = preview.data.tasks.map((task) => task.id);
  assert.equal(
    (
      await f.request('/api/handover/proposals', staff, 'POST', {
        targetId: 'member-a',
        taskIds,
        transferRole: true,
      })
    ).status,
    403,
  );
  const created = await f.request('/api/handover/proposals', minister, 'POST', {
    targetId: 'member-a',
    taskIds,
    transferRole: true,
  });
  assert.equal(created.status, 200);
  const path = `/api/handover/proposals/${created.data.id}/accept`;
  assert.equal((await f.request(path, staff, 'POST', {})).status, 403);
  assert.equal((await f.request('/api/me', minister)).data.accessRole, 'minister');
  assert.equal((await f.request(path, vice, 'POST', {})).status, 200);
  assert.equal((await f.request('/api/me', vice)).data.accessRole, 'minister');
  assert.equal((await f.request('/api/me', minister)).data.accessRole, 'staff');
  for (const taskId of taskIds) {
    const task = f.app.db
      .prepare('SELECT created_by,original_creator_id FROM tasks WHERE id=?')
      .get(taskId);
    assert.equal(task.created_by, 'member-a');
    assert.equal(task.original_creator_id, 'minister');
  }
  assert.equal((await f.request(path, vice, 'POST', {})).status, 409);
});

test('checklist, edit conflicts, private discussion and approved showcase keep their boundaries', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const draft = {
    title: '活动海报',
    description: '交付海报和源文件',
    deadline: new Date(Date.now() + 2 * 86400000).toISOString(),
    slots: [{ name: '设计', capacity: 1, hours: 3 }],
    checklist: ['成品预览图', '可编辑源文件'],
  };
  const created = await f.request('/api/tasks', minister, 'POST', draft);
  assert.equal(created.status, 200);
  const path = '/api/tasks/' + created.data.id;
  const first = (await f.request(path, minister)).data;
  assert.equal(first.revision, 1);
  assert.deepEqual(first.checklist, draft.checklist);
  const update = {
    ...draft,
    title: '正式活动海报',
    slots: first.slots.map(({ id, name, capacity, hours }) => ({ id, name, capacity, hours })),
    revision: first.revision,
  };
  const multipartUpdate = new FormData();
  for (const key of ['title', 'description', 'deadline']) multipartUpdate.set(key, update[key]);
  multipartUpdate.set('slots', JSON.stringify(update.slots));
  multipartUpdate.set('checklist', JSON.stringify(update.checklist));
  multipartUpdate.set('revision', String(update.revision));
  assert.equal(
    (
      await fetch(f.base + path, {
        method: 'PUT',
        headers: { Cookie: minister },
        body: multipartUpdate,
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.request(path, minister, 'PUT', { ...update, title: '过期的修改' })).status,
    409,
  );
  const current = (await f.request(path, minister)).data;
  assert.equal(current.title, '正式活动海报');
  assert.equal(current.revision, 2);
  const claim = await f.request('/api/slots/' + current.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(claim.status, 200);
  const submitPath = '/api/claims/' + claim.data.id + '/submit';
  const work = { note: '已制作', hours: 3 };
  assert.equal((await f.request(submitPath, staff, 'POST', work)).status, 400);
  assert.equal(
    (await f.request(submitPath, staff, 'POST', { ...work, checklistDone: ['成品预览图'] })).status,
    400,
  );
  assert.equal(
    (await f.request(submitPath, staff, 'POST', { ...work, checklistDone: draft.checklist }))
      .status,
    200,
  );
  const submission = (await f.request(path, minister)).data.slots[0].claims[0].submissions[0];
  assert.deepEqual(submission.checklist, draft.checklist);
  const commentPath = path + '/comments';
  assert.equal(
    (
      await f.request(commentPath, vice, 'POST', {
        submissionId: submission.id,
        content: '我能看这版吗？',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request(commentPath, minister, 'POST', {
        submissionId: submission.id,
        content: '请确认海报中的日期',
        recipientId: 'member-a',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request(commentPath, minister, 'POST', {
        submissionId: submission.id,
        content: '请确认海报中的日期',
        recipientId: 'member-b',
      })
    ).status,
    200,
  );
  assert.equal((await f.request(path, staff)).data.comments.length, 1);
  assert.equal((await f.request(path, vice)).data.comments.length, 0);
  assert.equal(
    (await f.request('/api/notifications', staff)).data.items.some(
      (item) => item.type === 'task-comment',
    ),
    true,
  );
  assert.equal(
    (await f.request('/api/showcase', staff)).data.items.some(
      (item) => item.submissionId === submission.id,
    ),
    false,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/review', minister, 'POST', {
        decision: 'approved',
        submissionId: submission.id,
      })
    ).status,
    200,
  );
  assert.equal((await f.request(path, vice)).data.comments.length, 1);
  assert.equal(
    (await f.request('/api/showcase/' + submission.id, staff, 'PUT', { featured: true })).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/showcase/' + submission.id, minister, 'PUT', {
        channel: '学院公众号',
        url: 'https://example.com/poster',
        publishedAt: '2026-09-26',
        note: '源文件已归档',
        featured: true,
        category: '新闻稿',
        activityType: '德',
        tags: ['迎新', '校园'],
        sourceCredit: '陈同学',
        useScope: '部门内部复用',
      })
    ).status,
    200,
  );
  const showcase = await f.request('/api/showcase?q=正式活动&featured=1', staff);
  assert.equal(showcase.status, 200);
  assert.equal(showcase.data.items[0].submissionId, submission.id);
  assert.equal(showcase.data.items[0].publishedUrl, 'https://example.com/poster');
  assert.equal(showcase.data.items[0].canManage, false);
  assert.deepEqual(showcase.data.items[0].tags, ['迎新', '校园']);
  assert.equal(showcase.data.items[0].category, '新闻稿');
  assert.equal(showcase.data.items[0].activityType, '德');
  assert.equal(
    (await f.request('/api/showcase?category=新闻稿&tag=迎新', staff)).data.items.length,
    1,
  );
  assert.equal((await f.request('/api/showcase?category=摄影', staff)).data.items.length, 0);
  assert.equal((await f.request('/api/showcase?activity=德', staff)).data.items.length, 1);
  assert.equal((await f.request('/api/showcase?activity=智', staff)).data.items.length, 0);
  assert.equal(
    (await f.request(`/api/showcase/${submission.id}/favorite`, staff, 'PUT', { favorite: true }))
      .status,
    200,
  );
  assert.equal((await f.request('/api/showcase?favorites=1', staff)).data.items.length, 1);
  assert.equal((await f.request('/api/showcase?favorites=1', vice)).data.items.length, 0);
  assert.equal((await f.request('/api/showcase?semester=invalid', staff)).status, 400);
  f.app.db
    .prepare('UPDATE published_works SET category=?,activity_type=? WHERE submission_id=?')
    .run('视频', '迎新', submission.id);
  assert.equal(
    (await f.request('/api/showcase?category=视频&activity=迎新', staff)).data.items.length,
    1,
  );
  assert.equal(
    (
      await f.request('/api/showcase/' + submission.id, minister, 'PUT', {
        category: '视频',
        activityType: '迎新',
        channel: '学院公众号',
        url: 'https://example.com/poster',
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/showcase', staff)).data.items[0].category, '视频');
  const anchored = await f.request(commentPath, minister, 'POST', {
    submissionId: submission.id,
    anchorType: 'text',
    anchorText: '海报中的日期',
    content: '请核对活动日期',
  });
  assert.equal(anchored.status, 200);
  assert.equal(
    (
      await f.request(commentPath, minister, 'POST', {
        submissionId: submission.id,
        anchorType: 'image',
        anchorAttachmentId: crypto.randomUUID(),
        anchorX: 50,
        anchorY: 50,
        content: '图片位置错误',
      })
    ).status,
    400,
  );
  const statusPath = `/api/task-comments/${anchored.data.id}/status`;
  assert.equal((await f.request(statusPath, vice, 'PUT', { resolved: true })).status, 403);
  assert.equal((await f.request(statusPath, staff, 'PUT', { status: 'revised' })).status, 200);
  const revised = (await f.request(path, staff)).data.comments.find(
    (item) => item.id === anchored.data.id,
  );
  assert.equal(revised.anchorText, '海报中的日期');
  assert.equal(revised.resolutionStatus, 'revised');
  assert.equal((await f.request(statusPath, vice, 'PUT', { status: 'confirmed' })).status, 403);
  assert.equal((await f.request(statusPath, minister, 'PUT', { status: 'confirmed' })).status, 200);
  const confirmed = (await f.request(path, staff)).data.comments.find(
    (item) => item.id === anchored.data.id,
  );
  assert.equal(confirmed.resolutionStatus, 'confirmed');
  assert.ok(confirmed.resolvedAt);
});

test('task creation and submission retries return the original result', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  async function send(path, cookie, data, key) {
    const response = await fetch(f.base + path, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(data),
    });
    return { status: response.status, data: await response.json() };
  }
  const createKey = crypto.randomUUID();
  const draft = {
    title: '重试确认',
    description: '测试网络重试',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
  };
  const first = await send('/api/tasks', minister, draft, createKey);
  assert.equal(first.status, 200);
  assert.deepEqual(await send('/api/tasks', minister, draft, createKey), first);
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title=?').get(draft.title).n,
    1,
  );
  const parallelDraft = { ...draft, title: '并发重试确认' };
  const parallelKey = crypto.randomUUID();
  const parallel = await Promise.all([
    send('/api/tasks', minister, parallelDraft, parallelKey),
    send('/api/tasks', minister, parallelDraft, parallelKey),
  ]);
  assert.deepEqual(parallel[0], parallel[1]);
  assert.equal(parallel[0].status, 200);
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title=?').get(parallelDraft.title).n,
    1,
  );
  const detail = (await f.request('/api/tasks/' + first.data.id, minister)).data;
  const claim = await f.request('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {});
  const path = '/api/claims/' + claim.data.id + '/submit';
  const submitKey = crypto.randomUUID();
  const submission = await send(path, staff, { note: '完成初稿', hours: 2 }, submitKey);
  assert.equal(submission.status, 200);
  assert.deepEqual(await send(path, staff, { note: '完成初稿', hours: 2 }, submitKey), submission);
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE claim_id=?').get(claim.data.id).n,
    1,
  );
  assert.equal((await send(path, minister, { note: '完成初稿', hours: 2 }, submitKey)).status, 403);
});

test('岗位交接、阻塞可见性与验收提醒', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const writer = await f.login('member-a');
  const editor = await f.login('member-b');
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '交接测试',
    description: '撰稿后排版',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [
      { name: '撰稿', capacity: 1, hours: 2 },
      { name: '排版', capacity: 1, hours: 2 },
    ],
  });
  const taskPath = '/api/tasks/' + created.data.id;
  const [source, target] = (await f.request(taskPath, minister)).data.slots;
  const depPath = `/api/slots/${target.id}/dependency`;
  assert.equal(
    (await f.request(depPath, editor, 'PUT', { dependsOnSlotId: source.id })).status,
    403,
  );
  assert.equal(
    (await f.request(depPath, minister, 'PUT', { dependsOnSlotId: source.id })).status,
    200,
  );
  assert.equal(
    (
      await f.request(`/api/slots/${source.id}/dependency`, minister, 'PUT', {
        dependsOnSlotId: target.id,
      })
    ).status,
    400,
  );
  const writerClaim = await f.request(`/api/slots/${source.id}/claim`, writer, 'POST', {});
  const editorClaim = await f.request(`/api/slots/${target.id}/claim`, editor, 'POST', {});
  const blockerPath = `/api/claims/${editorClaim.data.id}/blocker`;
  assert.equal((await f.request(blockerPath, editor, 'PUT', { reason: '等初稿' })).status, 200);
  assert.equal((await f.request(taskPath, writer)).data.slots[1].claims[0].blocker_reason, '');
  assert.equal(
    (await f.request(taskPath, minister)).data.slots[1].claims[0].blocker_reason,
    '等初稿',
  );
  const submission = await f.request(`/api/claims/${writerClaim.data.id}/submit`, writer, 'POST', {
    note: '初稿',
    hours: 2,
  });
  assert.equal(submission.status, 200);
  const submitted = (await f.request(taskPath, minister)).data.slots[0].claims[0].submissions[0];
  assert.equal(
    (
      await f.request(`/api/claims/${writerClaim.data.id}/review`, minister, 'POST', {
        submissionId: submitted.id,
        decision: 'approved',
        note: '',
      })
    ).status,
    200,
  );
  const detail = (await f.request(taskPath, editor)).data;
  assert.equal(detail.slots[1].handoffReady, true);
  assert.equal(detail.slots[1].handoffSubmissionId, submitted.id);
  assert.equal(
    (await f.request('/api/notifications', editor)).data.items.some(
      (item) => item.type === 'handoff-ready',
    ),
    true,
  );
  assert.equal((await f.request(blockerPath, editor, 'PUT', { reason: '' })).status, 200);
});

test('优秀成果转工作资料时复用附件且删除资料不损坏原成果', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const task = await f.request('/api/tasks', minister, 'POST', {
    title: '海报示例',
    description: '提交成品',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '设计', capacity: 1, hours: 2 }],
  });
  const taskPath = '/api/tasks/' + task.data.id;
  const slot = (await f.request(taskPath, minister)).data.slots[0];
  const claim = await f.request(`/api/slots/${slot.id}/claim`, staff, 'POST', {});
  const canvas = createCanvas(800, 400);
  canvas.getContext('2d').fillRect(0, 0, 800, 400);
  const png = 'data:image/png;base64,' + canvas.toBuffer('image/png').toString('base64');
  const submitted = await f.request(`/api/claims/${claim.data.id}/submit`, staff, 'POST', {
    note: '成品图',
    hours: 2,
    attachments: [{ name: 'poster.png', type: 'image/png', data: png }],
  });
  assert.equal(submitted.status, 200);
  const version = (await f.request(taskPath, minister)).data.slots[0].claims[0].submissions[0];
  const attachmentId = version.attachments[0].id;
  const otherMember = await f.login('member-a');
  assert.equal(
    (
      await fetch(f.base + `/api/attachments/${attachmentId}?thumbnail=1`, {
        headers: { Cookie: otherMember },
      })
    ).status,
    403,
  );
  const positioned = await f.request(taskPath + '/comments', minister, 'POST', {
    submissionId: version.id,
    anchorType: 'image',
    anchorAttachmentId: attachmentId,
    anchorX: 73.4,
    anchorY: 51.2,
    content: '右下角日期请检查',
  });
  assert.equal(positioned.status, 200);
  assert.equal(
    (await f.request(taskPath, staff)).data.comments.find((item) => item.id === positioned.data.id)
      .anchorX,
    73.4,
  );
  assert.equal(
    (
      await f.request(taskPath + '/comments', minister, 'POST', {
        submissionId: version.id,
        anchorType: 'image',
        anchorAttachmentId: attachmentId,
        anchorX: 101,
        anchorY: 50,
        content: '无效位置',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request(`/api/claims/${claim.data.id}/review`, minister, 'POST', {
        submissionId: version.id,
        decision: 'approved',
        note: '',
      })
    ).status,
    200,
  );
  const thumbnail = await fetch(f.base + `/api/attachments/${attachmentId}?thumbnail=1`, {
    headers: { Cookie: otherMember },
  });
  assert.equal(thumbnail.status, 200);
  assert.match(thumbnail.headers.get('content-type'), /image\/jpeg/);
  const thumbImage = await loadImage(Buffer.from(await thumbnail.arrayBuffer()));
  assert.equal(thumbImage.width, 480);
  assert.equal(thumbImage.height, 240);
  assert.equal(
    (
      await f.request(`/api/showcase/${version.id}`, minister, 'PUT', {
        channel: '',
        url: '',
        note: '',
        featured: true,
      })
    ).status,
    200,
  );
  const promotePath = `/api/showcase/${version.id}/promote`;
  const content = {
    title: '优秀海报',
    description: '图文层级清晰，适合作为新成员参考',
    audience: '设计',
  };
  assert.equal((await f.request(promotePath, staff, 'POST', content)).status, 403);
  const promoted = await f.request(promotePath, minister, 'POST', content);
  assert.equal(promoted.status, 200);
  assert.equal((await f.request(promotePath, minister, 'POST', content)).data.id, promoted.data.id);
  const material = (await f.request('/api/materials', staff)).data.find(
    (item) => item.id === promoted.data.id,
  );
  assert.equal(material.source_submission_id, version.id);
  assert.equal(material.attachments[0].id, attachmentId);
  assert.equal(
    (await f.request(`/api/materials/${promoted.data.id}`, minister, 'DELETE')).status,
    200,
  );
  assert.equal(
    (await f.request(taskPath, staff)).data.slots[0].claims[0].submissions[0].attachments[0].id,
    attachmentId,
  );
  assert.equal(
    (await fetch(f.base + `/api/attachments/${attachmentId}`, { headers: { Cookie: staff } }))
      .status,
    200,
  );
});

test('部长可从现有任务保存、覆盖和删除部门模板', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const deadline = new Date(Date.now() + 4 * 86400000).toISOString();
  const stageDeadline = new Date(Date.parse(deadline) - 24 * 3600000).toISOString();
  const task = await f.request('/api/tasks', minister, 'POST', {
    title: '迎新宣传',
    description: '核对迎新信息',
    deadline,
    slots: [{ name: '撰稿', capacity: 1, hours: 3, stageDeadline }],
    checklist: ['文案', '来源'],
  });
  const payload = { title: '迎新模板', sourceTaskId: task.data.id };
  assert.equal((await f.request('/api/task-templates', staff, 'POST', payload)).status, 403);
  const created = await f.request('/api/task-templates', minister, 'POST', payload);
  assert.equal(created.status, 200);
  const template = (await f.request('/api/task-templates', minister)).data[0];
  assert.equal(template.slots[0].stageOffsetMinutes, 1440);
  assert.deepEqual(template.checklist, ['文案', '来源']);
  assert.equal(
    (
      await f.request(`/api/task-templates/${created.data.id}`, minister, 'PUT', {
        ...payload,
        title: '正式迎新模板',
      })
    ).status,
    200,
  );
  assert.equal((await f.request('/api/task-templates', minister)).data[0].title, '正式迎新模板');
  assert.equal(
    (await f.request(`/api/task-templates/${created.data.id}`, minister, 'DELETE')).status,
    200,
  );
  assert.deepEqual((await f.request('/api/task-templates', minister)).data, []);
});

test('交接负责人保留原发布者并转移后续任务权限', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '换届交接任务',
    description: '交接未完成事项',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 2 }],
  });
  const path = `/api/tasks/${created.data.id}`;
  const owner = (await f.request('/api/task-managers', minister)).data.find(
    (item) => item.id === 'member-a',
  );
  assert.ok(owner);
  assert.equal(
    (await f.request(path + '/handover', staff, 'POST', { userId: owner.id })).status,
    403,
  );
  assert.equal(
    (await f.request(path + '/handover', minister, 'POST', { userId: owner.id })).status,
    200,
  );
  const detail = (await f.request(path, vice)).data;
  assert.equal(detail.created_by, owner.id);
  assert.equal(detail.original_creator_id, 'minister');
  assert.equal(detail.original_creator_name.length > 0, true);
  assert.equal(
    (await f.request('/api/notifications', vice)).data.items.some(
      (item) => item.type === 'task-handover',
    ),
    true,
  );
  assert.equal(
    (
      await f.request(path, vice, 'PUT', {
        title: '接手后的任务',
        description: detail.description,
        deadline: detail.deadline,
        slots: detail.slots.map((slot) => ({
          id: slot.id,
          name: slot.name,
          capacity: slot.capacity,
          hours: slot.hours,
        })),
        revision: detail.revision,
      })
    ).status,
    200,
  );
});

test('学期报告按北京时间截止日期统计并保留任务明细', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const deadline = new Date(Date.now() + 86400000).toISOString();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: 'numeric',
    })
      .formatToParts(new Date(deadline))
      .filter((part) => ['year', 'month'].includes(part.type))
      .map((part) => [part.type, Number(part.value)]),
  );
  const semester = `${parts.month === 1 ? parts.year - 1 : parts.year}-${parts.month >= 2 && parts.month <= 7 ? 'spring' : 'autumn'}`;
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '学期报告测试',
    description: '报告明细',
    deadline,
    slots: [{ name: '文案', capacity: 1, hours: 2 }],
  });
  const path = `/api/reports/semester?semester=${semester}`;
  assert.equal((await f.request(path, staff)).status, 403);
  assert.equal((await f.request('/api/reports/semester?semester=bad', minister)).status, 400);
  const report = await f.request(path, minister);
  assert.equal(report.status, 200);
  const task = report.data.tasks.find((item) => item.id === created.data.id);
  assert.ok(task);
  assert.equal(task.complete, false);
  assert.equal(task.ownerName.length > 0, true);
  assert.equal(report.data.metrics.open >= 1, true);
});

test('version 12 workspaces gain collaboration tables without changing existing task records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-collaboration-migration-'));
  const path = join(dir, 'workspace.sqlite');
  const old = openStore(path);
  seedDemo(old);
  const before = old.prepare('SELECT id,title FROM tasks ORDER BY id').all();
  old.exec(`DROP TABLE task_comments;
    DROP TABLE published_works;
    ALTER TABLE tasks DROP COLUMN revision;
    ALTER TABLE tasks DROP COLUMN checklist_json;
    ALTER TABLE submissions DROP COLUMN checklist_json;
    ALTER TABLE submissions DROP COLUMN change_summary;
    PRAGMA user_version=12;`);
  old.close();
  const upgraded = openStore(path);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 29);
    assert.deepEqual(upgraded.prepare('SELECT id,title FROM tasks ORDER BY id').all(), before);
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n, 0);
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM published_works').get().n, 0);
    assert.equal(
      upgraded.prepare('SELECT checklist_json FROM tasks LIMIT 1').get().checklist_json,
      '[]',
    );
  } finally {
    upgraded.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 26 workspace missing change_summary regains the review queue without losing submissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-review-migration-'));
  const path = join(dir, 'workspace.sqlite');
  const old = openStore(path);
  seedDemo(old);
  const slot = old.prepare('SELECT id FROM slots LIMIT 1').get().id;
  const stamp = new Date().toISOString();
  old
    .prepare(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    )
    .run('legacy-review-claim', slot, 'member-b', 'submitted', stamp, stamp);
  old
    .prepare(
      'INSERT INTO submissions (id,claim_id,version,note,link,hours,created_at) VALUES (?,?,?,?,?,?,?)',
    )
    .run('legacy-review-submission', 'legacy-review-claim', 1, '原有成果说明', '', 2, stamp);
  old.exec('ALTER TABLE submissions DROP COLUMN change_summary; PRAGMA user_version=26');
  old.close();

  const app = createApp({ demo: true, database: path, uploadDir: join(dir, 'uploads') });
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const login = await fetch(base + '/api/web/demo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'minister' }),
    });
    assert.equal(login.status, 200);
    const response = await fetch(base + '/api/reviews', {
      headers: { Cookie: login.headers.get('set-cookie').split(';')[0] },
    });
    assert.equal(response.status, 200);
    const queue = await response.json();
    assert.equal(queue.length, 1);
    assert.equal(queue[0].note, '原有成果说明');
    assert.equal(queue[0].changeSummary, '');
    assert.equal(app.db.prepare('PRAGMA user_version').get().user_version, 29);
  } finally {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('revisions retain a separate change summary beside the previous review request', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '科普稿',
    description: '核对事实来源',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
  });
  const detail = (await f.request('/api/tasks/' + created.data.id, staff)).data;
  const claim = await f.request('/api/slots/' + detail.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/submit', staff, 'POST', {
        note: '初稿',
        hours: 2,
      })
    ).status,
    200,
  );
  let latest = (await f.request('/api/tasks/' + created.data.id, minister)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/review', minister, 'POST', {
        submissionId: latest.id,
        decision: 'revision',
        note: '补充事实出处',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request('/api/claims/' + claim.data.id + '/submit', staff, 'POST', {
        note: '修订稿',
        changeSummary: '已为两处数据补充出处',
        hours: 3,
      })
    ).status,
    200,
  );
  const queue = (await f.request('/api/reviews', minister)).data;
  assert.equal(queue[0].previousNote, '补充事实出处');
  assert.equal(queue[0].previousText, '初稿');
  assert.equal(queue[0].note, '修订稿');
  assert.deepEqual(queue[0].previousAttachments, []);
  assert.equal(queue[0].changeSummary, '已为两处数据补充出处');
  latest = (await f.request('/api/tasks/' + created.data.id, minister)).data.slots[0].claims[0]
    .submissions[0];
  assert.equal(latest.change_summary, '已为两处数据补充出处');
});
