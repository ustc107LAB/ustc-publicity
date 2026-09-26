import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';

test('drafts survive a restart, remain private, and can be cleared', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-drafts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'workspace.sqlite');
  async function start() {
    const app = createApp({ demo: true, database, uploadDir: join(dir, 'uploads') });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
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
    async function stop() {
      app.close();
      await new Promise((resolve) => app.server.close(resolve));
      app.db.close();
    }
    return { app, request, login, stop };
  }
  let f = await start();
  const a = await f.login('minister');
  const b = await f.login('member-a');
  const path = '/api/drafts?key=create%3Anew';
  const content = {
    fields: { title: ['海报草稿'], description: ['待补充'] },
    slots: [],
    files: ['参考图.png'],
  };
  assert.equal((await f.request(path, null)).status, 401);
  assert.equal((await f.request('/api/drafts?key=wrong', a)).status, 400);
  assert.equal(
    (await f.request(path, a, 'PUT', { content: { ...content, files: [12] } })).status,
    400,
  );
  const first = await f.request(path, a, 'PUT', { content, expectedRevision: 0 });
  assert.equal(first.status, 200);
  assert.equal(first.data.revision, 1);
  assert.equal(
    (await f.request(path, a, 'PUT', { content: { ...content, files: [] }, expectedRevision: 0 }))
      .status,
    409,
  );
  assert.equal((await f.request(path, a)).data.revision, 1);
  assert.equal(
    (await f.request(path, a, 'PUT', { content, expectedRevision: 1 })).data.revision,
    2,
  );
  assert.equal((await f.request(path, b)).data.content, null);
  await f.stop();
  f = await start();
  const a2 = await f.login('minister');
  assert.deepEqual((await f.request(path, a2)).data.content, content);
  assert.equal((await f.request(path + '&revision=1', a2, 'DELETE')).status, 409);
  assert.equal((await f.request(path + '&revision=2', a2, 'DELETE')).status, 200);
  assert.equal((await f.request(path, a2)).data.content, null);
  await f.stop();
});
