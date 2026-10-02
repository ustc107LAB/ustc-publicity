import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { assets } from '../server/web-assets.mjs';

test('browser modules are served as JavaScript and private paths remain unavailable', async (t) => {
  const app = createApp({ demo: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const html = await (await fetch(base)).text();
  assert.match(html, /<script type="module" src="\/app.js"/);
  for (const url of Object.keys(assets).filter((url) => url.endsWith('.js'))) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200, url);
    assert.match(response.headers.get('content-type'), /text\/javascript/, url);
    const source = await response.text();
    for (const match of source.matchAll(/from ['"]([^'"]+)['"]/g)) {
      const dependency = new URL(match[1], base + url).pathname;
      assert.ok(Object.hasOwn(assets, dependency), `${url} imports missing asset ${dependency}`);
    }
  }
  for (const url of [
    '/routes/accounts.mjs',
    '/views/../../.env',
    '/node_modules/prettier/package.json',
  ]) {
    assert.notEqual((await fetch(base + url)).status, 200, url);
  }
});

test('browser entry initializes and navigates all views through the real HTTP API', async (t) => {
  const app = createApp({
    demo: true,
    llmApiKey: '',
    assistantCredentialKey: 'browser-test-credential-key-at-least-32-characters',
    llmFetch: async (url, options) => {
      const payload = JSON.parse(options.body);
      const question = payload.messages?.at(-1)?.content || '';
      if (payload.messages?.[0]?.content?.includes('当前处于 work 模式'))
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: JSON.stringify({ kind: 'ask', message: 'Work 对话已保存。' }) },
              },
            ],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      if (payload.tools && question.includes('认领'))
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'query_available_tasks', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '目前有可认领的任务。' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const originalFetch = globalThis.fetch;
  const previous = new Map(
    ['document', 'window', 'location'].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  const nodes = new Map(
    [
      '#app',
      '#main',
      '#cards',
      '#result-count',
      '#dialog',
      '#toast',
      '#assistant-question',
      '#assistant-stream-output',
      '#assistant-reader-status',
      '.assistant-page-conversation',
      '.assistant-selected-files',
      '.assistant-workspace',
    ].map((key) => [key, { innerHTML: '', textContent: '', scrollHeight: 100 }]),
  );
  nodes.get('#assistant-question').focus = () => {};
  nodes.get('#toast').classList = { add() {}, remove() {} };
  nodes.get('.assistant-workspace').classList = { toggle() {} };
  const listeners = new Map();
  globalThis.document = {
    querySelector: (selector) => {
      assert.ok(nodes.has(selector), selector);
      return nodes.get(selector);
    },
    addEventListener: (type, handler) => {
      const handlers = listeners.get(type) || [];
      handlers.push(handler);
      listeners.set(type, handlers);
    },
    removeEventListener: (type, handler) => {
      listeners.set(
        type,
        (listeners.get(type) || []).filter((item) => item !== handler),
      );
    },
  };
  globalThis.window = { addEventListener() {} };
  globalThis.location = { hash: '#all' };
  let cookie = '';
  globalThis.fetch = async (url, options = {}) => {
    const response = await originalFetch(new URL(url, base), {
      ...options,
      headers: { ...options.headers, Cookie: cookie },
    });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';')[0];
    return response;
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  await import('../web/app.js');
  for (let i = 0; i < 100 && !nodes.get('#app').innerHTML.includes('部长工作台'); i++)
    await delay(10);
  assert.match(nodes.get('#app').innerHTML, /部长工作台/);
  assert.ok(listeners.has('submit'));
  const button = { dataset: { action: 'demo', account: 'minister' }, disabled: false };
  await listeners.get('click')[0]({ target: { closest: () => button } });
  const { S } = await import('../web/state.js');
  const { navigate } = await import('../web/router.js');
  assert.equal(S.me.role, 'admin');
  assert.match(nodes.get('#app').innerHTML, /data-action="about"/);
  assert.match(nodes.get('#app').innerHTML, /class="assistant-nav"/);
  nodes.get('#dialog').showModal = () => {
    nodes.get('#dialog').open = true;
  };
  nodes.get('#dialog').close = () => {
    nodes.get('#dialog').open = false;
  };
  const aboutButton = { dataset: { action: 'about' }, disabled: false };
  await listeners.get('click')[0]({ target: { closest: () => aboutButton } });
  assert.equal(nodes.get('#dialog').open, true);
  assert.match(nodes.get('#dialog').innerHTML, /关于宣传部协作台/);
  assert.match(nodes.get('#dialog').innerHTML, /HELLO，部长/);
  assert.match(nodes.get('#dialog').innerHTML, /让每一份热情都有回响/);
  assert.match(nodes.get('#dialog').innerHTML, /class="pet"/);
  assert.match(nodes.get('#dialog').innerHTML, /data-action="assistant-open"/);
  const assistantButton = { dataset: { action: 'assistant-open' }, disabled: false };
  const enabledFetch = globalThis.fetch;
  let disabledAssistantRequests = 0;
  globalThis.fetch = (url, options) => {
    if (String(url).startsWith('/api/assistant/')) disabledAssistantRequests += 1;
    return enabledFetch(url, options);
  };
  S.config.assistantEnabled = false;
  location.hash = '#assistant';
  await navigate();
  assert.equal(S.view, 'all');
  assert.equal(location.hash, '#all');
  assert.doesNotMatch(nodes.get('#app').innerHTML, /class="assistant-workspace"/);
  assert.equal(disabledAssistantRequests, 0);
  S.config.assistantEnabled = true;
  globalThis.fetch = enabledFetch;
  await listeners.get('click')[0]({ target: { closest: () => assistantButton } });
  location.hash = '#assistant';
  await navigate();
  assert.match(nodes.get('#app').innerHTML, /class="assistant-workspace"/);
  assert.match(nodes.get('#app').innerHTML, /开启新对话/);
  assert.match(nodes.get('#app').innerHTML, /data-form="assistant"/);
  assert.match(nodes.get('#app').innerHTML, /附件最多 5 个/);
  assert.match(nodes.get('#app').innerHTML, /识图未开启/);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /Shift\+Enter 换行/);
  assert.match(nodes.get('#app').innerHTML, /帮我根据活动通知起草任务/);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /文件或图片可直接拖到聊天区/);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /```json|stageDeadline|YYYY-MM-DDTHH:mm/);
  const keyboardForm = { dataset: { form: 'assistant' }, requestSubmit: () => sends++ };
  const keyboardTarget = {
    id: 'assistant-question',
    disabled: false,
    closest: () => keyboardForm,
  };
  const keyboardHandler = listeners.get('keydown')[0];
  let sends = 0;
  const keydown = (options = {}) => {
    let prevented = false;
    keyboardHandler({
      target: keyboardTarget,
      key: 'Enter',
      preventDefault: () => (prevented = true),
      ...options,
    });
    return prevented;
  };
  assert.equal(keydown(), true);
  assert.equal(sends, 1);
  assert.equal(keydown({ shiftKey: true }), false);
  assert.equal(keydown({ isComposing: true }), false);
  assert.equal(keydown({ keyCode: 229 }), false);
  assert.equal(keydown({ repeat: true }), true);
  assert.equal(sends, 1);
  const { handleAssistantAction, resetAssistant, submitAssistantForm } = await import(
    '../web/actions/assistant-actions.js'
  );
  await handleAssistantAction('assistant-fill', {
    dataset: { question: '帮我根据活动通知起草任务' },
  });
  assert.equal(nodes.get('#assistant-question').value, '帮我根据活动通知起草任务');
  assert.match(nodes.get('#app').innerHTML, /先完成个人模型设置/);
  await handleAssistantAction('assistant-follow-up', { dataset: { question: '追问需要模型配置' } });
  assert.match(nodes.get('#app').innerHTML, /请先完成模型设置，再发送问题/);
  await handleAssistantAction('assistant-settings', { dataset: {} });
  assert.match(nodes.get('#dialog').innerHTML, /API Key/);
  await submitAssistantForm(
    { dataset: { form: 'assistant-settings' } },
    {
      apiKey: 'test-browser-user-key',
      baseUrl: 'https://api.llm.ustc.edu.cn/v1',
      model: 'deepseek-flash',
    },
  );
  assert.match(nodes.get('#app').innerHTML, /个人配置/);
  const dragClasses = new Set();
  const dropZone = {
    classList: {
      add: (name) => dragClasses.add(name),
      remove: (name) => dragClasses.delete(name),
    },
    contains: () => false,
  };
  const dragTarget = {
    closest: (selector) => (selector === '.assistant-chat-panel' ? dropZone : null),
  };
  const transfer = {
    types: ['Files'],
    files: [new File(['PDF'], '扫描资料.pdf', { type: 'application/pdf' })],
  };
  listeners.get('dragenter')[0]({ target: dragTarget, dataTransfer: transfer });
  assert.ok(dragClasses.has('assistant-drag-active'));
  let prevented = false;
  listeners.get('dragover')[0]({
    target: dragTarget,
    dataTransfer: transfer,
    preventDefault: () => (prevented = true),
  });
  assert.equal(prevented, true);
  assert.equal(transfer.dropEffect, 'copy');
  listeners.get('drop')[0]({
    target: dragTarget,
    dataTransfer: transfer,
    preventDefault: () => (prevented = true),
  });
  assert.match(nodes.get('.assistant-selected-files').innerHTML, /扫描资料.pdf/);
  assert.equal(dragClasses.has('assistant-drag-active'), false);
  listeners.get('drop')[0]({
    target: dragTarget,
    dataTransfer: { types: ['Files'], files: [new File(['x'], '不支持.exe')] },
    preventDefault() {},
  });
  assert.doesNotMatch(nodes.get('.assistant-selected-files').innerHTML, /不支持.exe/);
  await handleAssistantAction('assistant-remove-file', { dataset: { index: '0' } });
  const assistantForm = { dataset: { form: 'assistant' } };
  await submitAssistantForm(assistantForm, { question: '有哪些任务可以认领？' });
  assert.match(nodes.get('#app').innerHTML, /本轮检索参考/);
  assert.match(nodes.get('#app').innerHTML, /实时 · 任务大厅实时空缺/);
  assert.match(nodes.get('#app').innerHTML, /data-action="assistant-navigate"/);
  assert.match(nodes.get('#app').innerHTML, /data-action="assistant-follow-up"/);
  await handleAssistantAction('assistant-follow-up', {
    dataset: { question: '请按优先级告诉我先做哪一项' },
  });
  assert.match(nodes.get('#app').innerHTML, /请按优先级告诉我先做哪一项/);
  await submitAssistantForm(assistantForm, { question: '为什么天空是蓝色的？' });
  assert.match(nodes.get('#app').innerHTML, /通用回答 · 未使用协作台数据/);
  resetAssistant();
  await navigate();
  assert.match(nodes.get('#app').innerHTML, /目前有可认领的任务/);
  await handleAssistantAction('assistant-new-conversation', { dataset: {} });
  assert.match(nodes.get('#app').innerHTML, /还没有消息/);
  await handleAssistantAction('assistant-new-conversation', { dataset: {} });
  assert.equal(
    (await (await fetch('/api/assistant/conversations')).json()).conversations.length,
    2,
  );
  const beforeModes = (await (await fetch('/api/assistant/conversations')).json()).conversations;
  const savedChat = beforeModes.find((item) => item.messageCount > 0);
  await handleAssistantAction('assistant-mode', { dataset: { mode: 'work' } });
  await submitAssistantForm(assistantForm, { question: '请保留 Work 历史' });
  const work = (await (await fetch('/api/assistant/conversations')).json()).conversations.find(
    (item) => item.operationMode === 'work',
  );
  assert.ok(work.messageCount > 0);
  await submitAssistantForm(
    { dataset: { form: 'assistant-conversation-delete', id: work.id } },
    {},
  );
  await handleAssistantAction('assistant-mode', { dataset: { mode: 'chat' } });
  assert.ok(
    nodes.get('#app').innerHTML.includes(`data-id="${savedChat.id}"`),
    '删除最后一个 Work 对话后仍能从客户端选择旧 Chat 历史',
  );
  const authenticatedFetch = globalThis.fetch;
  let returnLateAnswer;
  let markRequestStarted;
  const requestStarted = new Promise((resolve) => {
    markRequestStarted = resolve;
  });
  const lateAnswer = new Promise((resolve) => {
    returnLateAnswer = resolve;
  });
  globalThis.fetch = (url, options) => {
    if (url === '/api/assistant/chat') {
      markRequestStarted();
      // Even an already buffered response must be ignored after switching accounts.
      return lateAnswer;
    }
    return authenticatedFetch(url, options);
  };
  const previousRequest = submitAssistantForm(assistantForm, { question: '旧账号的私人问题' });
  await requestStarted;
  await listeners.get('click')[0]({
    target: { closest: () => ({ dataset: { action: 'demo', account: 'member-b' } }) },
  });
  location.hash = '#assistant';
  await navigate();
  const newAccountView = nodes.get('#app').innerHTML;
  returnLateAnswer(
    new Response(
      JSON.stringify({
        type: 'done',
        answer: '旧账号的私人回答',
        conversationTitle: '旧账号标题',
        attachments: [],
      }) + '\n',
    ),
  );
  await previousRequest;
  assert.equal(nodes.get('#app').innerHTML, newAccountView);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /旧账号/);
  globalThis.fetch = authenticatedFetch;
  await listeners.get('click')[0]({
    target: { closest: () => ({ dataset: { action: 'demo', account: 'minister' } }) },
  });
  location.hash = '#assistant';
  await navigate();
  let returnLateQuality;
  let markQualityStarted;
  const qualityStarted = new Promise((resolve) => {
    markQualityStarted = resolve;
  });
  const lateQuality = new Promise((resolve) => {
    returnLateQuality = resolve;
  });
  globalThis.fetch = (url, options) => {
    if (url === '/api/assistant/quality') {
      markQualityStarted();
      return lateQuality;
    }
    return authenticatedFetch(url, options);
  };
  const oldQuality = handleAssistantAction('assistant-quality', { dataset: {} });
  await qualityStarted;
  await listeners.get('click')[0]({
    target: { closest: () => ({ dataset: { action: 'demo', account: 'member-b' } }) },
  });
  location.hash = '#assistant';
  await navigate();
  const newDialog = nodes.get('#dialog').innerHTML;
  returnLateQuality(
    new Response(
      JSON.stringify({
        today: { requests: 1, totalTokens: 10, users: 1 },
        shared: { totalTokens: 10, dailyTokenLimit: 10000000 },
        feedback: { total: 1, positive: 0, negative: 1 },
        lowRatings: [
          {
            userName: 'PRIVATE_QUALITY_SENTINEL',
            question: '私人问题',
            answer: '私人回答',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    ),
  );
  await oldQuality;
  assert.equal(nodes.get('#dialog').innerHTML, newDialog);
  assert.doesNotMatch(nodes.get('#dialog').innerHTML, /PRIVATE_QUALITY_SENTINEL/);
  globalThis.fetch = authenticatedFetch;
  await listeners.get('click')[0]({
    target: { closest: () => ({ dataset: { action: 'demo', account: 'minister' } }) },
  });
  location.hash = '#assistant';
  await navigate();
  const inviteButton = { dataset: { action: 'invite' }, disabled: false };
  await listeners.get('click')[0]({ target: { closest: () => inviteButton } });
  assert.match(nodes.get('#dialog').innerHTML, /id="invite-code"/);
  assert.match(nodes.get('#dialog').innerHTML, /readonly/);
  assert.match(nodes.get('#dialog').innerHTML, /data-action="select-invite"/);
  assert.match(nodes.get('#dialog').innerHTML, /若浏览器限制自动复制/);
  assert.match(nodes.get('#cards').innerHTML, /data-action="task"/);
  assert.match(nodes.get('#cards').innerHTML, /查看并认领/);
  const seedTask = S.tasks[0];
  const taskId = seedTask.id;
  for (const [route, text] of [
    ['#team', '待审核注册'],
    ['#account', '个人信息'],
    ['#materials', '工作资料'],
    ['#materials/showcase', '成果库'],
    ['#mine', '我的工作'],
    ['#mine/month', '月视图'],
    ['#notifications', '通知中心'],
    ['#review', '待审核'],
  ]) {
    location.hash = route;
    await navigate();
    assert.equal(nodes.get('#dialog').open, false);
    assert.match(nodes.get('#main').innerHTML, new RegExp(text));
  }
  assert.doesNotMatch(nodes.get('#app').innerHTML, /data-view="week"/);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /data-view="showcase"/);
  location.hash = '#task/' + taskId;
  await navigate();
  assert.match(nodes.get('#main').innerHTML, /工作要求/);
  assert.match(nodes.get('#main').innerHTML, /工作记录/);
  assert.match(nodes.get('#main').innerHTML, /问小宣这个任务/);
  const { renderAuth, renderPending } = await import('../web/views/auth.js');
  S.config.demo = false;
  S.config.setupRequired = false;
  S.auth = 'register';
  renderAuth();
  assert.match(nodes.get('#app').innerHTML, /name="studentId"/);
  assert.match(nodes.get('#app').innerHTML, /name="passwordConfirm"/);
  renderPending({ name: '测试成员', nickname: '<script>', studentId: 'PB25331945' });
  assert.match(nodes.get('#app').innerHTML, /等待部长审核/);
  assert.doesNotMatch(nodes.get('#app').innerHTML, /<script>/);

  const { renderList } = await import('../web/views/tasks.js');
  S.me = { id: 'member-a', role: 'member' };
  S.view = 'mine';
  S.filter = '全部';
  S.query = '';
  S.tasks = [
    {
      id: 'mine-task',
      title: '我的工时',
      description: '展示最近一次提交的累计工时。',
      created_at: '2026-01-01T08:00:00.000Z',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      status: '进行中',
      taskStatus: 'active',
      capacity: 1,
      filled: 1,
      overdue: false,
      complete: false,
      pending: 1,
      slots: [{ name: '文案', filled: 1, capacity: 1 }],
      mine: [{ status: 'submitted' }],
      mineHours: 4.5,
    },
  ];
  renderList();
  assert.match(nodes.get('#main').innerHTML, /我的已填报时长/);
  assert.match(nodes.get('#cards').innerHTML, /已填报工作时长：<strong>4.5 小时/);

  S.view = 'all';
  S.tasks = [
    {
      ...seedTask,
      id: 'available-task',
      title: '可认领任务',
      created_at: '2026-01-01T08:00:00.000Z',
      status: '待认领',
      taskStatus: 'active',
      filled: 0,
      mine: [],
      slots: [{ name: '文案', filled: 0, capacity: 1 }],
    },
    {
      ...seedTask,
      id: 'new-task',
      title: '最新发布任务',
      created_at: '2026-02-01T08:00:00.000Z',
      status: '进行中',
      taskStatus: 'active',
      filled: 1,
      mine: [],
      slots: [{ name: '摄影', filled: 1, capacity: 1 }],
    },
    {
      ...seedTask,
      id: 'withdrawn-task',
      title: '已撤回任务',
      status: '已撤回',
      taskStatus: 'withdrawn',
      filled: 0,
      mine: [],
      slots: [{ name: '摄影', filled: 0, capacity: 1 }],
    },
  ];
  S.taskPaging = false;
  renderList();
  assert.match(nodes.get('#main').innerHTML, /待认领任务<\/span><strong class="value">1<\/strong>/);
  assert.doesNotMatch(nodes.get('#cards').innerHTML, /已撤回任务/);
  assert.match(nodes.get('#cards').innerHTML, /task-card task-card-available/);
  assert.match(nodes.get('#cards').innerHTML, /可立即认领/);
  assert.match(nodes.get('#cards').innerHTML, /还剩 1 个名额/);
  assert.ok(
    nodes.get('#cards').innerHTML.indexOf('最新发布任务') <
      nodes.get('#cards').innerHTML.indexOf('可认领任务'),
  );
  assert.equal(nodes.get('#result-count').textContent, '2 个任务');

  const { renderTeam } = await import('../web/views/team.js');
  S.me = { id: 'minister', role: 'admin', accessRole: 'minister' };
  S.registrations = [];
  S.stats = [
    {
      id: 'disabled-member',
      studentId: 'PB25331999',
      name: '已停用成员',
      nickname: '旧成员',
      position: '干事',
      status: 'deleted',
      role: 'member',
      accessRole: 'staff',
      active: 0,
      plannedHours: 0,
      pending: 0,
      completed: 1,
      actualHours: 2,
    },
  ];
  renderTeam();
  assert.match(nodes.get('#main').innerHTML, /data-action="purge-user"/);
  assert.match(nodes.get('#main').innerHTML, /永久删除记录/);
  const purgeButton = {
    dataset: { action: 'purge-user', id: 'disabled-member' },
    disabled: false,
  };
  await listeners.get('click')[0]({ target: { closest: () => purgeButton } });
  assert.match(nodes.get('#dialog').innerHTML, /data-form="purge-user"/);
  assert.match(nodes.get('#dialog').innerHTML, /输入“永久删除”确认/);

  const { copyInvite } = await import('../web/actions.js');
  const copied = {
      value: '',
      selected: false,
      removed: false,
      clipboardText: '',
      prevented: false,
    },
    copyEvent = {
      clipboardData: {
        setData(type, value) {
          assert.equal(type, 'text/plain');
          copied.clipboardText = value;
        },
      },
      preventDefault() {
        copied.prevented = true;
      },
    };
  document.createElement = () => ({
    style: {},
    setAttribute() {},
    focus() {},
    select() {
      copied.selected = true;
    },
    remove() {
      copied.removed = true;
    },
    set value(value) {
      copied.value = value;
    },
  });
  document.body = { append() {} };
  document.execCommand = (command) => {
    if (command !== 'copy') return false;
    for (const handler of listeners.get('copy') || []) handler(copyEvent);
    return true;
  };
  assert.equal(await copyInvite('invite-code-at-least-16'), 'legacy');
  assert.deepEqual(copied, {
    value: 'invite-code-at-least-16',
    selected: true,
    removed: true,
    clipboardText: 'invite-code-at-least-16',
    prevented: true,
  });
});
