import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createCanvas } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { createApp } from '../server/app.mjs';
import { exportWorkDocument } from '../server/assistant-document-export.mjs';
import { createAssistantWorkRoutes } from '../server/assistant-work.mjs';
import { createAssistantConversationStore } from '../server/assistant-conversations.mjs';
import { createAttachmentService } from '../server/attachments.mjs';
import { createTaskRoutes } from '../server/routes/tasks.mjs';
import { createStatements } from '../server/store.mjs';

async function fixture(t, options = {}) {
  let answer = { kind: 'ask', message: '请说明要做什么。' };
  let lastPayload;
  const payloads = [];
  const uploadRoot = mkdtempSync(join(tmpdir(), 'publicity-work-test-'));
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir: join(uploadRoot, 'uploads'),
    llmApiKey: 'test-key',
    llmFetch: async (_url, options) => {
      lastPayload = JSON.parse(options.body);
      payloads.push(lastPayload);
      const currentAnswer = typeof answer === 'function' ? await answer(lastPayload) : answer;
      return new Response(
        JSON.stringify(
          currentAnswer.choices
            ? currentAnswer
            : { choices: [{ message: { content: JSON.stringify(currentAnswer) } }] },
        ),
        {
          headers: { 'Content-Type': 'application/json' },
        },
      );
    },
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(uploadRoot, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: { Cookie: cookie || '', Origin: base, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  async function login(account) {
    const result = await request('/api/web/demo', '', 'POST', { account });
    assert.equal(result.status, 200);
    return result.cookie;
  }
  async function plan(cookie, conversationId, proposal, options = {}) {
    answer = proposal;
    const payload = {
      question: options.question || '请帮我处理这项任务',
      conversationId,
      context: { view: 'assistant' },
    };
    const form = options.files?.length ? new FormData() : null;
    if (form) {
      form.append('payload', JSON.stringify(payload));
      for (const file of options.files)
        form.append('attachments', new Blob([file.bytes], { type: file.type }), file.name);
    }
    const response = await fetch(base + '/api/assistant/work/plan', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: base,
        ...(form ? {} : { 'Content-Type': 'application/json' }),
      },
      body: form || JSON.stringify(payload),
    });
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    return {
      status: response.status,
      done: events.find((event) => event.type === 'done'),
      error: events.find((event) => event.type === 'error'),
    };
  }
  async function conversation(cookie, mode = 'work') {
    const result = await request('/api/assistant/conversations', cookie, 'POST', { mode });
    assert.equal(result.status, 200);
    return result.body.conversation.id;
  }
  return {
    app,
    base,
    uploadRoot,
    request,
    login,
    plan,
    conversation,
    lastPayload: () => lastPayload,
    payloads: () => payloads,
  };
}

function isolatedWorkRoutes(f, overrides = {}) {
  const database = { db: f.app.db, ...createStatements(f.app.db) };
  const uploadDir = join(f.uploadRoot, 'uploads');
  const attachmentService = createAttachmentService({ run: database.run, uploadDir });
  return {
    database,
    attachmentService,
    routes: createAssistantWorkRoutes({
      ...database,
      uploadDir,
      attachmentService,
      conversations: createAssistantConversationStore(database),
      taskRoutes: createTaskRoutes({ ...database, uploadDir }),
      // The confirm/reject path now applies the same rate limit and in-flight cap as
      // /chat and /work/plan, so the isolated route needs them too.
      rateLimit: () => {},
      acquireInflight: () => {},
      releaseInflight: () => {},
      hasInflight: () => false,
      ...overrides,
    }),
  };
}

function workRequest(data = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(data))]);
  req.headers = { 'content-type': 'application/json' };
  return req;
}

