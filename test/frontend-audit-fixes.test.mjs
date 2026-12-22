import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { S } from '../web/state.js';
import { assistantState, questionDrafts } from '../web/assistant-state.js';
import { renderAuth } from '../web/views/auth.js';
import { submitTaskForm, handleTaskAction, continueReview } from '../web/actions/task-actions.js';
import { handleNavigationAction } from '../web/actions/navigation-actions.js';
import { renderTaskDiscussion } from '../web/views/detail-markup.js';
import { renderCards } from '../web/views/tasks.js';
import { handleAssistantAction } from '../web/actions/assistant-actions.js';
import { taskInput } from '../server/tasks/input.mjs';

function installGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
}

function saveState(t) {
  const snapshot = { ...S };
  t.after(() => Object.assign(S, snapshot));
}

function eventDocument(nodes = {}) {
  const listeners = new Map();
  const document = {
    querySelector(selector) {
      return Object.hasOwn(nodes, selector) ? nodes[selector] : null;
    },
    querySelectorAll() {
      return [];
    },
    getElementById(id) {
      return Object.hasOwn(nodes, '#' + id) ? nodes['#' + id] : null;
    },
    addEventListener(type, handler) {
      const list = listeners.get(type) || [];
      list.push(handler);
      listeners.set(type, list);
    },
    removeEventListener() {},
  };
  const emit = (type, event) => {
    let result;
    for (const handler of listeners.get(type) || []) result = handler(event);
    return result;
  };
  return { document, listeners, emit };
}

// web/actions.js evaluates notification-polling.js, which registers a document
// listener at module load; import it only after the DOM stub is installed.
async function loadRegisterEvents() {
  const { registerEvents } = await import('../web/actions.js');
  return registerEvents;
}

test('首次设置完成后登录页不再渲染创建部长表单', (t) => {
  saveState(t);
  const app = { innerHTML: '' };
  installGlobals(t, {
    document: { querySelector: (selector) => (selector === '#app' ? app : null) },
  });

  S.config = { ...S.config, demo: false, setupRequired: false };
  S.auth = 'setup';
  renderAuth();
  assert.match(app.innerHTML, /name="username"/);
  assert.match(app.innerHTML, /data-mode="login"/);
  assert.doesNotMatch(app.innerHTML, /name="setupCode"/);
  assert.doesNotMatch(app.innerHTML, /创建部长账号/);
  assert.equal(S.auth, 'login');

  S.config = { ...S.config, demo: false, setupRequired: true };
  S.auth = 'setup';
  renderAuth();
  assert.match(app.innerHTML, /name="setupCode"/);
  assert.match(app.innerHTML, /data-mode="setup"/);
  assert.match(app.innerHTML, /创建部长账号/);

  S.auth = 'login';
  renderAuth();
  assert.match(app.innerHTML, /name="username"/);
  assert.doesNotMatch(app.innerHTML, /name="setupCode"/);

  S.config = { ...S.config, setupRequired: false };
  S.auth = 'register';
  renderAuth();
  assert.match(app.innerHTML, /name="studentId"/);
  assert.match(app.innerHTML, /name="inviteCode"/);
  assert.match(app.innerHTML, /name="passwordConfirm"/);
  assert.match(app.innerHTML, /data-mode="register"/);
});

async function setupSearchEvents(t) {
  saveState(t);
  let mainRenders = 0;
  const main = {
    _html: '',
    get innerHTML() {
      return this._html;
    },
    set innerHTML(value) {
      this._html = value;
      mainRenders++;
    },
  };
  const cards = { innerHTML: '' };
  const resultCount = { textContent: '' };
  const teamInput = {
    value: '',
    focusCount: 0,
    selection: null,
    focus() {
      this.focusCount++;
    },
    setSelectionRange(start, end) {
      this.selection = [start, end];
    },
  };
  const { document, emit } = eventDocument({
    '#main': main,
    '#cards': cards,
    '#result-count': resultCount,
    '#team-search': teamInput,
    '#dialog': null,
  });
  installGlobals(t, {
    document,
    location: { hash: '#all' },
    window: { addEventListener() {}, removeEventListener() {} },
  });
  const registerEvents = await loadRegisterEvents();
  registerEvents();
  Object.assign(S, {
    config: { demo: false },
    me: null,
    view: 'all',
    filter: '全部',
    query: '',
    tasks: [],
    stats: [],
    registrations: [],
    teamQuery: '',
    teamSort: 'active',
    teamRange: null,
    operations: null,
    handoverOutbox: [],
    taskPaging: true,
    taskListKey: '',
    taskVisibleCount: 24,
    routeGeneration: 0,
    currentHash: '#all',
    listStates: {},
    nextListState: null,
  });
  return { emit, renders: () => mainRenders, teamInput };
}

