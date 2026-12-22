import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createQoderBindings } from '../functions/native/adapter.mjs';
import { withNativeContext } from '../functions/native/context.mjs';
import * as fs from '../functions/native/fs.mjs';

test('native platform binding keeps tenant routing server-side and rejects redirects and other hosts', async () => {
  let transport;
  let observed;
  const instanceId = '11111111-1111-4111-8111-111111111111';
  const bindings = createQoderBindings(
    new Request('https://site.example/api/config', {
      headers: { 'x-instance-id': instanceId, cookie: 'publicity_session=private' },
    }),
    {
      createClient(url, key, options) {
        transport = options.global.fetch;
        return { url, key };
      },
      env(name) {
        return { SUPABASE_URL: 'https://db.example', SUPABASE_ANON_KEY: 'fixture-key' }[name];
      },
      async fetch(request) {
        observed = request;
        return new Response('{}');
      },
    },
  );
  assert.equal(bindings.instanceId, instanceId);
  await transport('https://db.example/rest/v1/publicity_native_workspaces', {
    headers: {
      cookie: 'secret',
      authorization: 'attacker',
      'x-instance-id': 'attacker',
      'x-qsites-origin': 'attacker',
    },
  });
  assert.equal(observed.headers.get('x-instance-id'), instanceId);
  assert.equal(observed.headers.get('authorization'), 'Bearer fixture-key');
  assert.equal(observed.headers.get('cookie'), null);
  assert.equal(observed.headers.get('x-qsites-origin'), null);
  await assert.rejects(transport('https://other.example/rest/v1/users'), /destination/);
  await assert.rejects(transport('https://db.example/auth/v1/token'), /destination/);
});

test('native virtual files stream bounded chunks, roundtrip exactly, and isolate concurrent workspaces', async () => {
  const objects = new Map();
  const blobs = {
    chunkBytes: 16384,
    async put(bytes) {
      assert.ok(bytes.length <= 16384);
      const key = createHash('sha256').update(bytes).digest('hex');
      objects.set(key, Buffer.from(bytes));
      return { key, size: bytes.length };
    },
    async get(chunk) {
      return objects.get(chunk.key);
    },
  };
  const source = Buffer.alloc(100000);
  for (let index = 0; index < source.length; index++) source[index] = index % 251;
  let manifest;
  await withNativeContext({ blobs }, async () => {
    fs.mkdirSync('/workspace/uploads/.pending', { recursive: true });
    const handle = await fs.open('/workspace/uploads/.pending/upload.part', 'wx');
    await handle.write(source.subarray(0, 33333));
    await handle.write(source.subarray(33333));
    await handle.close();
    await fs.rename('/workspace/uploads/.pending/upload.part', '/workspace/uploads/final.png');
    assert.equal(fs.statSync('/workspace/uploads/final.png').size, source.length);
    assert.deepEqual(await fs.readFile('/workspace/uploads/final.png'), source);
    manifest = fs.fileManifest();
    assert.equal(Object.keys(manifest).length, 1);
  });
  await Promise.all([
    withNativeContext({ blobs }, async () => {
      fs.initializeFiles(manifest);
      await Promise.resolve();
      const chunks = [];
      for await (const chunk of fs.createReadStream('/workspace/uploads/final.png'))
        chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), source);
      await fs.unlink('/workspace/uploads/final.png');
      assert.equal(fs.existsSync('/workspace/uploads/final.png'), false);
    }),
    withNativeContext({ blobs }, async () => {
      fs.mkdirSync('/workspace/uploads', { recursive: true });
      assert.equal(fs.existsSync('/workspace/uploads/final.png'), false);
      await fs.writeFile('/workspace/uploads/other.png', Buffer.from('other'));
      assert.deepEqual(await fs.readFile('/workspace/uploads/other.png'), Buffer.from('other'));
    }),
  ]);
});
