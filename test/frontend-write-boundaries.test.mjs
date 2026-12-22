import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { S } from '../web/state.js';
import { api, ApiError } from '../web/api.js';
import { createPageLoader, cancelPageLoads } from '../web/list-paging.js';
import { attachDraft, saveDraft, clearDraft, registerDraftEvents } from '../web/drafts.js';
import { createApp } from '../server/app.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function globals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() =>
      previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key],
    );
  }
  const state = { ...S };
  t.after(() => {
    cancelPageLoads();
    Object.assign(S, state);
  });
}

test('clearing a browser draft deletes its account copy through the real HTTP boundary', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'publicity-browser-draft-http-'));
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir: join(directory, 'uploads'),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const transport = globalThis.fetch;
  const login = await transport(origin + '/api/web/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify({ account: 'minister' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const user = (await login.json()).user;
  const pending = new Set(),
    requests = [],
    storage = new Map();
  globals(t, {
    document: { createElement: () => ({ setAttribute() {} }) },
    sessionStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    fetch: (path, options = {}) => {
      const promise = transport(origin + path, {
        ...options,
        headers: { ...options.headers, cookie, origin },
      }).then((response) => {
        requests.push({ method: options.method || 'GET', status: response.status });
        return response;
      });
      pending.add(promise);
      void promise.finally(() => pending.delete(promise));
      return promise;
    },
  });
  S.me = user;
  async function settle() {
    for (let attempt = 0; attempt < 4; attempt++) {
      await delay(0);
      await Promise.all([...pending]);
    }
  }
  const status = {
    innerHTML: '',
    setAttribute() {},
    get textContent() {
      return this.innerHTML;
    },
    set textContent(value) {
      this.innerHTML = value;
    },
  };
  const field = { name: 'title', type: 'text', value: '', closest: () => null };
  const form = {
    dataset: { form: 'create' },
    elements: [field],
    querySelector: (selector) => (selector === '.draft-status' ? status : null),
    querySelectorAll: () => [],
    prepend() {},
  };
  attachDraft(form);
  await settle();
  field.value = '提交成功后需要清除的账号草稿';
  saveDraft(form, true);
  await settle();
  const read = async () =>
    (await transport(origin + '/api/drafts?key=create:new', { headers: { cookie } })).json();
  assert.equal((await read()).content.fields.title[0], field.value);
  clearDraft(form);
  await settle();
  assert.deepEqual(
    requests.find((request) => request.method === 'DELETE'),
    { method: 'DELETE', status: 200 },
  );
  assert.equal((await read()).content, null);
});

for (const change of ['account', 'route', 'list', 'cursor', 'filter', 'cancel'])
  test(`分页在 ${change} 变化后丢弃晚到的响应`, async (t) => {
    const response = Promise.withResolvers();
    globals(t, { fetch: () => response.promise });
    Object.assign(S, {
      me: { id: 'a' },
      currentHash: '#mine',
      tasks: [],
      taskNextCursor: 'cursor-1',
      filter: '全部',
    });
    let renders = 0;
    const loader = createPageLoader({
      items: () => S.tasks,
      cursor: () => S.taskNextCursor,
      path: (cursor) => `/api/tasks?cursor=${cursor}&filter=${S.filter}`,
      apply(page) {
        S.taskNextCursor = page.nextCursor;
      },
      render() {
        renders++;
      },
    });
    const pending = loader.load();
    if (change === 'account') S.me = { id: 'b' };
    if (change === 'route') S.routeGeneration++;
    if (change === 'list') S.tasks = [];
    if (change === 'cursor') S.taskNextCursor = 'cursor-2';
    if (change === 'filter') S.filter = '待提交';
    if (change === 'cancel') cancelPageLoads();
    response.resolve(Response.json({ items: [{ id: 'private-a' }], nextCursor: null }));
    await pending;
    assert.deepEqual(S.tasks, []);
    assert.equal(renders, 0);
  });