test('Work 自行选择并实时读取格式附件，复核后应用版式，索引旧文本不影响结果且多轮用量都计入', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const author = await f.login('member-b');
  const source = (
    await exportWorkDocument({
      kind: 'news',
      title: '文稿格式说明',
      lead: '新闻稿格式规则。',
      sections: [
        {
          heading: '正文',
          paragraphs: ['正文使用黑体，小四12磅，固定行距24磅，首行缩进2字符；标题18磅居中加粗。'],
        },
      ],
    })
  )[0];
  const created = await f.request('/api/materials', minister, 'POST', {
    category: 'requirement',
    title: '新闻稿格式要求',
    description: '请按附件中的规范排版。',
    link: '',
    attachments: [source],
  });
  assert.equal(created.status, 200);
  const materialId = created.body.id;
  f.app.db
    .prepare(
      "UPDATE assistant_material_chunks SET content='过时索引版本：字号100磅' WHERE material_id=?",
    )
    .run(materialId);
  const conversationId = await f.conversation(author);
  let rounds = 0;
  const result = await f.plan(
    author,
    conversationId,
    (payload) => {
      rounds++;
      const system = payload.messages[0].content;
      let plan;
      if (rounds === 1) {
        assert.match(system, /新闻稿格式要求/);
        plan = { kind: 'materials', materialIds: [materialId] };
      } else {
        assert.match(system, /固定行距24磅/);
        assert.ok(!system.includes('过时索引版本'));
        if (rounds === 3) assert.match(system, /当前是文稿复核阶段/);
        plan = {
          kind: 'document',
          data: {
            documentType: 'news',
            title: rounds === 3 ? '复核后的新闻稿' : '初稿',
            lead: '活动时间[待核实]。',
            sections: [{ heading: '', paragraphs: ['同学们进行了交流。'] }],
            images: [],
            formatSources: [materialId],
            layout: {
              styles: {
                title: { font: '黑体', sizePt: 18, bold: true, align: 'center' },
                body: {
                  font: '黑体',
                  sizePt: rounds === 3 ? 12 : 14,
                  lineSpacing: { mode: 'exact', value: 24 },
                  firstLineChars: 2,
                },
              },
            },
            reviewNotes: rounds === 3 ? ['请确认活动时间。'] : [],
          },
        };
      }
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify(plan),
              reasoning_content: 'internal-test-reasoning',
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 },
      };
    },
    { question: '请按工作资料的要求写一篇新闻稿' },
  );
  assert.ok(result.done, result.error?.error);
  assert.equal(rounds, 3);
  assert.equal(result.done.writingReview.sources[0].id, materialId);
  assert.equal(result.done.writingReview.reasoningReported, true);
  assert.match(result.done.answer, /复核后的新闻稿/);
  assert.match(result.done.answer, /格式依据：新闻稿格式要求/);
  assert.ok(!result.done.answer.includes('internal-test-reasoning'));
  const word = result.done.assistantAttachments.find((file) =>
    file.mime.includes('wordprocessingml'),
  );
  const bytes = await fetch(f.base + '/api/attachments/' + word.id, {
    headers: { Cookie: author },
  }).then((res) => res.arrayBuffer());
  const styles = Buffer.from(unzipSync(Buffer.from(bytes))['word/styles.xml']).toString();
  const bodyStyle = styles.match(/w:styleId="Normal"[^>]*>(.*?)<\/w:style>/s)[1];
  assert.match(bodyStyle, /w:sz w:val="24"/);
  assert.match(bodyStyle, /w:line="480" w:lineRule="exact"/);
  const usage = f.app.db
    .prepare(
      'SELECT SUM(total_tokens) AS total,COUNT(*) AS calls FROM assistant_usage WHERE conversation_id=?',
    )
    .get(conversationId);
  assert.equal(usage.total, 54);
  assert.equal(usage.calls, 3);
  assert.ok(f.payloads().every((p) => p.max_tokens === 16384 && p.thinking.type === 'enabled'));
  f.app.db
    .prepare('UPDATE work_materials SET description=?,updated_at=? WHERE id=?')
    .run('新版补充要求：第三段应删去重复内容。', new Date().toISOString(), materialId);
  let followupCalls = 0;
  const followup = await f.plan(
    author,
    conversationId,
    (payload) => {
      followupCalls++;
      assert.match(payload.messages[0].content, /新版补充要求/);
      if (followupCalls === 1) return { kind: 'materials', materialIds: [materialId] };
      assert.match(payload.messages[0].content, /固定行距24磅/);
      return {
        kind: 'document',
        data: {
          documentType: 'news',
          title: '后续修改的文稿',
          lead: '活动时间[待核实]。',
          sections: [{ heading: '', paragraphs: ['同学们进行了交流。'] }],
          images: [],
          formatSources: [materialId],
          layout: { styles: { body: { font: '黑体', sizePt: 12 } } },
        },
      };
    },
    { question: '请调整上面的第三段' },
  );
  assert.ok(followup.done, followup.error?.error);
  assert.equal(followupCalls, 3);
  assert.equal(followup.done.writingReview.sources[0].id, materialId);
});

