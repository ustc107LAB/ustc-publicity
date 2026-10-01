import assert from 'node:assert/strict';
import { testRuntime } from './sites-test-runtime.mjs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync, strToU8, unzipSync } from 'fflate';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import { extractText, getDocumentProxy } from 'unpdf';
import { createHash } from 'node:crypto';
const { runtime: mf, db } = await testRuntime({
  SITES_MAINTENANCE_KEY: 'synthetic-maintenance-key-only-for-local-tests',
});
async function request(path, method = 'GET', data, cookie = '', extraHeaders = {}) {
  const form = data instanceof FormData;
  const encoded = form ? new Request('https://publicity.test', { method, body: data }) : null;
  const response = await mf.dispatchFetch('https://publicity.test' + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(encoded
        ? { 'Content-Type': encoded.headers.get('content-type') }
        : data === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      ...extraHeaders,
    },
    body:
      data === undefined ? undefined : encoded ? await encoded.arrayBuffer() : JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) console.error(method, path, response.status, body);
  return { response, body, cookie: response.headers.get('set-cookie')?.split(';')[0] || cookie };
}
try {
  assert.equal((await request('/health')).body.hosting, 'sites');
  const setup = await request('/api/web/setup', 'POST', {
    setupCode: 'test-setup-secret-at-least-16',
    studentId: 'PB25000001',
    name: '测试部长',
    nickname: '部长',
    position: '部长',
    password: 'test-password-1234',
    passwordConfirm: 'test-password-1234',
  });
  assert.equal(setup.response.status, 200);
  assert.ok(setup.response.headers.get('set-cookie').includes('Secure'));
  const admin = setup.cookie;
  assert.equal((await request('/api/me', 'GET', undefined, admin)).body.accessRole, 'minister');
  const invite = (await request('/api/invite', 'GET', undefined, admin)).body.inviteCode;
  const member = await request('/api/web/register', 'POST', {
    studentId: 'PB25000002',
    name: '测试成员',
    nickname: '成员',
    position: '干事',
    password: 'test-password-1234',
    passwordConfirm: 'test-password-1234',
    inviteCode: invite,
  });
  assert.equal(member.response.status, 200);
  assert.ok(member.cookie);
  const created = await request(
    '/api/tasks',
    'POST',
    {
      title: 'Sites 集成验证',
      description: '验证认领与审核',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      reference: '',
      slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
      checklist: [],
    },
    admin,
  );
  assert.equal(created.response.status, 200);
  const taskId = created.body.id;
  const detail = await request('/api/tasks/' + taskId, 'GET', undefined, member.cookie);
  assert.equal(detail.response.status, 200);
  const claim = await request(
    '/api/slots/' + detail.body.slots[0].id + '/claim',
    'POST',
    {},
    member.cookie,
  );
  assert.equal(claim.response.status, 200);
  const submit = await request(
    '/api/claims/' + claim.body.id + '/submit',
    'POST',
    { note: '已完成验证稿件', link: '', hours: 2, checklistDone: [], changeSummary: '' },
    member.cookie,
  );
  assert.equal(submit.response.status, 200);
  const review = await request(
    '/api/claims/' + claim.body.id + '/review',
    'POST',
    { decision: 'approved', note: '通过', submissionId: submit.body.submissionId },
    admin,
  );
  assert.equal(review.response.status, 200);
  assert.equal(
    (await db.prepare('SELECT status FROM claims WHERE id=?').bind(claim.body.id).first()).status,
    'approved',
  );
  // Database constraint and permission gates are checked in the actual Worker.
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  assert.equal(
    (await request('/api/admin/operations', 'GET', undefined, member.cookie)).response.status,
    403,
  );
  for (const path of [
    '/api/tasks',
    '/api/notifications',
    '/api/materials',
    '/api/showcase',
    '/api/task-templates',
    '/api/admin/operations',
    '/api/assistant/settings',
    '/api/assistant/conversations',
  ])
    assert.equal((await request(path, 'GET', undefined, admin)).response.status, 200, path);
  const invite2 = (await request('/api/invite', 'GET', undefined, admin)).body.inviteCode;
  const member2 = await request('/api/web/register', 'POST', {
    studentId: 'PB25000003',
    name: '并发成员',
    position: '干事',
    password: 'test-password-1234',
    passwordConfirm: 'test-password-1234',
    inviteCode: invite2,
  });
  assert.equal(member2.response.status, 200);
  const taskData = {
    title: '并发岗位',
    description: '名额不得超领',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '编辑', capacity: 1, hours: 2 }],
  };
  const raceTask = await request('/api/tasks', 'POST', taskData, admin, {
    'Idempotency-Key': '3a55194d-7af5-4f26-9dca-f86398f8f501',
  });
  assert.equal(
    (
      await request('/api/tasks', 'POST', taskData, admin, {
        'Idempotency-Key': '3a55194d-7af5-4f26-9dca-f86398f8f501',
      })
    ).body.id,
    raceTask.body.id,
  );
  const raceDetail = (await request('/api/tasks/' + raceTask.body.id, 'GET', undefined, admin))
    .body;
  const racing = await Promise.all(
    [member, member2].map((who) =>
      request('/api/slots/' + raceDetail.slots[0].id + '/claim', 'POST', {}, who.cookie),
    ),
  );
  assert.deepEqual(racing.map((item) => item.response.status).sort(), [200, 409]);
  assert.equal(
    (
      await db
        .prepare("SELECT COUNT(*) AS n FROM claims WHERE slot_id=? AND status!='withdrawn'")
        .bind(raceDetail.slots[0].id)
        .first()
    ).n,
    1,
  );
  const updated = await request(
    '/api/tasks/' + raceTask.body.id,
    'PUT',
    {
      ...taskData,
      title: '修改后的岗位',
      revision: raceDetail.revision,
      slots: raceDetail.slots.map((slot) => ({ ...slot })),
    },
    admin,
  );
  assert.equal(updated.response.status, 200);
  assert.equal(
    (
      await request(
        '/api/tasks/' + raceTask.body.id,
        'PUT',
        { ...taskData, revision: raceDetail.revision, slots: raceDetail.slots },
        admin,
      )
    ).response.status,
    409,
  );
  // Keep the original five 10 MiB file contract without staging 50 MiB in /tmp.
  const largeImage = Buffer.alloc(10 * 1024 * 1024);
  createCanvas(1, 1).toBuffer('image/png').copy(largeImage);
  const largeDigest = createHash('sha256').update(largeImage).digest('hex');
  const uploadForm = new FormData();
  for (const [name, value] of Object.entries(taskData))
    uploadForm.set(name, typeof value === 'string' ? value : JSON.stringify(value));
  for (let i = 0; i < 5; i++)
    uploadForm.append(
      'attachments',
      new Blob([largeImage], { type: 'image/png' }),
      `large-${i}.png`,
    );
  const largeTask = await request('/api/tasks', 'POST', uploadForm, admin);
  assert.equal(largeTask.response.status, 200);
  const bucket = await mf.getR2Bucket('BUCKET');
  const largeFiles = (
    await db
      .prepare(
        'SELECT a.* FROM attachments a JOIN task_attachments ta ON ta.attachment_id=a.id WHERE ta.task_id=?',
      )
      .bind(largeTask.body.id)
      .all()
  ).results;
  assert.equal(largeFiles.length, 5);
  for (const file of largeFiles) {
    assert.equal(file.sha256, largeDigest);
    assert.equal((await bucket.head('uploads/' + file.stored_name)).size, largeImage.length);
  }
  assert.equal((await bucket.list({ prefix: 'pending/' })).objects.length, 0);
  const largeDetail = (await request('/api/tasks/' + largeTask.body.id, 'GET', undefined, admin))
    .body;
  assert.equal(
    (
      await request(
        '/api/tasks/' + largeTask.body.id,
        'PUT',
        {
          ...taskData,
          revision: largeDetail.revision,
          slots: largeDetail.slots,
          removeAttachments: largeFiles.map((file) => file.id),
        },
        admin,
      )
    ).response.status,
    200,
  );
  for (const file of largeFiles)
    assert.equal(await bucket.head('uploads/' + file.stored_name), null);
  const rejectedForm = new FormData();
  for (const [name, value] of Object.entries(taskData))
    rejectedForm.set(name, typeof value === 'string' ? value : JSON.stringify(value));
  for (let i = 0; i < 6; i++)
    rejectedForm.append(
      'attachments',
      new Blob([largeImage.subarray(0, 300)], { type: 'image/png' }),
      `small-${i}.png`,
    );
  assert.equal((await request('/api/tasks', 'POST', rejectedForm, admin)).response.status, 400);
  assert.equal((await bucket.list({ prefix: 'pending/' })).objects.length, 0);
  // Private R2 attachments and office indexing, including metadata unlinking.
  const office = Buffer.from(
    zipSync({
      'word/document.xml': strToU8(
        '<w:document><w:body><w:p><w:r><w:t>宣传部格式规范与新闻稿写作测试</w:t></w:r></w:p></w:body></w:document>',
      ),
    }),
  );
  const materialForm = new FormData();
  materialForm.set('title', 'Sites 文字资料');
  materialForm.set('category', 'requirement');
  materialForm.set('description', '用于索引验证');
  materialForm.set('link', '');
  materialForm.append(
    'attachments',
    new Blob([office], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }),
    '验证资料.docx',
  );
  const material = await request('/api/materials', 'POST', materialForm, admin);
  assert.equal(material.response.status, 200);
  assert.equal(
    (
      await db
        .prepare('SELECT status FROM assistant_material_files WHERE material_id=?')
        .bind(material.body.id)
        .first()
    ).status,
    'ready',
  );
  const file = await db
    .prepare(
      'SELECT a.* FROM attachments a JOIN work_material_attachments w ON w.attachment_id=a.id WHERE w.work_material_id=?',
    )
    .bind(material.body.id)
    .first();
  const downloaded = await mf.dispatchFetch('https://publicity.test/api/attachments/' + file.id, {
    headers: { cookie: admin },
  });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), office);
  assert.equal(
    (await mf.dispatchFetch('https://publicity.test/api/attachments/' + file.id)).status,
    401,
  );
  assert.equal(
    (await request('/api/materials/' + material.body.id, 'DELETE', {}, admin)).response.status,
    200,
  );
  assert.equal(await (await mf.getR2Bucket('BUCKET')).get('uploads/' + file.stored_name), null);
  // Browser relay is exercised through separate requests, as with separate isolates.
  const browser = await request(
    '/api/assistant/settings',
    'PUT',
    {
      transport: 'browser',
      apiKey: 'synthetic-browser-provider-key',
      baseUrl: 'https://api.llm.ustc.edu.cn/v1',
      model: 'local-fixture',
      preferencesOnly: false,
    },
    member.cookie,
  );
  assert.equal(browser.response.status, 200);
  const credentials = await request(
    '/api/assistant/browser-credentials',
    'POST',
    {},
    member.cookie,
  );
  async function assistantReply(path, mode, providerReply, attachedImage) {
    const conversation = (
      await request('/api/assistant/conversations', 'POST', { mode }, member.cookie)
    ).body.conversation;
    const input = {
      question: mode === 'chat' ? '请写一句活动介绍' : '请生成新闻稿',
      conversationId: conversation.id,
      transport: 'browser',
      browserRevision: credentials.body.revision,
      stream: true,
    };
    let packed;
    if (attachedImage) {
      const form = new FormData();
      form.set('payload', JSON.stringify(input));
      form.append('attachments', new Blob([attachedImage], { type: 'image/png' }), '合成现场.png');
      packed = new Request('https://publicity.test', { method: 'POST', body: form });
    }
    const response = await mf.dispatchFetch('https://publicity.test' + path, {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        'Content-Type': packed ? packed.headers.get('content-type') : 'application/json',
      },
      body: packed ? await packed.arrayBuffer() : JSON.stringify(input),
    });
    if (!response.ok) throw Error(await response.text());
    assert.equal(response.status, 200);
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = '',
      doneEvent;
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      buffer += decoder.decode(item.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === 'browser-provider-request') {
          assert.equal(
            (
              await request(
                '/api/assistant/browser-response/' + event.requestId,
                'POST',
                {
                  sequence: 0,
                  status: 200,
                  contentType: 'application/json',
                  chunk: '{}',
                  done: true,
                },
                member2.cookie,
              )
            ).response.status,
            404,
          );
          const raw = event.payload.stream
            ? 'data: ' +
              JSON.stringify({ choices: [{ delta: { content: providerReply } }] }) +
              '\n\ndata: [DONE]\n\n'
            : JSON.stringify({
                choices: [{ message: { content: JSON.stringify(providerReply) } }],
                usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
              });
          assert.equal(
            (
              await request(
                '/api/assistant/browser-response/' + event.requestId,
                'POST',
                {
                  sequence: 0,
                  status: 200,
                  contentType: event.payload.stream ? 'text/event-stream' : 'application/json',
                  chunk: raw,
                  done: true,
                },
                member.cookie,
              )
            ).response.status,
            200,
          );
        }
        if (event.type === 'error') throw Error(event.error);
        if (event.type === 'done') doneEvent = event;
      }
    }
    assert.ok(doneEvent, 'assistant response must finish');
    return { doneEvent, conversation };
  }
  const chat = await assistantReply('/api/assistant/chat', 'chat', '同学们分享了活动成果。');
  assert.ok(chat.doneEvent.answer.includes('活动成果'));
  assert.equal(
    (
      await request(
        '/api/assistant/conversations/' + chat.conversation.id,
        'GET',
        undefined,
        member.cookie,
      )
    ).body.messages.length,
    2,
  );
  const imageCanvas = createCanvas(100, 80),
    imageContext = imageCanvas.getContext('2d');
  imageContext.fillStyle = '#285188';
  imageContext.fillRect(0, 0, 100, 80);
  const document = await assistantReply(
    '/api/assistant/work/plan',
    'work',
    {
      kind: 'document',
      data: {
        documentType: 'news',
        title: 'Sites 中文新闻稿',
        subtitle: '运行环境验证',
        byline: '学生会宣传部',
        lead: '十月一日，同学们在校园开展交流。',
        sections: [{ heading: '活动现场', paragraphs: ['宣传部完成协作台验证。'] }],
        images: [{ ref: 'upload:0', caption: '合成活动图片' }],
      },
    },
    imageCanvas.toBuffer('image/png'),
  );
  assert.equal(document.doneEvent.assistantAttachments.length, 2);
  for (const generated of document.doneEvent.assistantAttachments) {
    const response = await mf.dispatchFetch(
      'https://publicity.test/api/attachments/' + generated.id,
      { headers: { cookie: member.cookie } },
    );
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (generated.original_name.endsWith('.pdf')) {
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      try {
        assert.match((await extractText(pdf, { mergePages: true })).text, /宣传部完成协作台验证/);
      } finally {
        await pdf.loadingTask.destroy();
      }
    } else {
      const zip = unzipSync(bytes);
      assert.ok(zip['word/document.xml']);
      assert.ok(zip['word/media/image1.png']);
    }
  }
  const memberId = (await request('/api/me', 'GET', undefined, member.cookie)).body.id;
  assert.equal(
    (
      await request(
        '/api/admin/users/' + memberId + '/access-role',
        'POST',
        { accessRole: 'vice_minister' },
        admin,
      )
    ).response.status,
    200,
  );
  const planned = await assistantReply('/api/assistant/work/plan', 'work', {
    kind: 'proposal',
    action: 'create',
    data: taskData,
  });
  const proposalId = planned.doneEvent.proposal.id;
  const confirmation = await request(
    '/api/assistant/work/proposals/' + proposalId + '/confirm',
    'POST',
    {},
    member.cookie,
  );
  assert.equal(confirmation.response.status, 200);
  assert.equal(confirmation.body.proposal.status, 'executed');
  assert.equal(
    (
      await request(
        '/api/assistant/work/proposals/' + proposalId + '/confirm',
        'POST',
        {},
        member.cookie,
      )
    ).body.proposal.status,
    'executed',
  );
  // Backups must be restorable, include the full business schema, and obey hashes.
  const backup = await mf.dispatchFetch('https://publicity.test/api/admin/backups/latest', {
    headers: { cookie: admin },
  });
  assert.equal(backup.status, 200);
  const archive = unzipSync(new Uint8Array(await backup.arrayBuffer()));
  const manifest = JSON.parse(Buffer.from(archive['manifest.json']).toString());
  assert.equal(manifest.format, 'ustc-publicity-sites');
  const restored = new DatabaseSync(':memory:');
  restored.exec(Buffer.from(archive['database.sql']).toString());
  assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM users').get().n, 3);
  assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);
  restored.close();
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  const maintenance = await mf.dispatchFetch(
    'https://publicity.test/api/sites/maintenance?backup=1',
    {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-maintenance-key-only-for-local-tests' },
      body: '{}',
    },
  );
  assert.equal(maintenance.status, 200);
  const maintenanceResult = await maintenance.json();
  assert.ok(maintenanceResult.backup.lastSuccess);
  assert.ok(await (await mf.getR2Bucket('BUCKET')).head(maintenanceResult.backup.key));
  console.log(
    'Sites Worker: accounts, permissions, concurrent capacity, idempotency, revisions, private attachments, document indexing, browser relay, Chat, Work confirmation, Chinese DOCX/PDF and restorable backups passed.',
  );
} finally {
  await mf.dispose();
}
