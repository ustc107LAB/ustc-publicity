import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { nativeTestAssetBlobs, nativeTestRuntime } from '../scripts/native-test-workspace.mjs';
import { createNativeTestClient } from './native-test-client.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { unzip } from '../server/archive.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
  'base64',
);

test('a failed import commit retains the previous database and every live attachment object', async () => {
  const core = await nativeTestRuntime();
  function fixture() {
    let failCommit = false;
    const client = createNativeTestClient({
      beforeOperation({ table, operation, values }) {
        if (
          failCommit &&
          table === 'publicity_native_workspaces' &&
          operation === 'update' &&
          values.snapshot_id !== undefined
        )
          return { message: 'audit injected platform commit failure' };
      },
    });
    const objects = new Map();
    let serial = 0;
    const blobs = {
      ...nativeTestAssetBlobs(),
      chunkBytes: 4 * 1024 * 1024,
      async put(bytes) {
        const key = 'object-' + serial++;
        objects.set(key, Buffer.from(bytes));
        return { key, size: bytes.length, sha256: sha(bytes) };
      },
      async get(part) {
        const bytes = objects.get(part.key);
        if (!bytes) throw Object.assign(Error('fixture: platform object missing'), { status: 503 });
        return bytes;
      },
      async remove(keys) {
        for (const key of keys) objects.delete(key);
      },
    };
    async function call(path, cookie = '', method = 'GET', data) {
      const handler = core.createNativeHandler({
        bindings: () => ({ supabase: client, blobs }),
        appOptions: { demo: true },
      });
      const response = await handler(
        new Request('http://127.0.0.1' + path, {
          method,
          headers: {
            origin: 'http://127.0.0.1',
            'content-type': 'application/json',
            ...(cookie ? { cookie } : {}),
          },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        }),
        { remoteAddr: { hostname: '127.0.0.1' } },
      );
      const body = response.headers.get('content-type')?.includes('json')
        ? await response.json()
        : Buffer.from(await response.arrayBuffer());
      return {
        status: response.status,
        data: body,
        cookie: response.headers.getSetCookie()[0]?.split(';')[0],
      };
    }
    return {
      client,
      objects,
      call,
      setFail: (value) => {
        failCommit = value;
      },
    };
  }
  const source = fixture(),
    target = fixture();
  const from = await source.call('/api/web/demo', '', 'POST', { account: 'minister' });
  const archive = unzip((await source.call('/api/admin/backups/latest', from.cookie)).data);
  const manifest = JSON.parse(archive.get('manifest.json').toString());
  const minister = await target.call('/api/web/demo', '', 'POST', { account: 'minister' });
  const member = await target.call('/api/web/demo', '', 'POST', { account: 'member-b' });
  const task = await target.call('/api/tasks', minister.cookie, 'POST', {
    title: 'Import must preserve this on failure',
    description: 'Existing data',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '文案', capacity: 1, hours: 1 }],
  });
  const detail = await target.call('/api/tasks/' + task.data.id, member.cookie);
  const claim = await target.call(
    '/api/slots/' + detail.data.slots[0].id + '/claim',
    member.cookie,
    'POST',
    {},
  );
  const submitted = await target.call(
    '/api/claims/' + claim.data.id + '/submit',
    member.cookie,
    'POST',
    {
      note: '原有附件',
      link: '',
      hours: 1,
      attachments: [{ name: 'keep.png', type: 'image/png', data: PNG.toString('base64') }],
    },
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  const full = (await target.call('/api/tasks/' + task.data.id, minister.cookie)).data;
  const attachment = full.slots[0].claims[0].submissions[0].attachments[0];
  assert.deepEqual(
    (await target.call('/api/attachments/' + attachment.id, member.cookie)).data,
    PNG,
  );
  const store = createPlatformStore(target.client);
  const oldHead = await store.readHead();
  const oldKeys = Object.values(oldHead.files).flatMap((file) =>
    file.chunks.map((part) => part.key),
  );
  assert.ok(oldKeys.length > 0);
  const chunks = {};
  for (const name of ['database.sqlite']) {
    const bytes = archive.get(name),
      parts = [];
    for (let offset = 0; offset < bytes.length; offset += 512 * 1024) {
      const stored = await target.call('/api/native/import/parts', minister.cookie, 'POST', {
        data: bytes.subarray(offset, offset + 512 * 1024).toString('base64'),
      });
      assert.equal(stored.status, 200);
      parts.push(stored.data);
    }
    chunks[name] = parts;
  }
  const before = await store.readHead();
  target.setFail(true);
  const imported = await target.call('/api/native/import', minister.cookie, 'POST', {
    confirm: true,
    manifest,
    chunks,
  });
  target.setFail(false);
  const after = await store.readHead();
  const downloaded = await target.call('/api/attachments/' + attachment.id, member.cookie);
  assert.equal(imported.status, 503);
  assert.equal(before.snapshot_id, after.snapshot_id);
  assert.deepEqual(
    oldKeys.filter((key) => !target.objects.has(key)),
    [],
    'A failed commit must retain every object referenced by the current database',
  );
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.data, PNG);
});