test('Work 复核期间格式资料变更、未读取的来源和截断响应不会生成错误文稿', async (t) => {
  const f = await fixture(t);
  const author = await f.login('member-b');
  const materialId = 'dfe63841-ad21-4da6-af88-d0645374a89a';
  f.app.db
    .prepare(
      'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    )
    .run(
      materialId,
      'requirement',
      '新闻稿版式',
      '正文小四字号。',
      '',
      'minister',
      new Date().toISOString(),
      new Date().toISOString(),
    );
  const document = {
    kind: 'document',
    data: {
      documentType: 'news',
      title: '草稿',
      lead: '导语。',
      sections: [{ paragraphs: ['正文。'] }],
      images: [],
      formatSources: [materialId],
      layout: { styles: { body: { sizePt: 12 } } },
    },
  };
  let calls = 0;
  const changed = await f.plan(
    author,
    await f.conversation(author),
    () => {
      if (++calls === 2)
        f.app.db
          .prepare("UPDATE work_materials SET description='正文三号字号。',updated_at=? WHERE id=?")
          .run(new Date(Date.now() + 1000).toISOString(), materialId);
      return document;
    },
    { question: '请写一篇新闻稿' },
  );
  assert.match(changed.error.error, /工作资料已更新/);
  const unverified = await f.plan(
    author,
    await f.conversation(author),
    { ...document, data: { ...document.data, formatSources: ['private-attachment-id'] } },
    { question: '请写新闻稿' },
  );
  assert.match(unverified.error.error, /目录/);
  const truncated = await f.plan(
    author,
    await f.conversation(author),
    () => ({
      choices: [{ finish_reason: 'length', message: { content: JSON.stringify(document) } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }),
    { question: '请写新闻稿' },
  );
  assert.match(truncated.error.error, /长度上限/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_messages').get().n, 0);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 0);
});

test('Work 遵守关闭资料分享的设置，复核不能转换为任务写操作', async (t) => {
  const f = await fixture(t);
  const author = await f.login('member-b');
  await f.request('/api/assistant/settings', author, 'PUT', { shareMaterials: false });
  const blocked = await f.plan(
    author,
    await f.conversation(author),
    { kind: 'materials', materialIds: ['unshared'] },
    { question: '请写新闻稿' },
  );
  assert.match(blocked.error.error, /允许读取工作资料/);
  const draft = {
    kind: 'document',
    data: {
      documentType: 'news',
      title: '草稿',
      lead: '导语。',
      sections: [{ paragraphs: ['正文。'] }],
      images: [],
    },
  };
  let calls = 0;
  const rejected = await f.plan(
    author,
    await f.conversation(author),
    () => (++calls === 1 ? draft : { kind: 'proposal', action: 'create', data: {} }),
    { question: '请写新闻稿' },
  );
  assert.match(rejected.error.error, /文稿复核未返回完整文稿/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_work_proposals').get().n, 0);
});

test('Chat 和 Work 对话分别保留，开始聊天后不能改模式或混用接口', async (t) => {
  const f = await fixture(t);
  const user = await f.login('minister');
  const chat = await f.conversation(user, 'chat');
  const switched = await f.request(`/api/assistant/conversations/${chat}/mode`, user, 'PUT', {
    mode: 'work',
  });
  assert.equal(switched.status, 200);
  assert.equal(await f.conversation(user, 'work'), chat);
  const nextChat = await f.conversation(user, 'chat');
  assert.notEqual(nextChat, chat);
  assert.equal(await f.conversation(user, 'chat'), nextChat);
  assert.equal(
    (await f.request('/api/assistant/conversations', user, 'POST', { mode: 'other' })).status,
    400,
  );
  const planned = await f.plan(user, chat, { kind: 'ask', message: '请补充任务信息。' });
  assert.equal(planned.status, 200);
  assert.equal(
    (
      await f.request(`/api/assistant/conversations/${chat}/mode`, user, 'PUT', {
        mode: 'chat',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request('/api/assistant/chat', user, 'POST', {
        question: '这段 Work 对话能发 Chat 消息吗？',
        conversationId: chat,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request('/api/assistant/work/plan', user, 'POST', {
        question: '这段 Chat 对话能发 Work 消息吗？',
        conversationId: nextChat,
      })
    ).status,
    409,
  );
  const list = (await f.request('/api/assistant/conversations', user)).body.conversations;
  assert.equal(list.find((item) => item.id === chat).operationMode, 'work');
  assert.equal(list.find((item) => item.id === nextChat).operationMode, 'chat');
  assert.equal(list.length, 2);
});

test('Work 附件经对话保存并在确认后加入任务或成果，拒绝越权和伪造引用', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const member = await f.login('member-b');
  const managerConversation = await f.conversation(minister);
  const memberConversation = await f.conversation(member);
  const image = {
    name: '活动海报.png',
    type: 'image/png',
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS0AAAAASUVORK5CYII=',
      'base64',
    ),
  };
  const staged = await f.plan(
    minister,
    managerConversation,
    { kind: 'ask', message: '请补充任务标题和截止时间。' },
    { files: [image] },
  );
  assert.equal(staged.status, 200);
  assert.equal(staged.done.attachments[0].original_name, image.name);
  const savedRef = `saved:${staged.done.attachments[0].id}`;
  const future = new Date(Date.now() + 5 * 86400000).toISOString();
  const taskData = {
    title: '带附件的工作任务',
    description: '制作宣传材料',
    deadline: future,
    slots: [{ name: '设计', capacity: 1, hours: 2 }],
    checklist: [],
  };
  const forged = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'create',
    data: { ...taskData, attachmentRefs: ['saved:00000000-0000-0000-0000-000000000000'] },
  });
  assert.match(forged.error.error, /附件/);
  const memberAttempt = await f.plan(member, memberConversation, {
    kind: 'proposal',
    action: 'create',
    data: { ...taskData, attachmentRefs: [savedRef] },
  });
  assert.ok(memberAttempt.error || memberAttempt.status === 403);
  const omitted = await f.plan(
    minister,
    managerConversation,
    { kind: 'proposal', action: 'create', data: taskData },
    { files: [image] },
  );
  assert.match(omitted.error.error, /明确选择本轮附件/);
  const create = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'create',
    data: { ...taskData, attachmentRefs: [savedRef] },
  });
  assert.match(create.done.proposal.preview, /活动海报.png/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM task_attachments').get().n, 0);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${create.done.proposal.id}/confirm`,
        member,
        'POST',
        {},
      )
    ).status,
    404,
  );
  const created = await f.request(
    `/api/assistant/work/proposals/${create.done.proposal.id}/confirm`,
    minister,
    'POST',
    {},
  );
  assert.equal(created.status, 200);
  const taskId = created.body.proposal.result.id;
  const taskFile = f.app.db
    .prepare(
      'SELECT a.id,a.original_name FROM task_attachments ta JOIN attachments a ON a.id=ta.attachment_id WHERE ta.task_id=?',
    )
    .get(taskId);
  assert.equal(taskFile.original_name, image.name);
  assert.notEqual(taskFile.id, staged.done.attachments[0].id);

  const edit = await f.plan(
    minister,
    managerConversation,
    {
      kind: 'proposal',
      action: 'edit',
      data: { taskId, changes: {}, attachmentRefs: ['upload:0'] },
    },
    { files: [{ ...image, name: '补充海报.png' }] },
  );
  assert.equal(edit.done.proposal.status, 'pending');
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${edit.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    200,
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM task_attachments WHERE task_id=?').get(taskId).n,
    2,
  );

  const slotId = f.app.db.prepare('SELECT id FROM slots WHERE task_id=?').get(taskId).id;
  const claim = await f.plan(member, memberConversation, {
    kind: 'proposal',
    action: 'claim',
    data: { slotId },
  });
  const claimed = await f.request(
    `/api/assistant/work/proposals/${claim.done.proposal.id}/confirm`,
    member,
    'POST',
    {},
  );
  const claimId = claimed.body.proposal.result.id;
  const submit = await f.plan(
    member,
    memberConversation,
    {
      kind: 'proposal',
      action: 'submit',
      data: { claimId, note: '', link: '', hours: 2, attachmentRefs: ['upload:0'] },
    },
    { files: [image] },
  );
  assert.match(submit.done.proposal.preview, /活动海报.png/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM submission_attachments').get().n, 0);
  const submitted = await f.request(
    `/api/assistant/work/proposals/${submit.done.proposal.id}/confirm`,
    member,
    'POST',
    {},
  );
  assert.equal(submitted.status, 200);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM submission_attachments').get().n, 1);
  const history = await f.request(`/api/assistant/conversations/${managerConversation}`, minister);
  assert.ok(history.body.messages.some((message) => message.attachments?.length));
});

test('Work 根据文字和图片生成本人可下载的新闻稿 DOCX/PDF，不需要任务写入权限', async (t) => {
  const f = await fixture(t);
  const author = await f.login('member-b');
  const other = await f.login('member-a');
  const conversationId = await f.conversation(author);
  f.app.db
    .prepare(
      'INSERT INTO assistant_preferences (user_id,share_live_data,vision_enabled,updated_at) VALUES (?,?,?,?)',
    )
    .run('member-b', 0, 1, new Date().toISOString());
  f.app.db
    .prepare(
      'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    )
    .run(
      '0e71ecbb-37c1-4e4c-b27e-9d359163126f',
      'requirement',
      '新闻稿格式规范',
      '新闻稿应先写导语，再写活动经过，并核对图注。',
      '',
      'minister',
      new Date().toISOString(),
      new Date().toISOString(),
    );
  const image = {
    name: '活动现场.png',
    type: 'image/png',
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS0AAAAASUVORK5CYII=',
      'base64',
    ),
  };
  const before = f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  const result = await f.plan(
    author,
    conversationId,
    {
      kind: 'document',
      data: {
        documentType: 'news',
        title: '校园交流活动新闻稿',
        subtitle: '',
        byline: '学生会宣传部',
        lead: '9月30日，校园交流活动在报告厅举行。',
        sections: [{ heading: '交流现场', paragraphs: ['同学们分享了自己的实践成果。'] }],
        images: [{ ref: 'upload:0', caption: '活动现场' }],
      },
    },
    { files: [image], question: '请根据文字和图片写新闻稿并生成文件' },
  );
  assert.equal(result.status, 200);
  assert.ok(result.done, result.error?.error);
  assert.equal(result.done.assistantAttachments.length, 2);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before);
  const inputContent = f.lastPayload().messages.at(-1).content;
  assert.match(f.lastPayload().messages[0].content, /新闻稿应先写导语/);
  assert.ok(Array.isArray(inputContent));
  assert.match(JSON.stringify(inputContent), /data:image\/png;base64,/);
  const names = result.done.assistantAttachments.map((file) => file.original_name);
  assert.ok(names.some((name) => name.endsWith('.docx')));
  assert.ok(names.some((name) => name.endsWith('.pdf')));
  for (const file of result.done.assistantAttachments) {
    const denied = await fetch(`${f.base}/api/attachments/${file.id}`, {
      headers: { Cookie: other },
    });
    assert.equal(denied.status, 403);
    const download = await fetch(`${f.base}/api/attachments/${file.id}`, {
      headers: { Cookie: author },
    });
    assert.equal(download.status, 200);
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.ok(bytes.length > 1000);
    assert.equal(bytes.subarray(0, 2).toString(), file.mime === 'application/pdf' ? '%P' : 'PK');
  }
  const history = await f.request(`/api/assistant/conversations/${conversationId}`, author);
  assert.ok(
    history.body.messages.some(
      (message) => message.role === 'assistant' && message.attachments.length === 2,
    ),
  );
  const savedImage = await f.plan(author, conversationId, {
    kind: 'document',
    data: {
      documentType: 'news',
      title: '交流活动图片稿',
      lead: '交流活动的图片稿草稿。',
      sections: [{ heading: '', paragraphs: ['图片可继续用于同一对话中的文稿。'] }],
      images: [{ ref: `saved:${result.done.attachments[0].id}`, caption: '交流活动现场' }],
    },
  });
  assert.equal(savedImage.status, 200);
  assert.equal(savedImage.done.assistantAttachments.length, 2);
  const post = await f.plan(author, conversationId, {
    kind: 'document',
    data: {
      documentType: 'post',
      title: '校园活动推文',
      subtitle: '',
      byline: '',
      lead: '一起回顾活动现场。',
      sections: [{ heading: '精彩瞬间', paragraphs: ['同学们分享了实践成果。'] }],
      images: [],
    },
  });
  assert.equal(post.status, 200);
  assert.ok(post.done.assistantAttachments.every((file) => file.original_name.includes('推文')));
  f.app.db
    .prepare('UPDATE assistant_preferences SET share_live_data=1 WHERE user_id=?')
    .run('member-b');
  const slotId = f.app.db.prepare("SELECT id FROM slots WHERE name='内容采编' LIMIT 1").get().id;
  const claim = await f.plan(author, conversationId, {
    kind: 'proposal',
    action: 'claim',
    data: { slotId },
  });
  const claimed = await f.request(
    `/api/assistant/work/proposals/${claim.done.proposal.id}/confirm`,
    author,
    'POST',
    {},
  );
  assert.equal(claimed.status, 200);
  const createdDocx = result.done.assistantAttachments.find((file) =>
    file.original_name.endsWith('.docx'),
  );
  const submit = await f.plan(author, conversationId, {
    kind: 'proposal',
    action: 'submit',
    data: {
      claimId: claimed.body.proposal.result.id,
      note: '',
      link: '',
      hours: 2,
      attachmentRefs: [`saved:${createdDocx.id}`],
    },
  });
  assert.match(submit.done.proposal.preview, /新闻稿.*\.docx/);
  const submitted = await f.request(
    `/api/assistant/work/proposals/${submit.done.proposal.id}/confirm`,
    author,
    'POST',
    {},
  );
  assert.equal(submitted.status, 200);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM submission_attachments').get().n, 1);
});

test('Work 修改含照片的 DOCX 时可导出内嵌配图，且图片引用仅用于本轮文稿', async (t) => {
  const f = await fixture(t);
  const user = await f.login('member-b');
  const conversationId = await f.conversation(user);
  const sourceImages = ['#4f46e5', '#1d4ed8', '#15803d'].map((color, index) => {
    const canvas = createCanvas(100, 60);
    canvas.getContext('2d').fillStyle = color;
    canvas.getContext('2d').fillRect(0, 0, 100, 60);
    return { name: `现场${index + 1}.png`, caption: '', bytes: canvas.toBuffer('image/png') };
  });
  const exports = await exportWorkDocument(
    {
      kind: 'news',
      title: '学生会全体会议',
      lead: '9月30日，学生会全体会议举行。',
      sections: [{ heading: '会议内容', paragraphs: ['参会同学进行了交流。'] }],
    },
    sourceImages,
  );
  const file = {
    name: '全体会议新闻稿.docx',
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: Buffer.from(exports[0].data, 'base64'),
  };
  const plan = {
    kind: 'document',
    data: {
      documentType: 'news',
      title: '学生会全体会议修改稿',
      lead: '9月30日，学生会全体会议举行。',
      sections: [{ heading: '会议内容', paragraphs: ['参会同学交流了工作安排。'] }],
      images: [0, 1, 2].map((index) => ({
        ref: `assistant-document:${index}`,
        caption: `会议现场${index + 1}`,
      })),
    },
  };
  for (const visionEnabled of [1, 0]) {
    f.app.db
      .prepare(
        `INSERT INTO assistant_preferences (user_id,vision_enabled,updated_at) VALUES (?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET vision_enabled=excluded.vision_enabled`,
      )
      .run('member-b', visionEnabled, new Date().toISOString());
    const result = await f.plan(user, conversationId, plan, {
      files: [file],
      question: '检查这份新闻稿是否符合要求，若不符合请帮我修改，并保留原稿照片',
    });
    assert.ok(result.done, result.error?.error);
    const payload = f.lastPayload();
    assert.match(payload.messages[0].content, /可选文稿配图引用：.*assistant-document:2/);
    const content = payload.messages.at(-1).content;
    if (visionEnabled) assert.equal(content.filter((part) => part.type === 'image_url').length, 3);
    else {
      assert.equal(typeof content, 'string');
      assert.match(content, /未发送图片内容给模型/);
    }
    const docx = result.done.assistantAttachments.find((item) =>
      item.original_name.endsWith('.docx'),
    );
    const response = await fetch(`${f.base}/api/attachments/${docx.id}`, {
      headers: { Cookie: user },
    });
    assert.equal(response.status, 200);
    const parts = unzipSync(Buffer.from(await response.arrayBuffer()));
    assert.equal(Object.keys(parts).filter((name) => name.startsWith('word/media/')).length, 3);
    assert.match(Buffer.from(parts['word/document.xml']).toString(), /会议现场3/);
  }
  const stale = await f.plan(user, conversationId, plan);
  assert.match(stale.error.error, /所选配图不存在/);
  const wrongType = await f.plan(
    user,
    conversationId,
    { ...plan, data: { ...plan.data, images: [{ ref: 'upload:0', caption: '' }] } },
    { files: [file] },
  );
  assert.match(wrongType.error.error, /所选配图不存在/);
  const taskPlan = await f.plan(
    user,
    conversationId,
    {
      kind: 'proposal',
      action: 'submit',
      data: {
        claimId: '00000000-0000-0000-0000-000000000000',
        attachmentRefs: ['assistant-document:0'],
      },
    },
    { files: [file] },
  );
  assert.match(taskPlan.error.error, /所选附件不存在/);
});

test('Work 模式五类操作必须由本人确认，且确认只执行一次', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const managerConversation = await f.conversation(minister);
  const staffConversation = await f.conversation(staff);
  const future = new Date(Date.now() + 5 * 86400000).toISOString();
  const before = f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  const create = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'create',
    data: {
      title: 'Work 测试任务',
      reference: null,
      description: '撰写活动新闻稿',
      deadline: future,
      slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
      checklist: ['已校对'],
    },
  });
  assert.equal(create.status, 200);
  assert.equal(create.done.proposal.status, 'pending');
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${create.done.proposal.id}/confirm`,
        staff,
        'POST',
        {},
      )
    ).status,
    404,
  );
  const created = await f.request(
    `/api/assistant/work/proposals/${create.done.proposal.id}/confirm`,
    minister,
    'POST',
    {},
  );
  assert.equal(created.status, 200);
  assert.equal(created.body.proposal.status, 'executed');
  const taskId = created.body.proposal.result.id;
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before + 1);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${create.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).body.proposal.result.id,
    taskId,
  );
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before + 1);

  const edit = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId, changes: { description: '修改后的新闻稿要求', reference: null } },
  });
  assert.equal(edit.done.proposal.status, 'pending');
  assert.equal(
    f.app.db.prepare('SELECT description FROM tasks WHERE id=?').get(taskId).description,
    '撰写活动新闻稿',
  );
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${edit.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    200,
  );
  assert.equal(
    f.app.db.prepare('SELECT description FROM tasks WHERE id=?').get(taskId).description,
    '修改后的新闻稿要求',
  );

  const slotId = f.app.db.prepare('SELECT id FROM slots WHERE task_id=?').get(taskId).id;
  const claim = await f.plan(staff, staffConversation, {
    kind: 'proposal',
    action: 'claim',
    data: { slotId },
  });
  assert.equal(claim.done.proposal.status, 'pending');
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM claims WHERE slot_id=?').get(slotId).n,
    0,
  );
  const claimed = await f.request(
    `/api/assistant/work/proposals/${claim.done.proposal.id}/confirm`,
    staff,
    'POST',
    {},
  );
  assert.equal(claimed.status, 200);
  const claimId = claimed.body.proposal.result.id;
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM claims WHERE slot_id=?').get(slotId).n,
    1,
  );

  const linkOnly = await f.plan(staff, staffConversation, {
    kind: 'proposal',
    action: 'submit',
    data: { claimId, note: null, link: 'https://example.com/work', hours: 2, changeSummary: null },
  });
  assert.equal(linkOnly.done.proposal.status, 'pending');
  const submit = await f.plan(staff, staffConversation, {
    kind: 'proposal',
    action: 'submit',
    data: { claimId, note: '新闻稿已完成', link: null, changeSummary: null, hours: 2 },
  });
  assert.deepEqual(submit.done.proposal.checklist, ['已校对']);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${submit.done.proposal.id}/confirm`,
        staff,
        'POST',
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE claim_id=?').get(claimId).n,
    0,
  );
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${submit.done.proposal.id}/confirm`,
        staff,
        'POST',
        { checklistConfirmed: true },
      )
    ).status,
    200,
  );
  assert.equal(
    f.app.db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE claim_id=?').get(claimId).n,
    1,
  );

  const missingRevisionNote = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'review',
    data: { claimId, decision: 'revision', note: null },
  });
  assert.match(missingRevisionNote.error.error, /审核意见不能为空/);
  const review = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'review',
    data: { claimId, decision: 'approved', note: null },
  });
  assert.match(review.done.proposal.preview, /新闻稿已完成/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n, 0);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${review.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    200,
  );
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n, 1);
  const history = await f.request(`/api/assistant/conversations/${managerConversation}`, minister);
  assert.equal(history.body.conversation.operationMode, 'work');
  assert.ok(history.body.messages.some((message) => message.proposal?.status === 'executed'));
});

test('Work 模式拒绝越权提议、过期或变化的操作，并允许取消', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const managerConversation = await f.conversation(minister);
  const staffConversation = await f.conversation(staff);
  const future = new Date(Date.now() + 5 * 86400000).toISOString();
  const unauthorized = await f.plan(staff, staffConversation, {
    kind: 'proposal',
    action: 'create',
    data: {
      title: '越权',
      description: '不应保存',
      deadline: future,
      slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
    },
  });
  assert.match(unauthorized.error.error, /仅部长或副部长/);
  const created = await f.request('/api/tasks', minister, 'POST', {
    title: '状态变化测试',
    description: '原说明',
    deadline: future,
    slots: [{ name: '撰稿', capacity: 1, hours: 2 }],
  });
  assert.equal(created.status, 200);
  const taskId = created.body.id;
  const plan = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId, changes: { description: '小宣拟修改' } },
  });
  f.app.db.prepare('UPDATE tasks SET revision=revision+1 WHERE id=?').run(taskId);
  const stale = await f.request(
    `/api/assistant/work/proposals/${plan.done.proposal.id}/confirm`,
    minister,
    'POST',
    {},
  );
  assert.equal(stale.status, 409);
  assert.equal(
    f.app.db.prepare('SELECT description FROM tasks WHERE id=?').get(taskId).description,
    '原说明',
  );
  assert.equal(
    (
      await f.request(`/api/assistant/conversations/${managerConversation}`, minister)
    ).body.messages.find((message) => message.proposal?.id === plan.done.proposal.id).proposal
      .status,
    'failed',
  );
  const expiredPlan = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId, changes: { description: '过期方案' } },
  });
  f.app.db
    .prepare('UPDATE assistant_work_proposals SET expires_at=? WHERE id=?')
    .run(new Date(Date.now() - 1000).toISOString(), expiredPlan.done.proposal.id);
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${expiredPlan.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    409,
  );
  const cancelledPlan = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId, changes: { description: '不要执行' } },
  });
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${cancelledPlan.done.proposal.id}/reject`,
        minister,
        'POST',
        {},
      )
    ).body.proposal.status,
    'rejected',
  );
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${cancelledPlan.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    409,
  );
  assert.equal(
    f.app.db.prepare('SELECT description FROM tasks WHERE id=?').get(taskId).description,
    '原说明',
  );
  const mode = await f.request(
    `/api/assistant/conversations/${managerConversation}/mode`,
    minister,
    'PUT',
    { mode: 'chat' },
  );
  assert.equal(mode.status, 409);
  assert.equal(
    (await f.request(`/api/assistant/conversations/${managerConversation}`, minister)).body
      .conversation.operationMode,
    'work',
  );
  const rolePlan = await f.plan(minister, managerConversation, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId, changes: { description: '角色变化方案' } },
  });
  f.app.db.prepare("UPDATE users SET access_role='staff' WHERE id='minister'").run();
  assert.equal(
    (
      await f.request(
        `/api/assistant/work/proposals/${rolePlan.done.proposal.id}/confirm`,
        minister,
        'POST',
        {},
      )
    ).status,
    403,
  );
  assert.equal(
    f.app.db.prepare('SELECT description FROM tasks WHERE id=?').get(taskId).description,
    '原说明',
  );
});

