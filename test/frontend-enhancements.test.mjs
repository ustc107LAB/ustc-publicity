import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyInvite, submitAccountForm } from '../web/actions/account-actions.js';
import { attachPastedImages } from '../web/actions/shared.js';
import { handleTaskAction, submitTaskForm } from '../web/actions/task-actions.js';
import { S } from '../web/state.js';
import { attachmentList } from '../web/ui.js';
import { beijingMonthRange } from '../web/views/team.js';

function restoreGlobal(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}

test('工作记录默认月份始终按北京时间生成', () => {
  assert.deepEqual(beijingMonthRange(new Date('2026-08-31T16:30:00.000Z')), {
    from: '2026-09-01',
    to: '2026-09-30',
  });
  assert.deepEqual(beijingMonthRange(new Date('2024-02-01T00:00:00.000Z')), {
    from: '2024-02-01',
    to: '2024-02-29',
  });
});

test('永久删除已停用账号会发送文字确认并反馈重新审核数量', async (t) => {
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  let captured;
  globalThis.fetch = async (path, options) => {
    captured = { path, options };
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, reopenedClaims: 2 }),
    };
  };
  t.after(() => restoreGlobal('fetch', previousFetch));

  const outcome = await submitAccountForm(
    'purge-user',
    { dataset: { id: 'disabled-member' } },
    { confirmation: '永久删除' },
  );
  assert.equal(captured.path, '/api/admin/users/disabled-member/purge');
  assert.equal(captured.options.method, 'POST');
  assert.deepEqual(JSON.parse(captured.options.body), { confirmation: '永久删除' });
  assert.match(outcome.message, /2 项成果需要重新审核/);
});

test('邀请码复制优先使用安全剪贴板接口', async (t) => {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    previousSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext'),
    writes = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (text) => writes.push(text) } },
  });
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
  t.after(() => {
    restoreGlobal('navigator', previousNavigator);
    restoreGlobal('isSecureContext', previousSecureContext);
  });

  assert.equal(await copyInvite('secure-invite'), 'clipboard');
  assert.deepEqual(writes, ['secure-invite']);
});

test('邀请码旧式复制未写入数据时不再误报成功，并保留手动复制选择', async (t) => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document'),
    previousSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext'),
    selected = { focused: false, selected: false, range: null },
    input = {
      value: '',
      focus() {
        selected.focused = true;
      },
      select() {
        selected.selected = true;
      },
      setSelectionRange(start, end) {
        selected.range = [start, end];
      },
    };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      execCommand: () => true,
    },
  });
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false });
  t.after(() => {
    restoreGlobal('document', previousDocument);
    restoreGlobal('isSecureContext', previousSecureContext);
  });

  await assert.rejects(
    () => copyInvite('manual-invite', input),
    /邀请码已选中；电脑请按 Ctrl\+C，手机请长按复制/,
  );
  assert.equal(input.value, 'manual-invite');
  assert.deepEqual(selected, { focused: true, selected: true, range: [0, 13] });
});

test('附件列表只在点击预览后请求原文件', () => {
  const html = attachmentList([
    {
      id: '11111111-1111-4111-8111-111111111111',
      original_name: '现场图<script>.png',
      mime: 'image/png',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      original_name: '方案.pdf',
      mime: 'application/pdf',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      original_name: '文稿.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
  ]);
  assert.doesNotMatch(html, /<(?:img|iframe|object|embed)\b/i);
  assert.doesNotMatch(html, /<script>/i);
  assert.match(html, /11111111-1111-4111-8111-111111111111\?preview=1/);
  assert.match(html, /22222222-2222-4222-8222-222222222222\?preview=1/);
  assert.doesNotMatch(html, /33333333-3333-4333-8333-333333333333\?preview=1/);
});

test('粘贴图片会与已选附件合并，并跳过不支持或超限内容', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DataTransfer');
  class DataTransferStub {
    #files = [];
    constructor() {
      this.items = { add: (file) => this.#files.push(file) };
    }
    get files() {
      return this.#files;
    }
  }
  globalThis.DataTransfer = DataTransferStub;
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'DataTransfer', previous);
    else delete globalThis.DataTransfer;
  });

  const input = { files: [new File(['old'], '已有文稿.pdf', { type: 'application/pdf' })] },
    hint = { textContent: '' },
    form = {
      querySelector(selector) {
        if (selector === 'input[type="file"]') return input;
        if (selector === '.attach-hint') return hint;
        return null;
      },
    },
    pasted = new File(['image'], 'clipboard', { type: 'image/png' }),
    clipboard = {
      items: [
        { kind: 'file', type: 'image/png', getAsFile: () => pasted },
        {
          kind: 'file',
          type: 'image/jpeg',
          getAsFile: () => ({ name: 'too-large.jpg', size: 10 * 1024 * 1024 + 1 }),
        },
        {
          kind: 'file',
          type: 'application/pdf',
          getAsFile: () => new File(['ignored'], 'ignored.pdf', { type: 'application/pdf' }),
        },
      ],
    };

  assert.equal(attachPastedImages(form, clipboard), true);
  assert.equal(input.files.length, 2);
  assert.equal(input.files[0].name, '已有文稿.pdf');
  assert.equal(input.files[1].name, '粘贴图片-1.png');
  assert.equal(input.files[1].type, 'image/png');
  assert.match(hint.textContent, /已选择 2 个附件/);
  assert.match(hint.textContent, /1 个图片未加入/);
});

