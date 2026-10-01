import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { testRuntime } from './sites-test-runtime.mjs';
import { openStore } from '../server/store.mjs';
import { encodePassword } from '../server/password.mjs';
const privateDirectory = process.argv[2];
const migrationKey = 'synthetic-migration-key-only-for-local-tests';
const { runtime, db } = await testRuntime({ SITES_MIGRATION_KEY: migrationKey });
const session = randomUUID();
async function send(path, bytes, key, authorization = migrationKey) {
  const url = new URL('https://migration.test/api/sites/import/' + path);
  url.searchParams.set('session', session);
  if (key) url.searchParams.set('key', key);
  const response = await runtime.dispatchFetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + authorization },
    body: bytes,
  });
  return { status: response.status, body: await response.json() };
}
try {
  let data;
  if (privateDirectory) data = JSON.parse(await readFile(privateDirectory + '/data.json', 'utf8'));
  else {
    const source = openStore(':memory:'),
      user = randomUUID();
    source
      .prepare(
        'INSERT INTO users (id,name,role,created_at,student_id,status,access_role) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        user,
        '合成测试账号',
        'admin',
        new Date().toISOString(),
        'PB25000999',
        'approved',
        'minister',
      );
    source
      .prepare('INSERT INTO credentials VALUES (?,?,?)')
      .run('PB25000999', user, await encodePassword('synthetic-password-123'));
    const tables = source
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'assistant_material_chunks_fts*' ORDER BY name",
      )
      .all()
      .map(({ name }) => {
        const columns = [
          'rowid',
          ...source
            .prepare(`PRAGMA table_info("${name}")`)
            .all()
            .map((column) => column.name),
        ];
        return {
          name,
          columns,
          rows: source
            .prepare(`SELECT rowid,* FROM "${name}"`)
            .all()
            .map((row) => columns.map((column) => row[column])),
        };
      });
    source.close();
    data = {
      format: 'ustc-publicity-sites-import',
      schemaVersion: 28,
      tables,
      attachments: [],
      previews: [],
    };
  }
  const bytes = JSON.stringify(data);
  assert.equal((await send('start', bytes, undefined, 'invalid-key')).status, 404);
  const started = await send('start', bytes);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal((await send('finish', JSON.stringify({ digest: 'invalid' }))).status, 409);
  for (const file of [
    ...data.attachments.map((file) => ({ ...file, key: 'uploads/' + file.stored_name })),
    ...(data.previews || []),
  ]) {
    const bytes = await readFile(privateDirectory + '/' + file.key);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    assert.equal((await send('file', bytes, file.key)).status, 200);
  }
  const finished = await send('finish', JSON.stringify({ digest: started.body.digest }));
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  for (const table of data.tables)
    assert.equal(
      (await db.prepare(`SELECT COUNT(*) AS n FROM "${table.name}"`).first()).n,
      table.rows.length,
      table.name,
    );
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  assert.equal((await send('start', bytes)).status, 409);
  if (!privateDirectory) {
    const response = await runtime.dispatchFetch('https://migration.test/api/web/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: 'PB25000999', password: 'synthetic-password-123' }),
    });
    assert.equal(response.status, 200, 'legacy scrypt hashes remain usable');
  }
  console.log(
    'Sites import verified: all table counts, foreign keys, original hashes, empty-site gate and credential compatibility' +
      (privateDirectory ? ' (local private backup)' : ''),
  );
} finally {
  await runtime.dispose();
}