test('Work 在出示确认卡前拒绝重复岗位、超长清单、重复认领及无效缩编', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const conversationId = await f.conversation(minister);
  const data = {
    title: '校验任务',
    description: '检查方案与任务表单使用相同的规则',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '摄影', capacity: 2, hours: 2 }],
  };
  for (const invalid of [
    { ...data, slots: [data.slots[0], data.slots[0]] },
    { ...data, checklist: ['字'.repeat(121)] },
    { ...data, deadline: data.deadline.slice(0, -1) },
    { ...data, slots: [{ ...data.slots[0], stageDeadline: data.deadline.slice(0, -1) }] },
  ]) {
    const result = await f.plan(minister, conversationId, {
      kind: 'proposal',
      action: 'create',
      data: invalid,
    });
    assert.ok(result.error);
    assert.equal(result.done, undefined);
  }
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_work_proposals').get().n, 0);
  assert.match(
    f.lastPayload().messages[0].content,
    /当前北京时间：\d{4}年\d{2}月\d{2}日 \d{2}:\d{2}/,
  );
  const task = await f.request('/api/tasks', minister, 'POST', data);
  const slot = f.app.db.prepare('SELECT id FROM slots WHERE task_id=?').get(task.body.id);
  const first = await f.request(`/api/slots/${slot.id}/claim`, staff, 'POST', {});
  assert.equal(first.status, 200);
  const staffConversation = await f.conversation(staff);
  const duplicate = await f.plan(staff, staffConversation, {
    kind: 'proposal',
    action: 'claim',
    data: { slotId: slot.id },
  });
  assert.match(duplicate.error.error, /已在这个岗位/);
  assert.ok(
    !JSON.parse(
      f.lastPayload().messages[0].content.split('现有、已按用户权限过滤的数据：')[1].split('\n')[0],
    ).availableSlots.some((item) => item.slotId === slot.id),
  );
  await f.request(`/api/slots/${slot.id}/claim`, minister, 'POST', {});
  const shrink = await f.plan(minister, conversationId, {
    kind: 'proposal',
    action: 'edit',
    data: { taskId: task.body.id, slotChanges: [{ slotId: slot.id, capacity: 1 }] },
  });
  assert.match(shrink.error.error, /不能减少/);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM assistant_work_proposals').get().n, 0);
});