test('团队搜索在中文输入法组合期间不重绘输入框', async (t) => {
  const { emit, renders, teamInput } = await setupSearchEvents(t);
  const target = { id: 'team-search', value: 'zh', selectionStart: 2, closest: () => null };
  emit('compositionstart', { target });
  emit('input', { target, isComposing: true });
  assert.equal(renders(), 0);
  assert.equal(teamInput.focusCount, 0);

  target.value = 'zhang';
  emit('input', { target, isComposing: false, keyCode: 229 });
  assert.equal(renders(), 0);
  assert.equal(teamInput.focusCount, 0);

  target.value = '张';
  target.selectionStart = 1;
  emit('compositionend', { target });
  assert.equal(renders(), 1);
  assert.equal(teamInput.focusCount, 1);
  assert.equal(S.teamQuery, '张');
  assert.deepEqual(teamInput.selection, [1, 1]);

  target.value = '张三';
  emit('input', { target, isComposing: false });
  assert.equal(renders(), 2);
  assert.equal(S.teamQuery, '张三');
});

test('任务搜索防抖在中文输入法组合期间不翻页，组合结束后再搜索', async (t) => {
  const { emit } = await setupSearchEvents(t);
  Object.assign(S, { taskPaging: true, me: null, query: '', routeGeneration: 0 });
  location.hash = '#all';
  const target = { id: 'search', value: 'ren', selectionStart: 3, closest: () => null };
  emit('compositionstart', { target });
  emit('input', { target, isComposing: true });
  await delay(420);
  assert.equal(S.routeGeneration, 0);

  target.value = '任务';
  target.selectionStart = 2;
  emit('compositionend', { target });
  await delay(420);
  assert.equal(S.routeGeneration, 1);
  assert.equal(S.query, '任务');

  S.routeGeneration = 0;
  target.value = '任务书';
  emit('input', { target, isComposing: false });
  await delay(420);
  assert.equal(S.routeGeneration, 1);
  assert.equal(S.query, '任务书');
});

const uuid = (index) => '10000000-0000-4000-8000-' + String(index).padStart(12, '0');
const pngFile = () =>
  new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'brief.png', {
    type: 'image/png',
  });

function beijingInput(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function submissionForm({
  type = 'create',
  id = '',
  file,
  materialIds = [],
  removed = [],
  reused = [],
  slots = [{ id: null, name: '文案', capacity: '1', hours: '2', stageDeadline: '' }],
  checklistText = '',
}) {
  const slotForms = slots.map((slot) => ({
    querySelector(selector) {
      if (selector === '[name="slotId"]') return slot.id ? { value: slot.id } : null;
      if (selector === '[name="slotName"]') return { value: slot.name };
      if (selector === '[name="capacity"]') return { value: slot.capacity };
      if (selector === '[name="hours"]') return { value: slot.hours };
      if (selector === '[name="stageDeadline"]') return { value: slot.stageDeadline };
      return null;
    },
  }));
  return {
    dataset: { form: type, ...(id ? { id } : {}) },
    elements: { checklistText: { value: checklistText } },
    querySelectorAll(selector) {
      if (selector === '.slot-form') return slotForms;
      if (selector === '[name="materialIds"]:checked')
        return materialIds.map((value) => ({ value }));
      if (selector === '[name="removeAttachments"]:checked')
        return removed.map((value) => ({ value }));
      if (selector === '[name="reuseAttachments"]:checked')
        return reused.map((value) => ({ value }));
      return [];
    },
    querySelector(selector) {
      if (selector === 'input[type="file"]') return { files: file ? [file] : [] };
      return null;
    },
  };
}

function multipartFields(body) {
  const fields = {};
  let count = 0;
  for (const [key, value] of body.entries()) {
    if (typeof value !== 'string') continue;
    count++;
    fields[key] = Object.hasOwn(fields, key)
      ? Array.isArray(fields[key])
        ? [...fields[key], value]
        : [fields[key], value]
      : value;
  }
  return { fields, count };
}

function captureFetch(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200, json: async () => ({ id: 'task-1' }) };
  };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'fetch', previous);
    else delete globalThis.fetch;
  });
  return calls;
}

