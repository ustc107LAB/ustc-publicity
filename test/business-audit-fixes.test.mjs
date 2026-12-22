import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { parseOffice } from 'officeparser';
import { createApp } from '../server/app.mjs';
import {
  ensureMaterialIndexes,
  materialIndexStatus,
  retrieveIndexedMaterials,
} from '../server/assistant-material-index.mjs';
import { assertPublicProvider, providerEndpoint } from '../server/assistant-provider.mjs';
import { createDeadlineReminderService } from '../server/deadline-reminders.mjs';
import { createStatements, id, now, openStore, seedDemo } from '../server/store.mjs';
import { xlsxWorkbook } from '../server/xlsx.mjs';

async function docxBytes(markdown) {
  const source = await parseOffice(Buffer.from(markdown), { fileType: 'md' });
  const document = await source.to('docx');
  return document.value;
}

function parseJsonOrText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function httpFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'publicity-business-audit-'));
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir: join(root, 'uploads'),
    startupReminderScan: false,
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function raw(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        Origin: base,
        ...(!['GET', 'HEAD'].includes(method) ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: parseJsonOrText(text),
      text,
      headers: response.headers,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  async function login(account) {
    const response = await raw('/api/web/demo', null, 'POST', { account });
    assert.equal(response.status, 200);
    return response.cookie;
  }
  function slow(path, cookie, method, data) {
    const payload = JSON.stringify(data),
      started = Promise.withResolvers();
    const listener = (req) => {
      if (req.url === path && req.method === method) {
        app.server.off('request', listener);
        started.resolve();
      }
    };
    app.server.on('request', listener);
    let req;
    const result = new Promise((resolve, reject) => {
      req = httpRequest(
        base + path,
        {
          method,
          headers: {
            Cookie: cookie,
            Origin: base,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body: parseJsonOrText(Buffer.concat(chunks).toString()),
            }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.write(payload.slice(0, 1));
    });
    return {
      ready: started.promise,
      finish: () => {
        req.end(payload.slice(1));
        return result;
      },
    };
  }
  return { app, base, root, raw, login, slow };
}

const futureDeadline = () => new Date(Date.now() + 86400000).toISOString();

async function createTask(
  f,
  cookie,
  title,
  slots = [
    { name: '撰稿', capacity: 1, hours: 1 },
    { name: '排版', capacity: 1, hours: 1 },
  ],
) {
  const created = await f.raw('/api/tasks', cookie, 'POST', {
    title,
    description: '审计回归测试任务',
    deadline: futureDeadline(),
    slots,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.id;
}

async function claimAndSubmit(f, taskId, staffCookie, slotIndex = 0) {
  const detail = await f.raw('/api/tasks/' + taskId, staffCookie);
  assert.equal(detail.status, 200);
  const slot = detail.body.slots[slotIndex];
  const claim = await f.raw('/api/slots/' + slot.id + '/claim', staffCookie, 'POST', {});
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const submitted = await f.raw('/api/claims/' + claim.body.id + '/submit', staffCookie, 'POST', {
    note: '成果说明',
    hours: 1,
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  return { slotId: slot.id, claimId: claim.body.id, submissionId: submitted.body.submissionId };
}

async function createAnchoredComment(f, taskId, cookie, submissionId, content = '请核对内容') {
  const created = await f.raw('/api/tasks/' + taskId + '/comments', cookie, 'POST', {
    submissionId,
    anchorType: 'text',
    anchorText: '原文',
    content,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.id;
}

// ---------------------------------------------------------------------------
// 1) Removed shared attachment must not remain indexed or be retrievable.
// ---------------------------------------------------------------------------

test('资料移除仍被任务引用的附件后，索引清理且不再检索或列出', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const document = await docxBytes(
    '# 旧版排版规范\nREMOVEDSHAREDSENTINEL 旧附件正文包含废弃口令与旧版字号要求。',
  );
  const created = await f.raw('/api/materials', minister, 'POST', {
    category: 'requirement',
    title: '共享附件资料',
    description: '用于验证移除共享附件后的索引清理',
    link: '',
    attachments: [
      {
        name: '旧版规范.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: Buffer.from(document).toString('base64'),
      },
    ],
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const materialId = created.body.id;
  const attachment = f.app.db
    .prepare(
      'SELECT a.id FROM attachments a JOIN work_material_attachments wma ON wma.attachment_id=a.id WHERE wma.work_material_id=?',
    )
    .get(materialId);
  assert.ok(attachment);
  // The attachment is shared through a task attachment, so removing it from the
  // material keeps the attachments row (unreferenced() is false).
  const seedTask = f.app.db.prepare('SELECT id FROM tasks ORDER BY rowid LIMIT 1').get();
  f.app.db.prepare('INSERT INTO task_attachments VALUES (?,?,0)').run(seedTask.id, attachment.id);
  const statements = createStatements(f.app.db);
  const before = retrieveIndexedMaterials(statements, 'REMOVEDSHAREDSENTINEL');
  assert.equal(before[0]?.id, materialId);
  assert.match(before[0].excerpts.map((item) => item.content).join('\n'), /废弃口令/);

  const updated = await f.raw('/api/materials/' + materialId, minister, 'PUT', {
    category: 'requirement',
    title: '共享附件资料',
    description: '已移除旧附件',
    link: 'https://example.com/keep',
    attachments: [],
    removeAttachments: [attachment.id],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE id=?').get(attachment.id).n,
    1,
    'shared attachment row stays because the task still references it',
  );
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM assistant_material_chunks WHERE attachment_id=?')
      .get(attachment.id).n,
    0,
  );
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM assistant_material_files WHERE attachment_id=?')
      .get(attachment.id).n,
    0,
  );
  const after = retrieveIndexedMaterials(statements, 'REMOVEDSHAREDSENTINEL');
  assert.equal(
    after.some((item) => item.excerpts.some((excerpt) => excerpt.attachmentId === attachment.id)),
    false,
  );
  assert.equal(
    after.some((item) => item.id === materialId),
    false,
  );
  assert.equal(
    materialIndexStatus({ all: statements.all }).some((row) => row.attachmentId === attachment.id),
    false,
  );
});

test('删除仍被任务引用的资料时索引行随资料级联清理', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const document = await docxBytes('# 删除资料\nDELETESHAREDSENTINEL 删除资料后不应残留索引。');
  const created = await f.raw('/api/materials', minister, 'POST', {
    category: 'requirement',
    title: '待删除资料',
    description: '删除时索引应级联清理',
    link: '',
    attachments: [
      {
        name: '待删除规范.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: Buffer.from(document).toString('base64'),
      },
    ],
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const materialId = created.body.id;
  const attachment = f.app.db
    .prepare(
      'SELECT a.id FROM attachments a JOIN work_material_attachments wma ON wma.attachment_id=a.id WHERE wma.work_material_id=?',
    )
    .get(materialId);
  const seedTask = f.app.db.prepare('SELECT id FROM tasks ORDER BY rowid LIMIT 1').get();
  f.app.db.prepare('INSERT INTO task_attachments VALUES (?,?,0)').run(seedTask.id, attachment.id);
  assert.ok(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM assistant_material_files WHERE attachment_id=?')
      .get(attachment.id).n,
  );
  assert.equal((await f.raw('/api/materials/' + materialId, minister, 'DELETE')).status, 200);
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE id=?').get(attachment.id).n,
    1,
  );
  assert.equal(
    f.app.db
      .prepare(
        'SELECT COUNT(*) AS n FROM assistant_material_chunks WHERE material_id=? OR attachment_id=?',
      )
      .get(materialId, attachment.id).n,
    0,
  );
  assert.equal(
    f.app.db
      .prepare(
        'SELECT COUNT(*) AS n FROM assistant_material_files WHERE material_id=? OR attachment_id=?',
      )
      .get(materialId, attachment.id).n,
    0,
  );
  assert.equal(
    materialIndexStatus({ all: createStatements(f.app.db).all }).some(
      (row) => row.attachmentId === attachment.id || row.materialId === materialId,
    ),
    false,
  );
});

test('残留索引记录不能绕过当前资料附件关联被检索、列出或保留', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'publicity-stale-index-'));
  const uploadDir = join(root, 'uploads');
  mkdirSync(uploadDir);
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const timestamp = new Date().toISOString();
  const document = await docxBytes('# 定向清理\nDIRECTCLEANSENTINEL 应被删除的旧索引正文。');
  const materialId = randomUUID();
  const attachmentId = randomUUID();
  const storedName = attachmentId + '.docx';
  writeFileSync(join(uploadDir, storedName), document);
  statements.run(
    'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    materialId,
    'requirement',
    '定向清理资料',
    '验证定向清理',
    '',
    'minister',
    timestamp,
    timestamp,
  );
  statements.run(
    'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
    attachmentId,
    storedName,
    '定向清理.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    document.length,
    'a'.repeat(64),
    timestamp,
    'minister',
  );
  statements.run('INSERT INTO work_material_attachments VALUES (?,?,0)', materialId, attachmentId);
  const seededTask = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1');
  statements.run('INSERT INTO task_attachments VALUES (?,?,0)', seededTask.id, attachmentId);

  const status = await ensureMaterialIndexes({ db, ...statements }, uploadDir, materialId);
  assert.deepEqual(status, [{ attachmentId, status: 'ready' }]);
  assert.equal(retrieveIndexedMaterials(statements, 'DIRECTCLEANSENTINEL')[0]?.id, materialId);
  statements.run(
    'DELETE FROM work_material_attachments WHERE work_material_id=? AND attachment_id=?',
    materialId,
    attachmentId,
  );
  assert.deepEqual(await ensureMaterialIndexes({ db, ...statements }, uploadDir, materialId), []);
  assert.equal(
    statements.get(
      'SELECT COUNT(*) AS n FROM assistant_material_chunks WHERE attachment_id=?',
      attachmentId,
    ).n,
    0,
  );
  assert.equal(
    statements.get(
      'SELECT COUNT(*) AS n FROM assistant_material_files WHERE attachment_id=?',
      attachmentId,
    ).n,
    0,
  );
  assert.deepEqual(retrieveIndexedMaterials(statements, 'DIRECTCLEANSENTINEL'), []);

  // Manually planted stale rows whose material and attachment both still exist,
  // but with no work_material_attachments link, must be invisible to retrieval
  // and status, then removed by the next index pass.
  const otherMaterial = randomUUID();
  const linkedAttachment = randomUUID();
  const staleAttachment = randomUUID();
  statements.run(
    'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    otherMaterial,
    'requirement',
    'x',
    '',
    '',
    'minister',
    timestamp,
    timestamp,
  );
  for (const [idValue, name, mime] of [
    [linkedAttachment, '占位图.png', 'image/png'],
    [
      staleAttachment,
      '残留旧规范.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
  ])
    statements.run(
      'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
      idValue,
      idValue + (mime === 'image/png' ? '.png' : '.docx'),
      name,
      mime,
      1,
      'b'.repeat(64),
      timestamp,
      'minister',
    );
  statements.run(
    'INSERT INTO work_material_attachments VALUES (?,?,0)',
    otherMaterial,
    linkedAttachment,
  );
  statements.run(
    'INSERT INTO assistant_material_chunks (id,material_id,attachment_id,source_name,location,content,created_at) VALUES (?,?,?,?,?,?,?)',
    randomUUID(),
    otherMaterial,
    staleAttachment,
    '残留旧规范.docx',
    '正文',
    'STALEDOCSENTINEL 残留附件正文不应被检索。',
    timestamp,
  );
  statements.run(
    `INSERT INTO assistant_material_files (attachment_id,material_id,sha256,status,error,indexed_at)
     VALUES (?,?,?,?,?,?)`,
    staleAttachment,
    otherMaterial,
    'c'.repeat(64),
    'ready',
    '',
    timestamp,
  );
  assert.equal(
    retrieveIndexedMaterials(statements, 'STALEDOCSENTINEL').some((item) =>
      item.excerpts.some((excerpt) => excerpt.attachmentId === staleAttachment),
    ),
    false,
  );
  assert.deepEqual(retrieveIndexedMaterials(statements, 'STALEDOCSENTINEL'), []);
  assert.equal(
    materialIndexStatus({ all: statements.all }).some(
      (row) => row.attachmentId === staleAttachment,
    ),
    false,
  );
  const cleanup = await ensureMaterialIndexes({ db, ...statements }, uploadDir, otherMaterial);
  assert.deepEqual(cleanup, [{ attachmentId: linkedAttachment, status: 'unsupported' }]);
  assert.equal(
    statements.get(
      'SELECT COUNT(*) AS n FROM assistant_material_chunks WHERE attachment_id=?',
      staleAttachment,
    ).n,
    0,
  );
  assert.equal(
    statements.get(
      'SELECT COUNT(*) AS n FROM assistant_material_files WHERE attachment_id=?',
      staleAttachment,
    ).n,
    0,
  );
  assert.deepEqual(
    materialIndexStatus({ all: statements.all }).map((row) => row.attachmentId),
    [linkedAttachment],
  );
});

// ---------------------------------------------------------------------------
// 2) Task handover permission TOCTOU.
// ---------------------------------------------------------------------------

test('交接后原负责人在途处理定位意见状态被拒绝且不写入', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, vice, '交接意见状态');
  const { submissionId } = await claimAndSubmit(f, taskId, staff);
  const commentId = await createAnchoredComment(f, taskId, minister, submissionId);
  const pending = f.slow(`/api/task-comments/${commentId}/status`, vice, 'PUT', {
    status: 'confirmed',
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'minister',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 403, JSON.stringify(finished.body));
  assert.equal(
    f.app.db
      .prepare('SELECT resolution_status AS status FROM task_comments WHERE id=?')
      .get(commentId).status,
    'pending',
  );
});

test('交接后原负责人在途留言被拒绝且不写入', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, vice, '交接留言');
  const { submissionId } = await claimAndSubmit(f, taskId, staff);
  const pending = f.slow(`/api/tasks/${taskId}/comments`, vice, 'POST', {
    content: '旧负责人在途留言',
    submissionId,
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'minister',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 403, JSON.stringify(finished.body));
  assert.equal(
    f.app.db
      .prepare("SELECT COUNT(*) AS n FROM task_comments WHERE content='旧负责人在途留言'")
      .get().n,
    0,
  );
});

test('交接前发起的在途定位意见处理在交接后由新负责人完成', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, minister, '新负责人意见状态');
  const { submissionId } = await claimAndSubmit(f, taskId, staff);
  const commentId = await createAnchoredComment(f, taskId, minister, submissionId);
  const pending = f.slow(`/api/task-comments/${commentId}/status`, vice, 'PUT', {
    status: 'confirmed',
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'member-a',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(
    f.app.db
      .prepare('SELECT resolution_status AS status FROM task_comments WHERE id=?')
      .get(commentId).status,
    'confirmed',
  );
});

test('交接后原负责人在途更新成果发布记录被拒绝且不写入', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, vice, '交接成果发布');
  const { claimId, submissionId } = await claimAndSubmit(f, taskId, staff);
  const reviewed = await f.raw(`/api/claims/${claimId}/review`, vice, 'POST', {
    decision: 'approved',
    submissionId,
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const pending = f.slow(`/api/showcase/${submissionId}`, vice, 'PUT', {
    channel: '公众号',
    url: 'https://example.com/old',
    featured: true,
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'minister',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 403, JSON.stringify(finished.body));
  assert.equal(
    f.app.db
      .prepare('SELECT COUNT(*) AS n FROM published_works WHERE submission_id=?')
      .get(submissionId).n,
    0,
  );
});

test('交接前发起的在途成果发布记录更新在交接后由新负责人完成', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, minister, '新负责人成果发布');
  const { claimId, submissionId } = await claimAndSubmit(f, taskId, staff);
  const reviewed = await f.raw(`/api/claims/${claimId}/review`, minister, 'POST', {
    decision: 'approved',
    submissionId,
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const pending = f.slow(`/api/showcase/${submissionId}`, vice, 'PUT', {
    channel: '公众号',
    url: 'https://example.com/new',
    featured: true,
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'member-a',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const row = f.app.db
    .prepare('SELECT url FROM published_works WHERE submission_id=?')
    .get(submissionId);
  assert.equal(row?.url, 'https://example.com/new');
});

test('岗位受阻提醒发给交接后的新负责人', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, vice, '交接受阻提醒');
  const detail = await f.raw('/api/tasks/' + taskId, vice);
  const claim = await f.raw('/api/slots/' + detail.body.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const claimId = claim.body.id;
  const pending = f.slow(`/api/claims/${claimId}/blocker`, staff, 'PUT', { reason: '等待素材' });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'minister',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const recipients = f.app.db
    .prepare("SELECT user_id FROM notifications WHERE type='task-blocked' AND claim_id=?")
    .all(claimId)
    .map((row) => row.user_id);
  assert.deepEqual(recipients, ['minister']);
});

test('交接前发起的新负责人在途受阻更新在交接后成功', async (t) => {
  const f = await httpFixture(t);
  const minister = await f.login('minister');
  const vice = await f.login('member-a');
  const staff = await f.login('member-b');
  const taskId = await createTask(f, minister, '新负责人受阻');
  const detail = await f.raw('/api/tasks/' + taskId, minister);
  const claim = await f.raw('/api/slots/' + detail.body.slots[0].id + '/claim', staff, 'POST', {});
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const claimId = claim.body.id;
  const pending = f.slow(`/api/claims/${claimId}/blocker`, vice, 'PUT', {
    reason: '新负责人处理',
  });
  await pending.ready;
  const handed = await f.raw(`/api/tasks/${taskId}/handover`, minister, 'POST', {
    userId: 'member-a',
  });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const finished = await pending.finish();
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(
    f.app.db.prepare('SELECT blocker_reason FROM claims WHERE id=?').get(claimId).blocker_reason,
    '新负责人处理',
  );
});

// ---------------------------------------------------------------------------
// 3) Deadlines passing during quiet hours must be reminded after quiet ends.
// ---------------------------------------------------------------------------

function beijingClock(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(11, 16);
}

function reminderFixture(t) {
  const db = openStore(':memory:');
  seedDemo(db);
  t.after(() => db.close());
  const statements = createStatements(db);
  const task = statements.get('SELECT id,title FROM tasks ORDER BY rowid LIMIT 1');
  const slot = statements.get(
    'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
    task.id,
  );
  return { db, statements, task, slot };
}

test('免打扰期间到期的任务在免打扰结束后补发且不重复，过旧逾期不提醒', (t) => {
  const { db, statements, task, slot } = reminderFixture(t);
  const nowMs = Date.now();
  statements.run(
    'UPDATE tasks SET deadline=? WHERE id=?',
    new Date(nowMs - 3 * 3600000).toISOString(),
    task.id,
  );
  statements.run(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    id(),
    slot.id,
    'member-b',
    'active',
    now(),
    now(),
  );
  statements.run(
    'INSERT INTO notification_preferences (user_id,deadline_mode,daily_digest,quiet_start,quiet_end,updated_at) VALUES (?,?,?,?,?,?)',
    'member-b',
    'all',
    0,
    beijingClock(nowMs - 5 * 3600000),
    beijingClock(nowMs - 2 * 3600000),
    now(),
  );
  const reminders = createDeadlineReminderService({
    db,
    ...statements,
    startupScan: false,
    intervalMs: 60000,
  });
  try {
    assert.equal(reminders.enqueue('member-b'), 1);
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='deadline' AND task_id=?",
        task.id,
      ).n,
      1,
    );
    assert.equal(reminders.enqueue('member-b'), 0);
    const second = statements.get('SELECT id FROM tasks ORDER BY rowid LIMIT 1 OFFSET 1');
    const secondSlot = statements.get(
      'SELECT id FROM slots WHERE task_id=? ORDER BY rowid LIMIT 1',
      second.id,
    );
    statements.run(
      'UPDATE tasks SET deadline=? WHERE id=?',
      new Date(nowMs - 30 * 3600000).toISOString(),
      second.id,
    );
    statements.run(
      'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      id(),
      secondSlot.id,
      'member-b',
      'active',
      now(),
      now(),
    );
    assert.equal(reminders.enqueue('member-b'), 0);
  } finally {
    reminders.close();
  }
});

test('免打扰时段内不生成也不标记截止提醒，结束后任务和阶段提醒各补发一次', (t) => {
  const { db, statements, task, slot } = reminderFixture(t);
  const nowMs = Date.now();
  const due = new Date(nowMs - 30 * 60000).toISOString();
  statements.run('UPDATE tasks SET deadline=? WHERE id=?', due, task.id);
  statements.run('UPDATE slots SET stage_deadline=? WHERE id=?', due, slot.id);
  statements.run(
    'INSERT INTO claims (id,slot_id,user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    id(),
    slot.id,
    'member-b',
    'active',
    now(),
    now(),
  );
  statements.run(
    'INSERT INTO notification_preferences (user_id,deadline_mode,daily_digest,quiet_start,quiet_end,updated_at) VALUES (?,?,?,?,?,?)',
    'member-b',
    'all',
    0,
    beijingClock(nowMs - 2 * 3600000),
    beijingClock(nowMs + 2 * 3600000),
    now(),
  );
  const reminders = createDeadlineReminderService({
    db,
    ...statements,
    startupScan: false,
    intervalMs: 60000,
  });
  try {
    assert.equal(reminders.enqueue('member-b'), 0);
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='deadline'",
      ).n,
      0,
    );
    statements.run(
      "UPDATE notification_preferences SET quiet_start='',quiet_end='' WHERE user_id='member-b'",
    );
    assert.equal(reminders.enqueue('member-b'), 2);
    assert.equal(reminders.enqueue('member-b'), 0);
    assert.equal(
      statements.get(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id='member-b' AND type='deadline'",
      ).n,
      2,
    );
  } finally {
    reminders.close();
  }
});

// ---------------------------------------------------------------------------
// 4) Work plan context validation.
// ---------------------------------------------------------------------------

test('Work 规划接口拒绝畸形页面上下文返回 400，合法上下文仍可规划', async (t) => {
  let modelCalls = 0;
  const f = await httpFixture(t, {
    llmApiKey: 'business-audit-key',
    llmFetch: async () => {
      modelCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: JSON.stringify({ kind: 'ask', message: '请补充信息。' }) } },
          ],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const minister = await f.login('minister');
  const conversation = await f.raw('/api/assistant/conversations', minister, 'POST', {
    mode: 'work',
  });
  assert.equal(conversation.status, 200);
  const conversationId = conversation.body.conversation.id;
  for (const context of [
    { taskId: { a: 1 } },
    { view: 'not-a-real-view' },
    'not-an-object',
    { taskId: '../production.sqlite' },
  ]) {
    const response = await f.raw('/api/assistant/work/plan', minister, 'POST', {
      question: '请帮我处理任务',
      conversationId,
      context,
    });
    assert.equal(response.status, 400, JSON.stringify(context));
    assert.match(String(response.headers.get('content-type')), /application\/json/);
    assert.equal(typeof response.body.error, 'string');
  }
  assert.equal(modelCalls, 0);
  const taskId = f.app.db.prepare('SELECT id FROM tasks LIMIT 1').get().id;
  const valid = await f.raw('/api/assistant/work/plan', minister, 'POST', {
    question: '请帮我处理任务',
    conversationId,
    context: { view: 'task', taskId },
  });
  assert.equal(valid.status, 200, valid.text);
  const events = valid.text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    events.some((event) => event.type === 'done'),
    valid.text,
  );
  assert.equal(modelCalls, 1);
});

// ---------------------------------------------------------------------------
// 5) XLSX XML 1.0 illegal characters.
// ---------------------------------------------------------------------------

test('xlsx 导出移除 XML 1.0 非法字符并保留正常文字与表情', () => {
  const workbook = xlsxWorkbook(
    [[['正常文本', '表情😀保留', '控制\u0001\uFFFE\uFFFF尾部', '孤立\uD800代理\uDC00字']]],
    ['工作表\uFFFE'],
  );
  const files = unzipSync(new Uint8Array(workbook));
  const decoder = new TextDecoder();
  const sheet = decoder.decode(files['xl/worksheets/sheet1.xml']);
  const book = decoder.decode(files['xl/workbook.xml']);
  for (const xml of [sheet, book]) {
    assert.doesNotMatch(xml, /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
    assert.equal(xml.includes('\uFFFD'), false);
  }
  assert.match(sheet, /正常文本/);
  assert.match(sheet, /表情😀保留/);
  assert.match(sheet, /控制尾部/);
  assert.match(sheet, /孤立代理字/);
  assert.match(book, /工作表/);
});

// ---------------------------------------------------------------------------
// 6) Personal provider SSRF non-public ranges.
// ---------------------------------------------------------------------------

test('个人模型拒绝 CGNAT、特殊用途 IPv4 与 IPv4-compatible IPv6 地址', async () => {
  const endpoint = providerEndpoint('https://audit.example/v1');
  for (const address of [
    '100.64.0.1',
    '100.100.100.200',
    '192.0.0.1',
    '198.18.0.1',
    '198.19.255.254',
    '::7f00:1',
    '::a00:1',
    '0:0:0:0:0:0:7f00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::a00:1',
  ]) {
    await assert.rejects(
      assertPublicProvider(endpoint, async () => [
        { address, family: address.includes(':') ? 6 : 4 },
      ]),
      (error) => error.status === 400,
      address,
    );
  }
  for (const literal of [
    'https://100.64.0.1/v1',
    'https://100.100.100.200/v1',
    'https://192.0.0.1/v1',
    'https://198.18.0.1/v1',
    'https://[::7f00:1]/v1',
    'https://[::a00:1]/v1',
  ]) {
    assert.throws(
      () => providerEndpoint(literal),
      (error) => error.status === 400,
      literal,
    );
  }
  for (const address of [
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.0',
    '192.0.1.1',
    '198.20.0.1',
    '2606:4700:4700::1111',
  ]) {
    await assertPublicProvider(endpoint, async () => [
      { address, family: address.includes(':') ? 6 : 4 },
    ]);
  }
});
