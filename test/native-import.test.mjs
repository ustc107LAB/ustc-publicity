import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import {
  createNativeTestWorkspace,
  nativeTestAssetBlobs,
  nativeTestRuntime,
} from '../scripts/native-test-workspace.mjs';
import { createNativeTestClient } from './native-test-client.mjs';

test('complete native backup can prepare a private import and restore accounts into another platform instance', async (t) => {
  const workspace = await createNativeTestWorkspace({ demo: true });
  t.after(() => workspace.close());
  const login = await fetch(workspace.base + '/functions/v1/app/api/web/demo', {
    method: 'POST',
    headers: { origin: workspace.base, 'content-type': 'application/json' },
    body: '{"account":"minister"}',
  });
  assert.equal(login.status, 200);
  await login.arrayBuffer();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await fetch(workspace.base + '/functions/v1/app/api/admin/backups/latest', {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const directory = resolve('.audit/native-sites-20261016/import-fixture');
  mkdirSync(directory, { recursive: true });
  const input = join(directory, 'complete.zip');
  writeFileSync(input, new Uint8Array(await response.arrayBuffer()));
  const result = spawnSync(
    process.execPath,
    [
      'scripts/prepare-native-import.mjs',
      '--input',
      input,
      '--instance-id',
      '01a120b2-b1bb-7c04-be78-60afc3b59c27',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(report.uploaded, false);
  assert.equal(report.counts.users, 3);
  const client = createNativeTestClient();
  const head = JSON.parse(readFileSync(join(report.prepared, 'workspace-head.json')));
  await client.from('publicity_native_workspaces').insert(head);
  const rows = readFileSync(join(report.prepared, 'snapshots.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  await client.from('publicity_native_snapshots').insert(rows);
  const objects = JSON.parse(readFileSync(join(report.prepared, 'objects.json')));
  const blobMap = new Map(
    objects.map((object) => [object.id, readFileSync(join(report.prepared, object.source))]),
  );
  const core = await nativeTestRuntime();
  const handler = core.createNativeHandler({
    bindings: () => ({
      supabase: client,
      blobs: {
        ...nativeTestAssetBlobs(),
        chunkBytes: 4 * 1024 * 1024,
        async get(chunk) {
          return blobMap.get(chunk.key);
        },
        async put() {
          throw Error('Unexpected write');
        },
      },
    }),
    appOptions: { demo: false, releaseVersion: 'restore-verification', releasedAt: '' },
  });
  const restored = await handler(
    new Request('https://native.example/api/me', {
      headers: { cookie: cookie.replace('publicity_demo_session=', 'publicity_session=') },
    }),
  );
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).accessRole, 'minister');
  assert.ok(report.prepared.startsWith(resolve('.audit/private-native-import')));
});