test('发布任务：大量关联资料与附件不会让 multipart 超过 20 个字段', async (t) => {
  saveState(t);
  const calls = captureFetch(t);
  const deadline = beijingInput(new Date(Date.now() + 2 * 86400000));
  const materialIds = Array.from({ length: 11 }, (_, index) => uuid(index + 1));
  const form = submissionForm({
    file: pngFile(),
    materialIds,
    checklistText: '成品图\n源文件',
  });
  const data = {
    title: '多资料任务',
    description: '任务说明',
    deadline,
    reference: '',
    checklistText: '成品图\n源文件',
    materialIds: materialIds.at(-1),
    slotName: '文案',
    capacity: '1',
    hours: '2',
    stageDeadline: '',
  };
  const result = await submitTaskForm('create', form, data);
  assert.equal(result.result.id, 'task-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/tasks');
  assert.ok(calls[0].options.body instanceof FormData);
  const body = calls[0].options.body;
  const { fields, count } = multipartFields(body);
  assert.ok(count <= 20, `create multipart fields ${count}`);
  for (const key of [
    'slotId',
    'slotName',
    'capacity',
    'hours',
    'stageDeadline',
    'checklistText',
    'taskTemplate',
  ])
    assert.equal(Object.hasOwn(fields, key), false, key);
  assert.deepEqual(body.getAll('materialIds'), materialIds);
  assert.equal(body.get('sourceTaskId'), null);
  assert.equal(body.getAll('attachments').length, 1);
  assert.equal(body.getAll('attachments')[0].name, 'brief.png');
  const parsed = taskInput(fields);
  assert.deepEqual(parsed.materialIds, materialIds);
  assert.deepEqual(parsed.checklist, ['成品图', '源文件']);
  assert.equal(parsed.slots.length, 1);
  assert.deepEqual(parsed.slots[0], {
    id: '',
    name: '文案',
    capacity: 1,
    hours: 2,
    stageDeadline: null,
  });
});

test('修改任务：大量已有资料、移除附件与新附件不会超过字段上限', async (t) => {
  saveState(t);
  const calls = captureFetch(t);
  const deadline = beijingInput(new Date(Date.now() + 2 * 86400000));
  const materialIds = Array.from({ length: 9 }, (_, index) => uuid(100 + index));
  const removedId = uuid(200);
  const otherId = uuid(201);
  S.detail = { id: 'task-edit', attachments: [{ id: removedId }, { id: otherId }] };
  const form = submissionForm({
    type: 'edit',
    id: 'task-edit',
    file: pngFile(),
    materialIds,
    removed: [removedId],
    slots: [{ id: 'slot-1', name: '文案', capacity: '1', hours: '2', stageDeadline: '' }],
  });
  const data = {
    title: '修改任务',
    description: '任务说明',
    deadline,
    reference: '',
    revision: '3',
    checklistText: '',
    materialIds: materialIds.at(-1),
    removeAttachments: removedId,
    slotId: 'slot-1',
    slotName: '文案',
    capacity: '1',
    hours: '2',
    stageDeadline: '',
  };
  await submitTaskForm('edit', form, data);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/tasks/task-edit');
  assert.equal(calls[0].options.method, 'PUT');
  assert.ok(calls[0].options.body instanceof FormData);
  const body = calls[0].options.body;
  const { fields, count } = multipartFields(body);
  assert.ok(count <= 20, `edit multipart fields ${count}`);
  for (const key of [
    'slotId',
    'slotName',
    'capacity',
    'hours',
    'stageDeadline',
    'checklistText',
    'taskTemplate',
  ])
    assert.equal(Object.hasOwn(fields, key), false, key);
  assert.deepEqual(body.getAll('materialIds'), materialIds);
  assert.deepEqual(body.getAll('removeAttachments'), [removedId]);
  const parsed = taskInput(fields);
  assert.equal(parsed.revision, 3);
  assert.deepEqual(parsed.materialIds, materialIds);
  assert.deepEqual(parsed.removeAttachments, [removedId]);
  assert.equal(parsed.slots[0].id, 'slot-1');
  assert.equal(parsed.slots[0].stageDeadline, null);
});