test('发布任务时浏览器把岗位和附件组成 multipart 请求', async (t) => {
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
    attachmentId = '11111111-1111-4111-8111-111111111111',
    sourceTaskId = '22222222-2222-4222-8222-222222222222',
    file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'brief.png', {
      type: 'image/png',
    });
  let captured;
  globalThis.fetch = async (path, options) => {
    captured = { path, options };
    return { ok: true, status: 200, json: async () => ({ id: 'new-task' }) };
  };
  t.after(() => restoreGlobal('fetch', previousFetch));
  const slot = {
      querySelector(selector) {
        return {
          '[name="slotId"]': null,
          '[name="slotName"]': { value: '设计' },
          '[name="capacity"]': { value: '2' },
          '[name="hours"]': { value: '3.5' },
        }[selector];
      },
    },
    form = {
      dataset: {},
      querySelectorAll(selector) {
        if (selector === '.slot-form') return [slot];
        if (selector === '[name="reuseAttachments"]:checked') return [{ value: attachmentId }];
        return [];
      },
      querySelector(selector) {
        if (selector === 'input[type="file"]') return { files: [file] };
      },
    };
  const result = await submitTaskForm('create', form, {
    title: '附件任务',
    description: '任务要求',
    deadline: '2030-01-02T12:30',
    sourceTaskId,
  });
  assert.equal(result.result.id, 'new-task');
  assert.equal(captured.path, '/api/tasks');
  assert.equal(captured.options.method, 'POST');
  assert.match(captured.options.headers['Idempotency-Key'], /^[a-f0-9-]{36}$/);
  assert(captured.options.body instanceof FormData);
  assert.equal(captured.options.body.get('sourceTaskId'), sourceTaskId);
  assert.equal(captured.options.body.get('reuseAttachments'), attachmentId);
  assert.equal(captured.options.body.get('attachments').name, 'brief.png');
  assert.deepEqual(JSON.parse(captured.options.body.get('slots')), [
    { name: '设计', capacity: 2, hours: 3.5 },
  ]);
});

test('复制任务预填任务字段、岗位和附件，但不带入历史记录', async (t) => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document'),
    previousDetail = S.detail,
    dialog = {
      className: '',
      innerHTML: '',
      open: false,
      showModal() {
        this.open = true;
      },
    };
  globalThis.document = {
    querySelector(selector) {
      assert.equal(selector, '#dialog');
      return dialog;
    },
  };
  S.detail = {
    id: 'source-task',
    title: '<周期任务>',
    description: '说明 <script>bad()</script>',
    reference: 'https://example.com/reference?a=1&b=2',
    deadline: '2020-01-01T00:00:00.000Z',
    slots: [
      {
        id: 'old-slot-1',
        name: '文案',
        capacity: 2,
        hours: 3,
        claims: [{ id: 'old-claim', name: '不应复制的成员' }],
      },
      { id: 'old-slot-2', name: '摄影', capacity: 1, hours: 4, claims: [] },
    ],
    attachments: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        original_name: '需求<script>.pdf',
        mime: 'application/pdf',
      },
    ],
    events: [{ detail: '不应复制的工作记录' }],
  };
  t.after(() => {
    S.detail = previousDetail;
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
  });

  assert.equal(await handleTaskAction('copy-task', { dataset: {} }), true);
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /复制任务并发布/);
  assert.match(dialog.innerHTML, /&lt;周期任务&gt;/);
  assert.match(dialog.innerHTML, /文案/);
  assert.match(dialog.innerHTML, /摄影/);
  assert.equal((dialog.innerHTML.match(/class="slot-form"/g) || []).length, 2);
  assert.doesNotMatch(dialog.innerHTML, /name="slotId"/);
  assert.match(dialog.innerHTML, /name="sourceTaskId"/);
  assert.match(dialog.innerHTML, /name="reuseAttachments"/);
  assert.match(dialog.innerHTML, /随新任务复用/);
  assert.match(dialog.innerHTML, /需求&lt;script&gt;\.pdf/);
  assert.match(dialog.innerHTML, /name="attachments"/);
  assert.doesNotMatch(dialog.innerHTML, /不应复制的成员/);
  assert.doesNotMatch(dialog.innerHTML, /不应复制的工作记录/);
  assert.doesNotMatch(dialog.innerHTML, /2020-01-01/);
  assert.doesNotMatch(dialog.innerHTML, /<script>/i);
});
