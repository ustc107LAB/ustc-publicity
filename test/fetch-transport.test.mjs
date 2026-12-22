import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { createFetchTransport } from '../server/fetch-transport.mjs';
import { body } from '../server/http-body.mjs';
import { beginNdjsonStream, writeNdjsonEvent } from '../server/assistant-stream.mjs';

test('platform Request transport preserves JSON, cookies, errors and origin checks', async () => {
  const transport = createFetchTransport(async (req, res) => {
    res.setHeader('Set-Cookie', ['one=1; HttpOnly', 'two=2; Secure']);
    return { method: req.method, input: await body(req), cookie: req.headers.cookie };
  });
  const response = await transport.fetch(
    new Request('https://site.example/api/test', {
      method: 'POST',
      headers: {
        origin: 'https://site.example',
        'content-type': 'application/json',
        cookie: 'original=session',
      },
      body: JSON.stringify({ value: '中文' }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), ['one=1; HttpOnly', 'two=2; Secure']);
  assert.deepEqual(await response.json(), {
    method: 'POST',
    input: { value: '中文' },
    cookie: 'original=session',
  });
  const denied = await transport.fetch(
    new Request('https://site.example/api/test', {
      method: 'POST',
      headers: { origin: 'https://other.example', 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(denied.status, 403);
  assert.match((await denied.json()).error, /跨站/);
});

test('platform response applies stream backpressure and cancellation to the producer', async () => {
  let produced = 0;
  let stopped = false;
  const transport = createFetchTransport(async (_req, res) => {
    beginNdjsonStream(res);
    try {
      for (let index = 0; index < 100; index++) {
        if (res.destroyed) break;
        produced++;
        await writeNdjsonEvent(res, { index, value: 'x'.repeat(128 * 1024) });
      }
      res.end();
    } finally {
      stopped = true;
    }
    return { __handled: true };
  });
  const response = await transport.fetch(new Request('https://site.example/api/stream'));
  await delay(10);
  assert.ok(produced <= 2, `producer buffered ${produced} large events`);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  for (let index = 0; index < 20 && !stopped; index++) await delay(5);
  assert.equal(stopped, true);
  assert.ok(produced < 100);
});

test('original business dispatcher works directly as a Function without a listening server', async (t) => {
  const parent = resolve('.audit/native-sites-20261016/fetch-fixtures');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'run-'));
  const app = createApp({
    demo: true,
    uploadDir: join(directory, 'uploads'),
    httpServerFactory: createFetchTransport,
  });
  t.after(() => {
    app.close();
    app.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(app.server.listen, undefined);
  async function request(path, cookie, method = 'GET', data) {
    const response = await app.server.fetch(
      new Request('http://127.0.0.1' + path, {
        method,
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          ...(cookie ? { cookie } : {}),
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      { remoteAddr: { hostname: '127.0.0.1' } },
    );
    return {
      response,
      status: response.status,
      data: response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : new Uint8Array(await response.arrayBuffer()),
      cookie: response.headers.getSetCookie()[0]?.split(';')[0],
    };
  }
  const minister = await request('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await request('/api/web/demo', '', 'POST', { account: 'member-b' });
  assert.equal(minister.status, 200);
  assert.equal(member.status, 200);
  assert.equal((await request('/api/tasks')).status, 401);
  const payload = {
    title: '平台内任务',
    description: '通过 Fetch 入口执行原业务',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 2 }],
  };
  assert.equal((await request('/api/tasks', member.cookie, 'POST', payload)).status, 403);
  const created = await request('/api/tasks', minister.cookie, 'POST', payload);
  assert.equal(created.status, 200);
  const detail = (await request('/api/tasks/' + created.data.id, member.cookie)).data;
  const claim = await request(
    '/api/slots/' + detail.slots[0].id + '/claim',
    member.cookie,
    'POST',
    {},
  );
  assert.equal(claim.status, 200);
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    'base64',
  );
  assert.equal(
    (
      await request('/api/claims/' + claim.data.id + '/submit', member.cookie, 'POST', {
        note: '完整交付',
        link: '',
        hours: 2,
        attachments: [{ name: 'preview.png', type: 'image/png', data: image.toString('base64') }],
      })
    ).status,
    200,
  );
  const submitted = (await request('/api/tasks/' + detail.id, minister.cookie)).data.slots[0]
    .claims[0].submissions[0];
  const download = await request('/api/attachments/' + submitted.attachments[0].id, member.cookie);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(download.data), image);
  assert.equal(
    (
      await request('/api/claims/' + claim.data.id + '/review', minister.cookie, 'POST', {
        decision: 'approved',
        submissionId: submitted.id,
      })
    ).status,
    200,
  );
  const backup = await request('/api/admin/backups/latest', minister.cookie);
  assert.equal(backup.status, 200);
  assert.equal(backup.response.headers.get('content-type'), 'application/zip');
  assert.ok(backup.data.length > 1000);
});