test('复制任务：多个复用附件、新附件与多份资料不会超过字段上限', async (t) => {
  saveState(t);
  const calls = captureFetch(t);
  const deadline = beijingInput(new Date(Date.now() + 2 * 86400000));
  const materialIds = Array.from({ length: 8 }, (_, index) => uuid(300 + index));
  const reused = Array.from({ length: 4 }, (_, index) => uuid(400 + index));
  const sourceTaskId = uuid(500);
  const form = submissionForm({
    file: pngFile(),
    materialIds,
    reused,
    slots: [{ id: null, name: '文案', capacity: '2', hours: '3', stageDeadline: '' }],
  });
  const data = {
    title: '复制任务',
    description: '任务说明',
    deadline,
    reference: '',
    checklistText: '',
    sourceTaskId,
    materialIds: materialIds.at(-1),
    reuseAttachments: reused[0],
    slotName: '文案',
    capacity: '2',
    hours: '3',
    stageDeadline: '',
  };
  await submitTaskForm('create', form, data);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/tasks');
  assert.ok(calls[0].options.body instanceof FormData);
  const body = calls[0].options.body;
  const { fields, count } = multipartFields(body);
  assert.ok(count <= 20, `copy multipart fields ${count}`);
  for (const key of [
    'slotId',
    'slotName',
    'capacity',
    'hours',
    'stageDeadline',
    'checklistText',
    'taskTemplate',
  ])
    assert.equal(Object.hasOwn(fields, key), false, key);
  assert.equal(typeof fields.sourceTaskId, 'string');
  assert.equal(fields.sourceTaskId, sourceTaskId);
  assert.deepEqual(body.getAll('materialIds'), materialIds);
  assert.deepEqual(body.getAll('reuseAttachments'), reused);
  const parsed = taskInput(fields);
  assert.equal(parsed.sourceTaskId, sourceTaskId);
  assert.deepEqual(parsed.materialIds, materialIds);
  assert.deepEqual(parsed.reuseAttachments, reused);
  assert.equal(parsed.slots[0].capacity, 2);
  assert.equal(parsed.slots[0].hours, 3);
});

test('关联资料超过 multipart 字段预算时改用服务端支持的 JSON 附件上传', async (t) => {
  saveState(t);
  const calls = captureFetch(t);
  const deadline = beijingInput(new Date(Date.now() + 2 * 86400000));
  const materialIds = Array.from({ length: 20 }, (_, index) => uuid(600 + index));
  const form = submissionForm({ file: pngFile(), materialIds });
  await submitTaskForm('create', form, {
    title: '二十份资料任务',
    description: '任务说明',
    deadline,
    reference: '',
    checklistText: '',
    materialIds: materialIds.at(-1),
    slotName: '文案',
    capacity: '1',
    hours: '2',
    stageDeadline: '',
  });
  assert.equal(calls.length, 1);
  const { options } = calls[0];
  assert.equal(typeof options.body, 'string');
  assert.equal(options.headers['Content-Type'], 'application/json');
  const payload = JSON.parse(options.body);
  for (const key of [
    'slotId',
    'slotName',
    'capacity',
    'hours',
    'stageDeadline',
    'checklistText',
    'taskTemplate',
  ])
    assert.equal(Object.hasOwn(payload, key), false, key);
  assert.deepEqual(payload.materialIds, materialIds);
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.attachments[0].name, 'brief.png');
  assert.equal(payload.attachments[0].type, 'image/png');
  assert.equal(Buffer.from(payload.attachments[0].data, 'base64')[0], 137);
  const parsed = taskInput(payload);
  assert.deepEqual(parsed.materialIds, materialIds);
  assert.equal(parsed.slots[0].name, '文案');
  assert.equal(parsed.attachments.length, 1);
});