test('分页重复点击只请求一次，并去除页内和跨页重复项', async (t) => {
  const response = Promise.withResolvers();
  let requests = 0;
  globals(t, {
    fetch: () => {
      requests++;
      return response.promise;
    },
  });
  S.tasks = [{ id: 'one' }];
  S.taskNextCursor = 'next';
  const loader = createPageLoader({
    items: () => S.tasks,
    cursor: () => S.taskNextCursor,
    path: (c) => '/api/page?' + c,
    apply(p) {
      S.taskNextCursor = p.nextCursor;
    },
    render() {},
  });
  const pending = loader.load();
  await loader.load();
  response.resolve(
    Response.json({ items: [{ id: 'one' }, { id: 'two' }, { id: 'two' }], nextCursor: null }),
  );
  await pending;
  assert.equal(requests, 1);
  assert.deepEqual(
    S.tasks.map((i) => i.id),
    ['one', 'two'],
  );
});

test('API 保留状态、错误码和详情，旧账号的 401 不退出新账号', async (t) => {
  globals(t, {
    fetch: async () =>
      Response.json(
        { error: '版本不同', code: 'task_revision_conflict', details: { revision: 2 } },
        { status: 409 },
      ),
  });
  await assert.rejects(
    api('/api/test'),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === 'task_revision_conflict' &&
      error.details.revision === 2,
  );
  const response = Promise.withResolvers();
  globalThis.fetch = () => response.promise;
  S.me = { id: 'a' };
  const pending = api('/api/test');
  const current = { id: 'b' };
  S.me = current;
  response.resolve(Response.json({ error: '过期' }, { status: 401 }));
  await assert.rejects(pending, (error) => error.status === 401);
  assert.equal(S.me, current);
});

for (const choice of ['local', 'remote'])
  test(`草稿冲突暂停输入、排队保存和删除，只有选择 ${choice} 后才能继续`, async (t) => {
    let revision = 0,
      content = null,
      writes = [],
      click;
    const firstPut = Promise.withResolvers();
    const storage = new Map();
    const status = { textContent: '', innerHTML: '', setAttribute() {} };
    const field = { name: 'title', type: 'text', value: '', closest: () => null };
    const form = {
      dataset: { form: 'create', id: 'conflict-' + choice },
      elements: [field],
      querySelector(selector) {
        return selector === '.draft-status' ? status : null;
      },
      querySelectorAll() {
        return [];
      },
      prepend() {},
    };
    const dialog = {
      addEventListener(type, handler) {
        if (type === 'click') click = handler;
      },
      close() {},
    };
    globals(t, {
      document: { createElement: () => status, querySelector: () => dialog, addEventListener() {} },
      window: { addEventListener() {} },
      sessionStorage: {
        getItem: (k) => storage.get(k),
        setItem: (k, v) => storage.set(k, v),
        removeItem: (k) => storage.delete(k),
      },
      fetch: async (url, options = {}) => {
        if (!options.method)
          return Response.json({ revision, content, updatedAt: new Date().toISOString() });
        if (options.method === 'PUT') {
          const input = JSON.parse(options.body);
          writes.push(input.expectedRevision);
          if (writes.length === 1) await firstPut.promise;
          if (input.expectedRevision !== revision) return Response.json({}, { status: 409 });
          content = input.content;
          revision++;
          return Response.json({ revision });
        }
        assert.fail('冲突期间不应删除账号草稿');
      },
    });
    S.me = { id: 'draft-user' };
    attachDraft(form);
    registerDraftEvents();
    await delay(0);
    field.value = '设备A';
    saveDraft(form, true);
    await delay(0);
    field.value = '设备A排队';
    saveDraft(form, true);
    content = { fields: { title: ['设备B'] }, slots: [], files: [] };
    revision = 1;
    firstPut.resolve();
    await delay(0);
    await delay(0);
    assert.match(status.innerHTML, /data-draft-choice/);
    field.value = '设备A继续输入';
    saveDraft(form, true);
    await delay(0);
    assert.deepEqual(writes, [0]);
    assert.equal(content.fields.title[0], '设备B');
    const choiceButton = { dataset: { draftChoice: choice }, closest: () => form };
    click({ target: { closest: () => choiceButton } });
    await delay(0);
    assert.equal(
      choice === 'local' ? content.fields.title[0] : field.value,
      choice === 'local' ? '设备A继续输入' : '设备B',
    );
    assert.deepEqual(writes, choice === 'local' ? [0, 1] : [0]);
    // Separate key verifies that finishing a form cannot delete the other device's conflict.
    field.value = 'A再次修改';
    saveDraft(form, true);
    await delay(0);
    revision++;
    field.value = '下一次冲突';
    saveDraft(form, true);
    await delay(0);
    const count = writes.length;
    clearDraft(form);
    await delay(0);
    assert.equal(writes.length, count);
  });