test('Work 确认后的异步处理不允许绕过任务状态、账号权限、失效时间和对话删除', async (t) => {
  const f = await fixture(t);
  const minister = await f.login('minister');
  const staff = await f.login('member-b');
  const task = await f.request('/api/tasks', minister, 'POST', {
    title: '确认期间变化',
    description: '不能执行旧方案',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '撰稿', capacity: 10, hours: 2 }],
  });
  const slotId = f.app.db.prepare('SELECT id FROM slots WHERE task_id=?').get(task.body.id).id;
  let claimId;
  for (const scenario of [
    'revision',
    'role',
    'status',
    'expiry',
    'delete',
    'edit',
    'submit',
    'review',
  ]) {
    const memberScenario = ['revision', 'submit'].includes(scenario);
    const cookie = memberScenario ? staff : minister;
    const userId = memberScenario ? 'member-b' : 'minister';
    const conversationId = await f.conversation(cookie);
    if (scenario === 'submit') {
      const claimed = await f.request(`/api/slots/${slotId}/claim`, staff, 'POST', {});
      claimId = claimed.body.id;
    }
    if (scenario === 'review') {
      const submitted = await f.request(`/api/claims/${claimId}/submit`, staff, 'POST', {
        note: '已完成',
        hours: 2,
      });
      assert.equal(submitted.status, 200);
    }
    const plan = await f.plan(
      cookie,
      conversationId,
      scenario === 'revision'
        ? { kind: 'proposal', action: 'claim', data: { slotId } }
        : scenario === 'edit'
          ? {
              kind: 'proposal',
              action: 'edit',
              data: { taskId: task.body.id, changes: { description: '不应修改' } },
            }
          : scenario === 'submit'
            ? { kind: 'proposal', action: 'submit', data: { claimId, note: '不应提交', hours: 2 } }
            : scenario === 'review'
              ? {
                  kind: 'proposal',
                  action: 'review',
                  data: { claimId, decision: 'approved', note: '不应验收' },
                }
              : {
                  kind: 'proposal',
                  action: 'create',
                  data: {
                    title: `确认保护-${scenario}`,
                    description: '不应发布',
                    deadline: new Date(Date.now() + 86400000).toISOString(),
                    slots: [{ name: '摄影', capacity: 1, hours: 2 }],
                  },
                },
    );
    assert.ok(plan.done?.proposal);
    const user = f.app.db.prepare('SELECT * FROM users WHERE id=?').get(userId);
    const { database } = isolatedWorkRoutes(f);
    const originalRoutes = createTaskRoutes({
      ...database,
      uploadDir: join(f.uploadRoot, 'uploads'),
    });
    const { routes } = isolatedWorkRoutes(f, {
      taskRoutes: async (request) => {
        // Simulate a change after Work's initial checks and before the real write.
        if (['revision', 'submit', 'review'].includes(scenario))
          database.run('UPDATE tasks SET revision=revision+1 WHERE id=?', task.body.id);
        if (['role', 'edit'].includes(scenario))
          database.run("UPDATE users SET access_role='staff' WHERE id=?", userId);
        if (scenario === 'status')
          database.run("UPDATE users SET status='deleted' WHERE id=?", userId);
        if (scenario === 'expiry')
          database.run(
            "UPDATE assistant_work_proposals SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
            plan.done.proposal.id,
          );
        if (scenario === 'delete')
          database.run('DELETE FROM assistant_conversations WHERE id=?', conversationId);
        return originalRoutes(request);
      },
    });
    const beforeTasks = database.get('SELECT COUNT(*) AS n FROM tasks').n;
    const beforeClaims = database.get('SELECT COUNT(*) AS n FROM claims').n;
    const beforeSubmissions = database.get('SELECT COUNT(*) AS n FROM submissions').n;
    const beforeReviews = database.get('SELECT COUNT(*) AS n FROM reviews').n;
    await assert.rejects(
      routes.route({
        path: `/api/assistant/work/proposals/${plan.done.proposal.id}/confirm`,
        method: 'POST',
        req: workRequest(),
        user,
      }),
      (error) => [403, 409].includes(error.status),
    );
    assert.equal(database.get('SELECT COUNT(*) AS n FROM tasks').n, beforeTasks);
    assert.equal(database.get('SELECT COUNT(*) AS n FROM claims').n, beforeClaims);
    assert.equal(database.get('SELECT COUNT(*) AS n FROM submissions').n, beforeSubmissions);
    assert.equal(database.get('SELECT COUNT(*) AS n FROM reviews').n, beforeReviews);
    assert.equal(
      database.get('SELECT description FROM tasks WHERE id=?', task.body.id).description,
      '不能执行旧方案',
    );
    database.run("UPDATE users SET access_role='minister',status='approved' WHERE id='minister'");
  }
});