test('定位意见确认/重新打开按钮只对当前可管理任务的成员显示', () => {
  const comment = {
    id: 'comment-1',
    nickname: '提交人',
    createdAt: new Date().toISOString(),
    submissionId: 'sub-1',
    slotName: '文案',
    version: 1,
    anchorType: 'text',
    anchorText: '原文',
    content: '请修改',
    resolutionStatus: 'pending',
    submissionAuthorId: 'author-1',
  };
  const render = (me, status = 'pending') =>
    renderTaskDiscussion(
      {
        id: 'task-1',
        title: '任务',
        created_by: 'former-owner',
        comments: [{ ...comment, resolutionStatus: status }],
      },
      me,
      [],
      [],
    );

  const demoted = render({ id: 'former-owner', accessRole: 'staff', access_role: 'staff' });
  assert.doesNotMatch(demoted, /data-action="annotation-status"/);
  assert.doesNotMatch(demoted, /确认已修改|重新打开/);

  const viceOwner = render({ id: 'former-owner', accessRole: 'vice_minister' });
  assert.match(viceOwner, /确认已修改/);
  assert.doesNotMatch(viceOwner, /重新打开/);

  const viceOther = render({ id: 'other-vice', accessRole: 'vice_minister' });
  assert.doesNotMatch(viceOther, /data-action="annotation-status"/);

  const minister = render({ id: 'minister-1', accessRole: 'minister' });
  assert.match(minister, /确认已修改/);

  const reopened = render({ id: 'minister-1', accessRole: 'minister' }, 'confirmed');
  assert.match(reopened, /重新打开/);
  assert.doesNotMatch(reopened, /确认已修改/);

  const author = render({ id: 'author-1', accessRole: 'staff' });
  assert.match(author, /标记已修改/);
  assert.doesNotMatch(author, /确认已修改|重新打开/);
});

test('邀请码输入框点击可全选，按钮仍在上传请求期间禁用', async (t) => {
  saveState(t);
  const { document, listeners } = eventDocument({});
  installGlobals(t, {
    document,
    window: { addEventListener() {}, removeEventListener() {} },
  });
  const registerEvents = await loadRegisterEvents();
  registerEvents();
  const clickHandler = listeners.get('click')[0];

  let disabledToggles = 0;
  const input = {
    tagName: 'INPUT',
    dataset: { action: 'select-invite' },
    value: 'INVITE-CODE-123456',
    focused: false,
    selected: false,
    range: null,
    _disabled: false,
    get disabled() {
      return this._disabled;
    },
    set disabled(value) {
      disabledToggles++;
      this._disabled = value;
    },
    focus() {
      if (this._disabled) throw Error('disabled input cannot focus');
      this.focused = true;
    },
    select() {
      if (this._disabled) throw Error('disabled input cannot select');
      this.selected = true;
    },
    setSelectionRange(start, end) {
      if (this._disabled) throw Error('disabled input cannot select range');
      this.range = [start, end];
    },
  };
  await clickHandler({ target: { closest: () => input } });
  assert.equal(input.focused, true);
  assert.equal(input.selected, true);
  assert.deepEqual(input.range, [0, input.value.length]);
  assert.equal(input.disabled, false);
  assert.equal(disabledToggles, 0);

  const deferred = Promise.withResolvers();
  installGlobals(t, { fetch: () => deferred.promise });
  const button = { dataset: { action: 'backup' }, disabled: false };
  const pending = clickHandler({ target: { closest: () => button } });
  await delay(0);
  await delay(0);
  assert.equal(button.disabled, true);
  deferred.reject(Error('stop-test'));
  await pending;
  assert.equal(button.disabled, false);
});

function reviewItem(taskId, claimId) {
  return {
    taskId,
    taskTitle: '任务-' + taskId,
    slotName: '文案',
    claimId,
    submissionId: 'sub-' + claimId,
    version: 1,
    hours: 2,
    note: '完成说明',
    link: '',
    nickname: '成员',
    name: '成员',
    attachments: [],
    submittedAt: new Date().toISOString(),
  };
}