for (const scenario of ['save', 'delete', 'conflict'])
  test(`晚到的草稿读取不能覆盖 ${scenario} 后的账号版本`, async (t) => {
    const initialRead = Promise.withResolvers();
    const storage = new Map();
    let reads = 0,
      revision = 0,
      content = null,
      click;
    const writes = [];
    function makeForm() {
      const status = {
        innerHTML: '',
        get textContent() {
          return this.innerHTML;
        },
        set textContent(value) {
          this.innerHTML = value;
        },
        setAttribute() {},
      };
      const field = { name: 'title', type: 'text', value: '', closest: () => null };
      const form = {
        dataset: { form: 'create', id: `late-read-${scenario}` },
        elements: [field],
        querySelector: (selector) => (selector === '.draft-status' ? status : null),
        querySelectorAll: () => [],
        prepend() {},
      };
      return { form, field, status };
    }
    const dialog = {
      addEventListener(type, handler) {
        if (type === 'click') click = handler;
      },
      close() {},
    };
    globals(t, {
      document: {
        createElement: () => ({ setAttribute() {} }),
        querySelector: () => dialog,
        addEventListener() {},
      },
      window: { addEventListener() {} },
      sessionStorage: {
        getItem: (key) => storage.get(key),
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      fetch: async (url, options = {}) => {
        if (!options.method) {
          reads++;
          const snapshot = { revision, content, updatedAt: new Date().toISOString() };
          if (reads === (scenario === 'delete' ? 2 : 1)) await initialRead.promise;
          return Response.json(snapshot);
        }
        const expected =
          options.method === 'PUT'
            ? JSON.parse(options.body).expectedRevision
            : Number(new URL(url, 'http://localhost').searchParams.get('revision'));
        writes.push({ method: options.method, expected });
        if (expected !== revision) return Response.json({}, { status: 409 });
        content = options.method === 'PUT' ? JSON.parse(options.body).content : null;
        revision = options.method === 'PUT' ? revision + 1 : 0;
        return Response.json({ revision });
      },
    });
    S.me = { id: `late-read-user-${scenario}` };
    const first = makeForm();
    attachDraft(first.form);
    registerDraftEvents();
    await delay(0);
    if (scenario === 'conflict') {
      revision = 1;
      content = { fields: { title: ['另一设备'] }, slots: [], files: [] };
    }
    first.field.value = '本机第一版';
    saveDraft(first.form, true);
    await delay(0);
    await delay(0);
    let selected = first;
    if (scenario === 'delete') {
      selected = makeForm();
      attachDraft(selected.form);
      await delay(0);
      clearDraft(first.form);
      await delay(0);
      assert.equal(content, null);
    }
    initialRead.resolve();
    await delay(0);
    await delay(0);
    if (scenario === 'conflict') {
      const button = { dataset: { draftChoice: 'local' }, closest: () => first.form };
      click({ target: { closest: () => button } });
    } else {
      selected.field.value = '本机第二版';
      saveDraft(selected.form, true);
    }
    await delay(0);
    await delay(0);
    assert.equal(content.fields.title[0], scenario === 'conflict' ? '本机第一版' : '本机第二版');
    assert.equal(writes.at(-1).expected, scenario === 'delete' ? 0 : 1);
    assert.doesNotMatch(selected.status.innerHTML, /data-draft-choice/);
  });