test('Work 停止生成或删除对话后不保存消息，清除已生成的草稿文件', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login('member-b');
  for (const scenario of ['stop', 'delete']) {
    let cancellationTriggered = false;
    const conversationId = await f.conversation(cookie);
    const res = new EventEmitter();
    res.setHeader = () => {};
    res.write = () => {};
    res.end = () => {
      res.writableEnded = true;
    };
    const { database, attachmentService } = isolatedWorkRoutes(f);
    const { routes } = isolatedWorkRoutes(f, {
      providerFor: () => ({
        model: 'test',
        personal: false,
        endpoint: 'local-test',
        apiKey: 'test',
        source: 'shared',
      }),
      browserFor: () => null,
      rateLimit: () => {},
      acquireInflight: () => {},
      releaseInflight: () => {},
      reserveSharedBudget: () => 0,
      releaseSharedBudget: () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    kind: 'document',
                    data: {
                      documentType: 'news',
                      title: '取消的草稿',
                      lead: '导语。',
                      sections: [{ paragraphs: ['正文。'] }],
                      images: [],
                    },
                  }),
                },
              },
            ],
          }),
        ),
      attachmentService: {
        ...attachmentService,
        stageStoredAttachments: async (...args) => {
          const files = await attachmentService.stageStoredAttachments(...args);
          cancellationTriggered = true;
          if (scenario === 'stop') res.emit('close');
          else database.run('DELETE FROM assistant_conversations WHERE id=?', conversationId);
          return files;
        },
      },
      requestTimeoutMs: 10000,
    });
    const result = await routes.route({
      path: '/api/assistant/work/plan',
      method: 'POST',
      req: workRequest({ question: '写一篇新闻稿', conversationId }),
      res,
      user: database.get("SELECT * FROM users WHERE id='member-b'"),
    });
    assert.equal(result.__handled, true);
    assert.equal(cancellationTriggered, true, '应完成文稿导出后再触发取消，避免提前失败造成误通过');
    assert.equal(
      database.get(
        'SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id=?',
        conversationId,
      ).n,
      0,
    );
    assert.equal(database.get('SELECT COUNT(*) AS n FROM attachments').n, 0);
    assert.deepEqual(
      (await readdir(join(f.uploadRoot, 'uploads'))).filter((name) => name !== '.pending'),
      [],
    );
  }
});

