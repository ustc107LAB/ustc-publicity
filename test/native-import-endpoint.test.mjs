import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { zip, unzip } from '../server/archive.mjs';
import { createNativeTestWorkspace } from '../scripts/native-test-workspace.mjs';
import { createSiteCall, importBackup } from '../scripts/import-native-backup.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const directory = resolve('.audit/native-sites-20261016/import-endpoint-fixture');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
  'base64',
);

async function demoSession(workspace, account) {
  const response = await fetch(workspace.base + '/functions/v1/app/api/web/demo', {
    method: 'POST',
    headers: { origin: workspace.base, 'content-type': 'application/json' },
    body: JSON.stringify({ account }),
  });
  if (response.status !== 200) throw Error('演示登录失败：' + (await response.text()));
  await response.arrayBuffer();
  return response.headers.get('set-cookie').split(';')[0];
}

async function raw(workspace, cookie, method, path, payload) {
  const response = await fetch(workspace.base + '/functions/v1/app' + path, {
    method,
    headers: {
      origin: workspace.base,
      cookie,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const type = response.headers.get('content-type') || '';
  return {
    status: response.status,
    data: type.includes('json') ? await response.json() : await response.arrayBuffer(),
  };
}

// One schema version behind, exactly like an archive produced by the previous release.
function downgrade(archive) {
  const files = unzip(archive);
  const temporary = join(directory, 'schema-28.sqlite');
  writeFileSync(temporary, files.get('database.sqlite'));
  const db = new DatabaseSync(temporary);
  db.exec('DROP TABLE IF EXISTS assistant_material_bigrams_fts; PRAGMA user_version=28;');
  db.close();
  const database = readFileSync(temporary);
  const manifest = JSON.parse(files.get('manifest.json').toString());
  manifest.database.bytes = database.length;
  manifest.database.sha256 = digest(database);
  files.set('database.sqlite', database);
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  return { archive: zip([...files]), files, manifest };
}

async function uploadParts(call, files, manifest) {
  const { partBytes } = await call('GET', '/api/native/import');
  const chunks = {};
  for (const name of ['database.sqlite', ...manifest.attachments.map((item) => item.file)]) {
    const bytes = files.get(name);
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += partBytes) {
      const part = bytes.subarray(offset, offset + partBytes);
      parts.push(
        await call('POST', '/api/native/import/parts', {
          data: Buffer.from(part).toString('base64'),
        }),
      );
    }
    chunks[name] = parts;
  }
  return chunks;
}

test('a complete backup streams into another platform workspace, migrates and replaces every account', async (t) => {
  mkdirSync(directory, { recursive: true });
  const source = await createNativeTestWorkspace({ demo: true });
  const target = await createNativeTestWorkspace({ demo: true });
  t.after(async () => {
    await source.close();
    await target.close();
  });
  const minister = await demoSession(source, 'minister');
  const member = await demoSession(source, 'member-b');
  const origin = createSiteCall({ base: source.base, cookie: minister });
  const submit = createSiteCall({ base: source.base, cookie: member });
  const created = await origin('POST', '/api/tasks', {
    title: '需要迁移的宣传任务',
    description: '带附件的原始交付',
    deadline: new Date(Date.now() + 86400000).toISOString(),
    slots: [{ name: '摄影', capacity: 1, hours: 2 }],
  });
  const detail = await origin('GET', '/api/tasks/' + created.id);
  const claimed = await submit('POST', '/api/slots/' + detail.slots[0].id + '/claim', {});
  await submit('POST', '/api/claims/' + claimed.id + '/submit', {
    note: '原图交付',
    link: '',
    hours: 2,
    attachments: [{ name: 'preview.png', type: 'image/png', data: PNG.toString('base64') }],
  });
  const backup = downgrade(await origin('GET', '/api/admin/backups/latest'));
  assert.equal(backup.manifest.attachments.length, 1);
  assert.ok(backup.files.get('database.sqlite').length > 100000);

  const targetMinister = await demoSession(target, 'minister');
  const targets = createSiteCall({ base: target.base, cookie: targetMinister });
  const before = await targets('GET', '/api/native/import');
  const { current, ...limits } = before;
  assert.deepEqual(limits, {
    partBytes: 512 * 1024,
    maxDatabaseBytes: 64 * 1024 * 1024,
    maxAttachments: 2000,
    schemaVersion: 29,
  });
  assert.deepEqual(current, { users: 3, tasks: 3, attachments: 0 });
  const junior = await raw(
    target,
    await demoSession(target, 'member-b'),
    'GET',
    '/api/native/import',
  );
  assert.equal(junior.status, 403);
  const unconfirmed = await raw(target, targetMinister, 'POST', '/api/native/import', {
    manifest: backup.manifest,
    chunks: {},
  });
  assert.equal(unconfirmed.status, 400);
  assert.match(unconfirmed.data.error, /显式确认/);

  // A digest mismatch is rejected before the live connection is replaced, so the
  // workspace keeps serving its own data.
  const tampered = JSON.parse(JSON.stringify(backup.manifest));
  tampered.attachments[0].sha256 = digest(Buffer.concat([PNG, Buffer.from('x')]));
  const rejected = await raw(target, targetMinister, 'POST', '/api/native/import', {
    confirm: true,
    manifest: tampered,
    chunks: await uploadParts(targets, backup.files, tampered),
  });
  assert.equal(rejected.status, 409);
  assert.match(rejected.data.error, /摘要不符/);
  assert.equal(
    (await targets('GET', '/api/tasks')).some((task) => task.id === created.id),
    false,
  );
  assert.equal((await targets('GET', '/api/native/import')).current.attachments, 0);

  const report = await importBackup({ archive: backup.archive, call: targets });
  assert.equal(report.ok, true);
  assert.equal(report.relogin, true);
  assert.equal(report.schemaVersion, 29);
  assert.equal(report.attachments, backup.manifest.attachments.length);
  assert.equal(report.counts.attachments, backup.manifest.attachments.length);
  assert.equal(report.counts.users, 3);

  // The source session authenticates on the target now; the target's own does not.
  const migrated = createSiteCall({ base: target.base, cookie: minister });
  const imported = await migrated('GET', '/api/tasks/' + created.id);
  assert.equal(imported.title, '需要迁移的宣传任务');
  const attachment = imported.slots[0].claims[0].submissions[0].attachments[0];
  assert.deepEqual(Buffer.from(await migrated('GET', '/api/attachments/' + attachment.id)), PNG);
  assert.equal((await raw(target, targetMinister, 'GET', '/api/me')).status, 401);
  assert.equal(target.app.db.prepare('PRAGMA user_version').get().user_version, 29);
  assert.ok(
    target.app.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get('assistant_material_bigrams_fts'),
  );
  assert.deepEqual((await migrated('GET', '/api/native/import')).current, {
    users: 3,
    tasks: 4,
    attachments: 1,
  });
});