test('继续审核按当前任务范围选择下一份成果，不沿用过期 reviewTask', async (t) => {
  saveState(t);
  const dialog = {
    className: '',
    innerHTML: '',
    open: false,
    showModal() {
      this.open = true;
    },
  };
  installGlobals(t, {
    document: { querySelector: (selector) => (selector === '#dialog' ? dialog : null) },
    location: { hash: '#task/task-B' },
  });
  let reviews = [];
  installGlobals(t, {
    fetch: async (url) => {
      assert.equal(String(url), '/api/reviews');
      return { ok: true, status: 200, json: async () => reviews };
    },
  });
  Object.assign(S, {
    view: 'task',
    detail: {
      id: 'task-B',
      title: '任务B',
      slots: [
        {
          name: '文案',
          claims: [
            {
              id: 'claim-b',
              user_id: 'u1',
              name: '成员',
              nickname: '成员',
              status: 'submitted',
              submissions: [
                { id: 'sub-b', version: 1, hours: 2, note: '说明', link: '', attachments: [] },
              ],
            },
          ],
        },
      ],
    },
    reviewTask: 'task-A',
    reviews: [],
  });

  await handleTaskAction('review', { dataset: { id: 'claim-b' } });
  assert.match(dialog.innerHTML, /data-id="claim-b"/);
  assert.equal(S.reviewTask, 'task-B');

  reviews = [
    reviewItem('task-A', 'claim-a1'),
    reviewItem('task-B', 'claim-b2'),
    reviewItem('task-B', 'claim-b3'),
  ];
  await continueReview();
  assert.match(dialog.innerHTML, /data-id="claim-b2"/);
  assert.doesNotMatch(dialog.innerHTML, /claim-a1/);

  S.reviewTask = 'task-A';
  S.view = 'task';
  S.detail = { id: 'task-B', title: '任务B' };
  reviews = [reviewItem('task-A', 'claim-a2'), reviewItem('task-B', 'claim-b4')];
  await continueReview();
  assert.match(dialog.innerHTML, /data-id="claim-b4"/);
  assert.doesNotMatch(dialog.innerHTML, /claim-a2/);

  S.reviewTask = 'task-A';
  S.view = 'review';
  reviews = [
    reviewItem('task-B', 'claim-b5'),
    reviewItem('task-A', 'claim-a3'),
    reviewItem('task-A', 'claim-a4'),
  ];
  await continueReview();
  assert.match(dialog.innerHTML, /data-id="claim-a3"/);
  assert.equal(S.reviewTask, 'task-A');

  installGlobals(t, { location: { hash: '#review' } });
  S.currentHash = '#review';
  S.view = 'review';
  S.reviewTask = 'task-A';
  await handleNavigationAction('nav', { dataset: { view: 'all' } });
  assert.equal(S.reviewTask, null);
});

test('已撤回且过期的任务卡片不显示剩余时间', (t) => {
  saveState(t);
  const cards = { innerHTML: '' };
  const resultCount = { textContent: '' };
  installGlobals(t, {
    document: {
      querySelector: (selector) =>
        selector === '#cards' ? cards : selector === '#result-count' ? resultCount : null,
    },
  });
  S.me = { id: 'minister-1', accessRole: 'minister' };
  S.view = 'managed';
  S.filter = '全部';
  S.query = '';
  S.taskPaging = false;
  S.taskListKey = '';
  S.taskVisibleCount = 24;
  S.tasks = [
    {
      id: 'withdrawn-1',
      title: '已撤回过期任务',
      description: '说明',
      created_at: new Date(Date.now() - 5 * 86400000).toISOString(),
      deadline: new Date(Date.now() - 3 * 3600000).toISOString(),
      status: '已撤回',
      taskStatus: 'withdrawn',
      overdue: false,
      complete: false,
      capacity: 1,
      filled: 0,
      pending: 0,
      reviewPending: 0,
      canManage: true,
      mine: [],
      historyMine: [],
      mineHours: 0,
      slots: [{ name: '文案', filled: 0, capacity: 1 }],
    },
  ];
  renderCards();
  assert.match(cards.innerHTML, /已撤回过期任务/);
  assert.doesNotMatch(cards.innerHTML, /剩余\s*\d+\s*小时/);
  assert.doesNotMatch(cards.innerHTML, /岗位已满/);
  assert.match(cards.innerHTML, /已撤回/);

  S.tasks = [
    {
      ...S.tasks[0],
      id: 'overdue-1',
      title: '逾期任务',
      status: '进行中',
      taskStatus: 'active',
      overdue: true,
    },
    {
      ...S.tasks[0],
      id: 'done-1',
      title: '结项任务',
      status: '已完成',
      taskStatus: 'active',
      complete: true,
      overdue: false,
    },
  ];
  renderCards();
  assert.match(cards.innerHTML, /已逾期/);
  assert.match(cards.innerHTML, /已结项/);
});