test('Work 模式可经账号本机直连规划，服务器不代发模型请求', async (t) => {
  let outbound = 0;
  const app = createApp({
    demo: true,
    database: ':memory:',
    assistantCredentialKey: 'work-browser-credential-key-at-least-32-chars',
    llmFetch: async () => {
      outbound++;
      throw Error('服务端不应请求模型');
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + '/api/web/demo', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'member-b' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
  const settings = await fetch(base + '/api/assistant/settings', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      transport: 'browser',
      apiKey: 'fixture-key',
      baseUrl: 'https://api.llm.ustc.edu.cn/v1',
      model: 'fixture-model',
    }),
  });
  assert.equal(settings.status, 200);
  const conversation = await fetch(base + '/api/assistant/conversations', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode: 'work' }),
  }).then((response) => response.json());
  const revision = app.db.prepare('SELECT revision FROM assistant_browser_settings').get().revision;
  const response = await fetch(base + '/api/assistant/work/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      question: '帮我接取任务',
      conversationId: conversation.conversation.id,
      transport: 'browser',
      browserRevision: revision,
    }),
  });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += new TextDecoder().decode(chunk);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const event = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      events.push(event);
      if (event.type === 'browser-provider-request') {
        assert.match(event.payload.messages[0].content, /work 模式/);
        assert.equal(event.payload.model, 'fixture-model');
        const relay = await fetch(base + '/api/assistant/browser-response/' + event.requestId, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sequence: 0,
            status: 200,
            contentType: 'application/json',
            chunk: JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      kind: 'ask',
                      message: '请说明想接取哪个岗位。',
                    }),
                  },
                },
              ],
            }),
            done: true,
          }),
        });
        assert.equal(relay.status, 200);
      }
    }
  }
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).answer, '请说明想接取哪个岗位。');
  assert.equal(outbound, 0);
});

test('Work 无效或过大的超时配置不会立即中止普通请求', async (t) => {
  for (const llmTimeoutMs of [NaN, Infinity, 0, -1, 2 ** 32]) {
    await t.test(String(llmTimeoutMs), async (t) => {
      const f = await fixture(t, {
        llmTimeoutMs,
        llmFetch: async (_url, options) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          assert.equal(options.signal.aborted, false);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({ kind: 'ask', message: '请说明需要执行的工作。' }),
                  },
                },
              ],
            }),
          );
        },
      });
      const user = await f.login('member-b');
      const conversationId = await f.conversation(user);
      const result = await f.plan(user, conversationId, {});
      assert.ok(result.done, JSON.stringify(result));
      assert.equal(result.error, undefined);
    });
  }
});
