import { approvedMember } from './helpers/approved-member.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../server/app.mjs';
import { unzip } from '../server/archive.mjs';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_JSON_UPLOAD_BYTES,
  MAX_MULTIPART_UPLOAD_BYTES,
  createAttachmentService,
} from '../server/attachments.mjs';
import { multipart } from '../server/http-body.mjs';

const setupCode = 'setup-code-at-least-16';
const inviteCode = 'invite-code-at-least-16';
const admin = { name: '部长', username: 'minister', password: 'A-secure-password-1', setupCode };
const png =
  'data:image/png;base64,' + Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-attachment-test-'));
  const app = createApp({ setupCode, inviteCode, uploadDir: join(dir, 'uploads') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, data, cookie = '', method = data === undefined ? 'GET' : 'POST') {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      response,
      status: response.status,
      body: response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : await response.arrayBuffer(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  async function requestMultipart(path, data, cookie = '', method = 'POST') {
    const response = await fetch(base + path, {
      method,
      headers: cookie ? { Cookie: cookie } : {},
      body: data,
    });
    return {
      response,
      status: response.status,
      body: response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : await response.arrayBuffer(),
    };
  }
  return { app, base, dir, request, requestMultipart };
}

test('5 个 10 MiB 附件的 JSON 兼容请求和 multipart 请求都有足够容量', () => {
  const base64Bytes = MAX_ATTACHMENT_COUNT * Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
  assert(MAX_JSON_UPLOAD_BYTES > base64Bytes + 64 * 1024);
  assert(MAX_MULTIPART_UPLOAD_BYTES > MAX_ATTACHMENT_COUNT * MAX_ATTACHMENT_BYTES);
});

test('流式 multipart 可接收恰好 5 个 10 MiB 附件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-multipart-capacity-test-'));
  const boundary = '----ustc-publicity-capacity-boundary';
  const file = Buffer.alloc(MAX_ATTACHMENT_BYTES);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(file);
  function* parts() {
    for (let index = 0; index < MAX_ATTACHMENT_COUNT; index++) {
      yield Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="capacity-${index}.png"\r\nContent-Type: image/png\r\n\r\n`,
      );
      yield file;
      yield Buffer.from('\r\n');
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  }
  const request = Readable.from(parts());
  request.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  try {
    const parsed = await multipart(request, {
      uploadDir: join(dir, 'uploads'),
      maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    assert.equal(parsed.files.length, MAX_ATTACHMENT_COUNT);
    assert(parsed.files.every((item) => item.size === MAX_ATTACHMENT_BYTES));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('附件元数据关联失败时会清理已经写入的文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-attachment-cleanup-test-'));
  const uploadDir = join(dir, 'uploads');
  mkdirSync(uploadDir);
  const attachments = createAttachmentService({
    uploadDir,
    run() {
      throw Error('模拟数据库写入失败');
    },
  });
  try {
    await assert.rejects(
      () =>
        attachments.withStoredAttachments(
          [{ name: 'preview.png', type: 'image/png', data: png }],
          { id: 'member-1' },
          (stored) => attachments.persist(stored),
        ),
      /模拟数据库写入失败/,
    );
    assert.deepEqual(await readdir(uploadDir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('成果待审核时私有，验收通过后全体已审核成员可读取说明、链接和附件', async (t) => {
  const f = await fixture(t);
  const a = await f.request('/api/web/setup', admin);
  const m = await approvedMember(f.request, a.cookie);
  const other = await approvedMember(f.request, a.cookie, {
    studentId: 'PB25331947',
    name: '另一位同学',
  });
  const task = await f.request(
    '/api/tasks',
    {
      title: '附件提交测试',
      description: '同时提交说明和附件',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '设计', capacity: 1, hours: 2 }],
    },
    a.cookie,
  );
  assert.equal(task.status, 200);
  const detail = await f.request('/api/tasks/' + task.body.id, undefined, m.cookie);
  const claim = await f.request('/api/slots/' + detail.body.slots[0].id + '/claim', {}, m.cookie);
  assert.equal(claim.status, 200);
  const submitted = await f.request(
    '/api/claims/' + claim.body.id + '/submit',
    {
      note: '文字说明与预览图一起提交',
      link: 'https://example.test/public-outcome',
      hours: 2,
      attachments: [{ name: 'preview.png', type: 'image/png', data: png }],
    },
    m.cookie,
  );
  assert.equal(submitted.status, 200);
  const memberDetail = await f.request('/api/tasks/' + task.body.id, undefined, m.cookie);
  const submission = memberDetail.body.slots[0].claims[0].submissions[0];
  assert.equal(submission.note, '文字说明与预览图一起提交');
  assert.equal(submission.link, 'https://example.test/public-outcome');
  assert.equal(submission.attachments.length, 1);
  assert.equal(
    (await f.request('/api/attachments/' + submission.attachments[0].id, undefined, m.cookie))
      .status,
    200,
  );
  const attachment = await f.request('/api/attachments/' + submission.attachments[0].id);
  assert.equal(attachment.status, 401);
  const adminAttachment = await f.request(
    '/api/attachments/' + submission.attachments[0].id,
    undefined,
    a.cookie,
  );
  assert.equal(adminAttachment.status, 200);
  assert.equal(adminAttachment.response.headers.get('content-type'), 'image/png');
  assert.equal(
    Buffer.from(adminAttachment.body)
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    true,
  );
  assert.equal(
    (await f.request('/api/attachments/' + submission.attachments[0].id, undefined, other.cookie))
      .status,
    403,
  );
  assert.equal(
    (await f.request('/api/tasks/' + task.body.id, undefined, other.cookie)).body.slots[0].claims[0]
      .submissions.length,
    0,
  );
  assert.equal(
    (
      await f.request(
        '/api/claims/' + claim.body.id + '/review',
        { decision: 'approved', submissionId: submission.id },
        a.cookie,
      )
    ).status,
    200,
  );
  const publicSubmission = (await f.request('/api/tasks/' + task.body.id, undefined, other.cookie))
    .body.slots[0].claims[0].submissions[0];
  assert.equal(publicSubmission.note, '文字说明与预览图一起提交');
  assert.equal(publicSubmission.link, 'https://example.test/public-outcome');
  assert.equal(publicSubmission.attachments[0].id, submission.attachments[0].id);
  assert.equal(
    (await f.request('/api/attachments/' + submission.attachments[0].id, undefined, other.cookie))
      .status,
    200,
  );
  const backup = await f.request('/api/admin/backups/latest', undefined, a.cookie);
  assert.equal(backup.status, 200);
  assert.equal(backup.response.headers.get('content-type'), 'application/zip');
  assert.match(backup.response.headers.get('content-disposition'), /\.zip/);
  const backupFiles = unzip(Buffer.from(backup.body));
  const manifest = JSON.parse(backupFiles.get('manifest.json').toString('utf8'));
  assert.equal(manifest.format, 'ustc-publicity-backup-v1');
  assert.equal(manifest.attachments.length, 1);
  assert.equal(
    backupFiles.get(manifest.attachments[0].file).equals(Buffer.from(png.split(',')[1], 'base64')),
    true,
  );
  assert.equal((await f.request('/api/admin/backups/latest', undefined, m.cookie)).status, 403);
  assert.equal(
    (await f.request('/api/claims/' + claim.body.id + '/submit', { hours: 2 }, m.cookie)).status,
    409,
  );
});

test('任务、成果和工作资料都允许 PPTX/XLSX 附件', async (t) => {
  const f = await fixture(t),
    a = await f.request('/api/web/setup', admin),
    m = await approvedMember(f.request, a.cookie, { studentId: 'PB25331950' }),
    pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pptx = {
      name: 'slides.pptx',
      type: pptxMime,
      data:
        'data:' +
        pptxMime +
        ';base64,' +
        Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]).toString('base64'),
    },
    xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xlsx = {
      name: 'table.xlsx',
      type: xlsxMime,
      data: Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]).toString('base64'),
    };
  const task = await f.request(
    '/api/tasks',
    {
      title: '任务附件类型限制',
      description: 'PPTX 作为任务附件',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '资料', capacity: 1, hours: 1 }],
      attachments: [pptx],
    },
    a.cookie,
  );
  assert.equal(task.status, 200);
  const detail = await f.request('/api/tasks/' + task.body.id, undefined, m.cookie);
  assert.equal(detail.body.attachments[0].original_name, 'slides.pptx');
  const claim = await f.request('/api/slots/' + detail.body.slots[0].id + '/claim', {}, m.cookie);
  assert.equal(claim.status, 200);
  const submitted = await f.request(
    '/api/claims/' + claim.body.id + '/submit',
    { note: '附带 XLSX', hours: 1, attachments: [xlsx] },
    m.cookie,
  );
  assert.equal(submitted.status, 200);
  const material = await f.request(
    '/api/materials',
    {
      category: 'example',
      title: '汇报模板',
      description: '',
      link: '',
      attachments: [pptx, xlsx],
    },
    a.cookie,
  );
  assert.equal(material.status, 200);
});

test('附件预览参数对图片和 PDF 内联显示，权限与下载一致', async (t) => {
  const f = await fixture(t),
    a = await f.request('/api/web/setup', admin),
    m = await approvedMember(f.request, a.cookie, { studentId: 'PB25331948' }),
    other = await approvedMember(f.request, a.cookie, {
      studentId: 'PB25331949',
      name: '预览旁观者',
    }),
    docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const task = await f.request(
    '/api/tasks',
    {
      title: '附件预览测试',
      description: '图片与 PDF 可内联预览，DOCX 仍下载',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '截图', capacity: 1, hours: 1 }],
    },
    a.cookie,
  );
  assert.equal(task.status, 200);
  const detail = await f.request('/api/tasks/' + task.body.id, undefined, m.cookie);
  const claim = await f.request('/api/slots/' + detail.body.slots[0].id + '/claim', {}, m.cookie);
  assert.equal(claim.status, 200);
  const submitted = await f.request(
    '/api/claims/' + claim.body.id + '/submit',
    {
      note: '图片与文档各一份',
      hours: 1,
      attachments: [
        { name: 'shot.png', type: 'image/png', data: png },
        {
          name: 'brief.docx',
          type: docxMime,
          data:
            'data:' +
            docxMime +
            ';base64,' +
            Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]).toString('base64'),
        },
      ],
    },
    m.cookie,
  );
  assert.equal(submitted.status, 200);
  const attachments = (await f.request('/api/tasks/' + task.body.id, undefined, m.cookie)).body
    .slots[0].claims[0].submissions[0].attachments;
  const image = attachments.find((attachment) => attachment.mime === 'image/png'),
    document = attachments.find((attachment) => attachment.mime === docxMime);
  const inline = await f.request(
    '/api/attachments/' + image.id + '?preview=1',
    undefined,
    m.cookie,
  );
  assert.equal(inline.status, 200);
  assert.match(inline.response.headers.get('content-disposition'), /^inline;/);
  const download = await f.request('/api/attachments/' + image.id, undefined, m.cookie);
  assert.match(download.response.headers.get('content-disposition'), /^attachment;/);
  const docxPreview = await f.request(
    '/api/attachments/' + document.id + '?preview=1',
    undefined,
    m.cookie,
  );
  assert.match(docxPreview.response.headers.get('content-disposition'), /^attachment;/);
  assert.equal(
    (await f.request('/api/attachments/' + image.id + '?preview=1', undefined, other.cookie))
      .status,
    403,
  );
});

test('浏览器 multipart 上传可提交成果和工作资料，不再编码为 Base64 JSON', async (t) => {
  const f = await fixture(t);
  const minister = await f.request('/api/web/setup', admin);
  const member = await approvedMember(f.request, minister.cookie);
  const task = await f.request(
    '/api/tasks',
    {
      title: '流式上传测试',
      description: '通过 multipart 提交文件。',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '设计', capacity: 1, hours: 2 }],
    },
    minister.cookie,
  );
  const detail = await f.request('/api/tasks/' + task.body.id, undefined, member.cookie);
  const claim = await f.request(
    '/api/slots/' + detail.body.slots[0].id + '/claim',
    {},
    member.cookie,
  );
  const image = new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], {
    type: 'image/png',
  });
  const submission = new FormData();
  submission.set('note', 'multipart 成果');
  submission.set('hours', '2');
  submission.append('attachments', image, 'multipart-preview.png');
  const submitted = await f.requestMultipart(
    '/api/claims/' + claim.body.id + '/submit',
    submission,
    member.cookie,
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const material = new FormData();
  material.set('category', 'example');
  material.set('title', 'multipart 示例资料');
  material.append('attachments', image, 'multipart-guide.png');
  assert.equal((await f.requestMultipart('/api/materials', material, minister.cookie)).status, 200);
  const stored = await f.request('/api/tasks/' + task.body.id, undefined, member.cookie);
  assert.equal(stored.body.slots[0].claims[0].submissions[0].attachments.length, 1);
  const materials = await f.request('/api/materials', undefined, member.cookie);
  assert.equal(materials.body[0].attachments.length, 1);
});

test('任务可发布、编辑、复制和下载附件，共享文件不会被提前删除并进入备份', async (t) => {
  const f = await fixture(t);
  const minister = await f.request('/api/web/setup', admin);
  const member = await approvedMember(f.request, minister.cookie);
  const image = new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])], {
    type: 'image/png',
  });
  const createForm = new FormData();
  createForm.set('title', '带附件的任务');
  createForm.set('description', '发布时直接提供任务附件。');
  createForm.set('deadline', new Date(Date.now() + 86400000).toISOString());
  createForm.set('slots', JSON.stringify([{ name: '设计', capacity: 1, hours: 2 }]));
  createForm.append('attachments', image, 'brief.png');
  const created = await f.requestMultipart('/api/tasks', createForm, minister.cookie);
  assert.equal(created.status, 200, JSON.stringify(created.body));

  let detail = await f.request('/api/tasks/' + created.body.id, undefined, member.cookie);
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.body.attachments.map((attachment) => attachment.original_name),
    ['brief.png'],
  );
  const firstAttachmentId = detail.body.attachments[0].id;
  const preview = await f.request(
    '/api/attachments/' + firstAttachmentId + '?preview=1',
    undefined,
    member.cookie,
  );
  assert.equal(preview.status, 200);
  assert.match(preview.response.headers.get('content-disposition'), /^inline;/);

  const editForm = new FormData();
  editForm.set('title', '更新后的附件任务');
  editForm.set('description', detail.body.description);
  editForm.set('deadline', detail.body.deadline);
  editForm.set(
    'slots',
    JSON.stringify(
      detail.body.slots.map((slot) => ({
        id: slot.id,
        name: slot.name,
        capacity: slot.capacity,
        hours: slot.hours,
      })),
    ),
  );
  editForm.set('removeAttachments', firstAttachmentId);
  editForm.append('attachments', image, 'updated-brief.png');
  const edited = await f.requestMultipart(
    '/api/tasks/' + created.body.id,
    editForm,
    minister.cookie,
    'PUT',
  );
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(
    (await f.request('/api/attachments/' + firstAttachmentId, undefined, member.cookie)).status,
    404,
  );
  detail = await f.request('/api/tasks/' + created.body.id, undefined, minister.cookie);
  assert.deepEqual(
    detail.body.attachments.map((attachment) => attachment.original_name),
    ['updated-brief.png'],
  );
  const sharedAttachmentId = detail.body.attachments[0].id;

  const copied = await f.request(
    '/api/tasks',
    {
      title: '复制的附件任务',
      description: detail.body.description,
      deadline: new Date(Date.now() + 2 * 86400000).toISOString(),
      slots: [{ name: '设计', capacity: 1, hours: 2 }],
      sourceTaskId: created.body.id,
      reuseAttachments: [sharedAttachmentId],
    },
    minister.cookie,
  );
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  const copiedDetail = await f.request('/api/tasks/' + copied.body.id, undefined, member.cookie);
  assert.equal(copiedDetail.body.attachments[0].id, sharedAttachmentId);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);
  const overflow = await f.request(
    '/api/tasks',
    {
      title: '附件数量超限',
      description: '复用一个附件后不能再上传五个。',
      deadline: new Date(Date.now() + 2 * 86400000).toISOString(),
      slots: [{ name: '设计', capacity: 1, hours: 2 }],
      sourceTaskId: created.body.id,
      reuseAttachments: [sharedAttachmentId],
      attachments: Array.from({ length: 5 }, (_, index) => ({
        name: `overflow-${index}.png`,
        type: 'image/png',
        data: png,
      })),
    },
    minister.cookie,
  );
  assert.equal(overflow.status, 400);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);

  const removeFromOriginal = await f.request(
    '/api/tasks/' + created.body.id,
    {
      title: detail.body.title,
      description: detail.body.description,
      deadline: detail.body.deadline,
      reference: detail.body.reference,
      slots: detail.body.slots.map((slot) => ({
        id: slot.id,
        name: slot.name,
        capacity: slot.capacity,
        hours: slot.hours,
      })),
      removeAttachments: [sharedAttachmentId],
    },
    minister.cookie,
    'PUT',
  );
  assert.equal(removeFromOriginal.status, 200, JSON.stringify(removeFromOriginal.body));
  assert.equal(
    (await f.request('/api/tasks/' + created.body.id, undefined, member.cookie)).body.attachments
      .length,
    0,
  );
  assert.equal(
    (await f.request('/api/attachments/' + sharedAttachmentId, undefined, member.cookie)).status,
    200,
  );

  assert.equal(
    (
      await f.request(
        '/api/tasks/' + copied.body.id + '/withdraw',
        { reason: '验证撤回后附件仍可读取' },
        minister.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (await f.request('/api/attachments/' + sharedAttachmentId, undefined, member.cookie)).status,
    200,
  );
  const backup = await f.request('/api/admin/backups/latest', undefined, minister.cookie);
  assert.equal(backup.status, 200);
  const backupFiles = unzip(Buffer.from(backup.body));
  const manifest = JSON.parse(backupFiles.get('manifest.json').toString('utf8'));
  assert.equal(manifest.attachments.length, 1);
  assert.equal(manifest.attachments[0].originalName, 'updated-brief.png');
});

test('工作资料由部长维护，已审核成员可读取链接和附件', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/materials')).status, 401);
  const minister = await f.request('/api/web/setup', admin);
  const member = await approvedMember(f.request, minister.cookie);
  assert.equal((await f.request('/api/materials', undefined, member.cookie)).status, 200);
  assert.equal(
    (
      await f.request(
        '/api/materials',
        {
          category: 'requirement',
          title: '推送排版规范',
          description: '请先阅读规范，再提交设计稿。',
          attachments: [{ name: 'layout-example.png', type: 'image/png', data: png }],
        },
        member.cookie,
      )
    ).status,
    403,
  );
  const created = await f.request(
    '/api/materials',
    {
      category: 'requirement',
      title: '推送排版规范',
      description: '请先阅读规范，再提交设计稿。',
      attachments: [{ name: 'layout-example.png', type: 'image/png', data: png }],
    },
    minister.cookie,
  );
  assert.equal(created.status, 200);
  let materials = await f.request('/api/materials', undefined, member.cookie);
  assert.equal(materials.status, 200);
  assert.equal(materials.body.length, 1);
  assert.equal(materials.body[0].category, 'requirement');
  assert.equal(materials.body[0].attachments.length, 1);
  const attachmentId = materials.body[0].attachments[0].id;
  assert.equal(
    (await f.request('/api/attachments/' + attachmentId, undefined, member.cookie)).status,
    200,
  );
  const update = {
    category: 'example',
    title: '优秀排版示例',
    description: '参考优秀成稿的层级与配图。',
    link: 'https://example.com/layout-guide',
    removeAttachments: [attachmentId],
  };
  assert.equal(
    (await f.request('/api/materials/' + created.body.id, update, member.cookie, 'PUT')).status,
    403,
  );
  assert.equal(
    (await f.request('/api/materials/' + created.body.id, update, minister.cookie, 'PUT')).status,
    200,
  );
  materials = await f.request('/api/materials', undefined, member.cookie);
  assert.equal(materials.body[0].category, 'example');
  assert.equal(materials.body[0].link, update.link);
  assert.equal(materials.body[0].attachments.length, 0);
  assert.equal(
    (await f.request('/api/attachments/' + attachmentId, undefined, member.cookie)).status,
    404,
  );
  assert.equal(
    (await f.request('/api/materials/' + created.body.id, {}, member.cookie, 'DELETE')).status,
    403,
  );
  assert.equal(
    (await f.request('/api/materials/' + created.body.id, {}, minister.cookie, 'DELETE')).status,
    200,
  );
  assert.equal((await f.request('/api/materials', undefined, member.cookie)).body.length, 0);
});

test('编辑工作资料时移除非末尾附件并追加新附件不冲突，multipart 移除单个附件可用', async (t) => {
  const f = await fixture(t);
  const minister = await f.request('/api/web/setup', admin);
  const created = await f.request(
    '/api/materials',
    {
      category: 'requirement',
      title: '两份附件的资料',
      attachments: [
        { name: 'first.png', type: 'image/png', data: png },
        { name: 'second.png', type: 'image/png', data: png },
      ],
    },
    minister.cookie,
  );
  assert.equal(created.status, 200);
  let materials = await f.request('/api/materials', undefined, minister.cookie);
  const material = materials.body.find((item) => item.id === created.body.id);
  assert.deepEqual(
    material.attachments.map((attachment) => attachment.original_name),
    ['first.png', 'second.png'],
  );
  const update = await f.request(
    '/api/materials/' + material.id,
    {
      category: 'requirement',
      title: '两份附件的资料',
      removeAttachments: [material.attachments[0].id],
      attachments: [{ name: 'third.png', type: 'image/png', data: png }],
    },
    minister.cookie,
    'PUT',
  );
  assert.equal(update.status, 200, JSON.stringify(update.body));
  materials = await f.request('/api/materials', undefined, minister.cookie);
  assert.deepEqual(
    materials.body[0].attachments.map((attachment) => attachment.original_name),
    ['second.png', 'third.png'],
  );
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const form = new FormData();
  form.set('category', 'requirement');
  form.set('title', '两份附件的资料');
  form.set('removeAttachments', materials.body[0].attachments[0].id);
  form.append('attachments', new File([pngBytes], 'fourth.png', { type: 'image/png' }));
  const updatedMultipart = await f.requestMultipart(
    '/api/materials/' + material.id,
    form,
    minister.cookie,
    'PUT',
  );
  assert.equal(updatedMultipart.status, 200, JSON.stringify(updatedMultipart.body));
  materials = await f.request('/api/materials', undefined, minister.cookie);
  assert.deepEqual(
    materials.body[0].attachments.map((attachment) => attachment.original_name),
    ['third.png', 'fourth.png'],
  );
});

test('编辑工作资料不能重复移除附件，也不能删光没有链接的资料', async (t) => {
  const f = await fixture(t);
  const minister = await f.request('/api/web/setup', admin);
  const created = await f.request(
    '/api/materials',
    {
      category: 'requirement',
      title: '并发编辑回归',
      attachments: [
        { name: 'first.png', type: 'image/png', data: png },
        { name: 'second.png', type: 'image/png', data: png },
      ],
    },
    minister.cookie,
  );
  assert.equal(created.status, 200);
  const materials = await f.request('/api/materials', undefined, minister.cookie);
  const material = materials.body.find((item) => item.id === created.body.id);
  const [firstId, secondId] = material.attachments.map((attachment) => attachment.id);
  // 没有链接的资料不能一次删除全部附件。
  assert.equal(
    (
      await f.request(
        '/api/materials/' + material.id,
        {
          category: 'requirement',
          title: '并发编辑回归',
          removeAttachments: [firstId, secondId],
        },
        minister.cookie,
        'PUT',
      )
    ).status,
    400,
  );
  const removed = await f.request(
    '/api/materials/' + material.id,
    { category: 'requirement', title: '并发编辑回归', removeAttachments: [firstId] },
    minister.cookie,
    'PUT',
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  // 同一附件已被移除后，滞后的并发请求必须被拒绝，不能留下没有任何内容的资料。
  assert.equal(
    (
      await f.request(
        '/api/materials/' + material.id,
        { category: 'requirement', title: '并发编辑回归', removeAttachments: [firstId] },
        minister.cookie,
        'PUT',
      )
    ).status,
    400,
  );
  const after = await f.request('/api/materials', undefined, minister.cookie);
  assert.deepEqual(
    after.body[0].attachments.map((attachment) => attachment.original_name),
    ['second.png'],
  );
});

test('已删除的附件不影响备份，文件真实丢失时备份拒绝生成', async (t) => {
  const f = await fixture(t);
  const minister = await f.request('/api/web/setup', admin);
  const created = await f.request(
    '/api/materials',
    {
      category: 'example',
      title: '备份回归',
      attachments: [{ name: 'backup-a.png', type: 'image/png', data: png }],
    },
    minister.cookie,
  );
  assert.equal(created.status, 200);
  assert.equal(
    (await f.request('/api/materials/' + created.body.id, {}, minister.cookie, 'DELETE')).status,
    200,
  );
  const backup = await f.request('/api/admin/backups/latest', undefined, minister.cookie);
  assert.equal(backup.status, 200);
  const manifest = JSON.parse(
    unzip(Buffer.from(backup.body)).get('manifest.json').toString('utf8'),
  );
  assert.equal(manifest.attachments.length, 0);
  // 数据库行仍在但文件丢失是真实损坏，备份必须拒绝而不是生成缺附件的包。
  const second = await f.request(
    '/api/materials',
    {
      category: 'example',
      title: '备份回归二',
      attachments: [{ name: 'backup-b.png', type: 'image/png', data: png }],
    },
    minister.cookie,
  );
  assert.equal(second.status, 200);
  const materials = await f.request('/api/materials', undefined, minister.cookie);
  const attachmentId = materials.body.find((item) => item.id === second.body.id).attachments[0].id;
  rmSync(join(f.dir, 'uploads', attachmentId + '.png'));
  assert.equal(
    (await f.request('/api/admin/backups/latest', undefined, minister.cookie)).status,
    410,
  );
});

test('成果至少要有一种交付内容，并可按日期区间导出 Excel', async (t) => {
  const f = await fixture(t);
  const a = await f.request('/api/web/setup', admin);
  const m = await approvedMember(f.request, a.cookie);
  const task = await f.request(
    '/api/tasks',
    {
      title: '导出测试',
      description: '导出操作记录',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      slots: [{ name: '文案', capacity: 1, hours: 1 }],
    },
    a.cookie,
  );
  const detail = await f.request('/api/tasks/' + task.body.id, undefined, m.cookie);
  const claim = await f.request('/api/slots/' + detail.body.slots[0].id + '/claim', {}, m.cookie);
  assert.equal(
    (await f.request('/api/claims/' + claim.body.id + '/submit', { hours: 1 }, m.cookie)).status,
    400,
  );
  assert.equal(
    (
      await f.request(
        '/api/claims/' + claim.body.id + '/submit',
        {
          note: '伪装文件',
          hours: 1,
          attachments: [{ name: 'fake.pdf', type: 'application/pdf', data: png }],
        },
        m.cookie,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request(
        '/api/claims/' + claim.body.id + '/submit',
        { note: '只有文字也可以', hours: 1 },
        m.cookie,
      )
    ).status,
    200,
  );
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const exported = await f.request(
    `/api/exports/work-records?from=${day}&to=${day}`,
    undefined,
    a.cookie,
  );
  assert.equal(exported.status, 200);
  assert.equal(
    exported.response.headers.get('content-type'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.match(exported.response.headers.get('content-disposition'), /\.xlsx/);
  const bytes = Buffer.from(exported.body);
  assert.equal(bytes.subarray(0, 2).toString('ascii'), 'PK');
  assert(bytes.length > 500);
  assert.equal(
    (await f.request(`/api/exports/work-records?from=${day}&to=not-a-date`, undefined, m.cookie))
      .status,
    403,
  );
  assert.equal(
    (await f.request(`/api/exports/work-records?from=${day}&to=not-a-date`, undefined, a.cookie))
      .status,
    400,
  );
});
