import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createQoderBindings } from '../functions/native/adapter.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { createPlatformBlobs } from '../functions/native/blobs.mjs';
import { createNativeTestClient } from './native-test-client.mjs';

test('actual Supabase 2.57.4 SDK preserves tenant headers, conditional updates and private Storage bytes', async () => {
  const instance = '11111111-1111-4111-8111-111111111111',
    client = createNativeTestClient();
  const objects = new Map(),
    methods = [];
  const bindings = createQoderBindings(
    new Request('https://site.example/api/config', {
      headers: { 'x-instance-id': instance, cookie: 'private-app-session=must-not-leak' },
    }),
    {
      createClient,
      env: (name) =>
        ({ SUPABASE_URL: 'https://platform.example', SUPABASE_ANON_KEY: 'fixture-key' })[name],
      async fetch(request) {
        const url = new URL(request.url);
        methods.push(request.method + ' ' + url.pathname);
        assert.equal(url.origin, 'https://platform.example');
        assert.equal(request.headers.get('x-instance-id'), instance);
        assert.equal(request.headers.get('authorization'), 'Bearer fixture-key');
        assert.equal(request.headers.get('cookie'), null);
        if (url.pathname.startsWith('/storage/v1/object/attachments')) {
          const key = url.pathname.slice('/storage/v1/object/attachments/'.length);
          if (request.method === 'POST') {
            objects.set(key, Buffer.from(await request.arrayBuffer()));
            return Response.json({ Id: key, Key: 'attachments/' + key });
          }
          if (request.method === 'GET')
            return new Response(objects.get(key), {
              headers: { 'content-type': 'application/octet-stream' },
            });
          if (request.method === 'DELETE') {
            for (const key of (await request.json()).prefixes) objects.delete(key);
            return Response.json([]);
          }
        }
        assert.ok(url.pathname.startsWith('/rest/v1/'));
        let query = client.from(url.pathname.split('/').at(-1));
        if (request.method === 'POST') {
          const value = await request.json();
          query = url.searchParams.has('on_conflict')
            ? query.upsert(value, {
                ignoreDuplicates: request.headers.get('prefer').includes('ignore-duplicates'),
              })
            : query.insert(value);
        } else if (request.method === 'PATCH') query = query.update(await request.json());
        else if (request.method === 'DELETE') query = query.delete();
        for (const [key, value] of url.searchParams) {
          if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key))
            continue;
          const split = value.indexOf('.'),
            operation = value.slice(0, split),
            raw = value.slice(split + 1);
          const typed =
            operation === 'is' && raw === 'null' ? null : /^-?\d+$/.test(raw) ? Number(raw) : raw;
          query = query[operation](key, typed);
        }
        const order = url.searchParams.get('order');
        if (order) query.order(order.split('.')[0]);
        if (url.searchParams.has('limit'))
          query.range(
            Number(url.searchParams.get('offset') || 0),
            Number(url.searchParams.get('offset') || 0) + Number(url.searchParams.get('limit')) - 1,
          );
        const result = await query.select();
        if (result.error) return Response.json(result.error, { status: 409 });
        if (request.headers.get('accept')?.includes('vnd.pgrst.object+json')) {
          if (!result.data.length)
            return Response.json(
              { code: 'PGRST116', details: 'The result contains 0 rows' },
              { status: 406 },
            );
          return Response.json(result.data[0]);
        }
        return Response.json(result.data);
      },
    },
  );
  const store = createPlatformStore(bindings.supabase),
    lease = await store.acquire();
  await lease.commit(Buffer.from('real SDK snapshot'), {});
  await lease.release();
  assert.equal((await store.readDatabase(await store.readHead())).toString(), 'real SDK snapshot');
  const empty = await bindings.supabase
    .from('publicity_native_workspaces')
    .update({ revision: 999 })
    .eq('revision', -1)
    .select()
    .maybeSingle();
  assert.equal(empty.error, null);
  assert.equal(empty.data, null);
  const blobs = createPlatformBlobs(bindings.supabase, instance),
    bytes = Buffer.from('真实 SDK 字节往返');
  const part = await blobs.put(bytes);
  assert.deepEqual(await blobs.get(part), bytes);
  await blobs.remove([part.key]);
  assert.equal(objects.size, 0);
  assert.ok(methods.includes('DELETE /storage/v1/object/attachments'));
});