test('快速切换对话时较晚返回的旧对话不会覆盖新选择', async (t) => {
  saveState(t);
  const previousAssistant = { ...assistantState };
  t.after(() => {
    Object.assign(assistantState, previousAssistant);
    questionDrafts.clear();
  });
  const app = { innerHTML: '' };
  const question = { value: '', disabled: false, focus() {} };
  const conversationNode = { scrollTop: 0, scrollHeight: 200, clientHeight: 100 };
  installGlobals(t, {
    document: {
      querySelector(selector) {
        if (selector === '#app') return app;
        if (selector === '#assistant-question') return question;
        if (selector === '.assistant-page-conversation') return conversationNode;
        return null;
      },
    },
    location: { hash: '#assistant' },
  });
  Object.assign(S, {
    view: 'assistant',
    me: { id: 'user-1', name: '测试成员', nickname: '测试', accessRole: 'staff' },
  });
  Object.assign(assistantState, {
    assistantEpoch: assistantState.assistantEpoch + 1,
    conversations: [
      { id: 'A', title: '对话A', operationMode: 'chat', messageCount: 1 },
      { id: 'B', title: '对话B', operationMode: 'chat', messageCount: 1 },
      { id: 'init', title: '初始对话', operationMode: 'chat', messageCount: 0 },
    ],
    activeConversation: { id: 'init', title: '初始对话', operationMode: 'chat' },
    messages: [],
    settings: { source: 'server', model: 'test-model', preferences: { visionEnabled: false } },
    pending: false,
    semesterStarting: false,
    lastError: '',
    lastFailedQuestion: '',
    entryContext: null,
    renderedConversationId: 'init',
    selectedAssistantFiles: [],
  });
  const deferred = { A: Promise.withResolvers(), B: Promise.withResolvers() };
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const requested = [];
  globalThis.fetch = (url) => {
    const path = String(url);
    requested.push(path);
    if (path === '/api/assistant/conversations/A') return deferred.A.promise;
    if (path === '/api/assistant/conversations/B') return deferred.B.promise;
    throw Error('unexpected fetch ' + path);
  };
  t.after(() => {
    if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch);
    else delete globalThis.fetch;
  });

  const first = handleAssistantAction('assistant-select-conversation', { dataset: { id: 'A' } });
  await delay(0);
  const second = handleAssistantAction('assistant-select-conversation', { dataset: { id: 'B' } });
  await delay(0);
  assert.deepEqual(requested, ['/api/assistant/conversations/A', '/api/assistant/conversations/B']);

  deferred.B.resolve(
    Response.json({
      conversation: { id: 'B', title: '对话B', operationMode: 'chat' },
      messages: [{ role: 'user', content: '来自 B 的消息' }],
    }),
  );
  await second;
  assert.equal(assistantState.activeConversation.id, 'B');
  assert.deepEqual(
    assistantState.messages.map((message) => message.content),
    ['来自 B 的消息'],
  );
  assert.match(app.innerHTML, /来自 B 的消息/);

  deferred.A.resolve(
    Response.json({
      conversation: { id: 'A', title: '对话A', operationMode: 'chat' },
      messages: [{ role: 'user', content: '来自 A 的消息' }],
    }),
  );
  await delay(0);
  await first;
  assert.equal(assistantState.activeConversation.id, 'B');
  assert.deepEqual(
    assistantState.messages.map((message) => message.content),
    ['来自 B 的消息'],
  );
  assert.match(app.innerHTML, /来自 B 的消息/);
  assert.doesNotMatch(app.innerHTML, /来自 A 的消息/);
});
