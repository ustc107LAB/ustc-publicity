import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server/app.mjs';
import { openStore, seedDemo } from '../server/store.mjs';
import { decryptAssistantApiKey } from '../server/assistant-credentials.mjs';
const secret = 'account-browser-fixture-encryption-secret';

test('account browser credentials are encrypted, private, validated and revocable without server fallback', async (t) => {
  let outbound = 0;
  const app = createApp({
    demo: true,
    database: ':memory:',
    assistantCredentialKey: secret,
    llmApiKey: 'shared-fixture-never-exposed',
    llmFetch: async () => {
      outbound++;
      throw Error('unexpected provider call');
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const value = await response.json();
    return { status: response.status, value, headers: response.headers };
  }
  async function login(account) {
    return (await request('/api/web/demo', null, 'POST', { account })).headers
      .get('set-cookie')
      .split(';')[0];
  }
  const owner = await login('member-b'),
    other = await login('minister');
  const settings = '/api/assistant/settings',
    credentials = '/api/assistant/browser-credentials';
  const input = {
    transport: 'browser',
    apiKey: 'account-fixture-key',
    baseUrl: 'https://api.llm.ustc.edu.cn/v1',
    model: 'test',
  };
  assert.equal((await request(credentials, null, 'POST', {})).status, 401);
  const saved = await request(settings, owner, 'PUT', input);
  assert.equal(saved.status, 200);
  assert.equal(saved.value.source, 'browser');
  assert.ok(!JSON.stringify(saved.value).includes(input.apiKey));
  const row = () =>
    app.db.prepare('SELECT * FROM assistant_browser_settings WHERE user_id=?').get('member-b');
  assert.ok(!row().api_key_ciphertext.includes(input.apiKey));
  assert.equal(decryptAssistantApiKey(row().api_key_ciphertext, secret), input.apiKey);
  const privateConfig = await request(credentials, owner, 'POST', {});
  assert.equal(privateConfig.value.apiKey, input.apiKey);
  assert.equal(privateConfig.headers.get('cache-control'), 'no-store');
  assert.equal((await request(credentials, other, 'POST', { userId: 'member-b' })).status, 409);
  assert.notEqual((await request(credentials, owner)).status, 200);
  assert.ok(!JSON.stringify((await request(settings, other)).value).includes(input.apiKey));
  for (const change of [
    { baseUrl: 'https://evil.example/v1' },
    { baseUrl: 'https://api.llm.ustc.edu.cn/other', apiKey: '' },
    { answerStyle: 'invalid' },
    { baseUrl: 'https://user@api.llm.ustc.edu.cn/v1' },
  ]) {
    assert.equal((await request(settings, owner, 'PUT', { ...input, ...change })).status, 400);
    assert.equal(row().revision, privateConfig.value.revision);
  }
  const updated = await request(settings, owner, 'PUT', { ...input, apiKey: '', model: 'updated' });
  assert.equal(updated.status, 200);
  assert.equal(decryptAssistantApiKey(row().api_key_ciphertext, secret), input.apiKey);
  await request(settings, owner, 'PUT', { transport: 'server' });
  assert.equal(row().enabled, 0);
  assert.equal((await request(credentials, owner, 'POST', {})).status, 409);
  assert.ok(
    !JSON.stringify((await request(settings, owner)).value).includes(
      'shared-fixture-never-exposed',
    ),
  );
  await request(settings, owner, 'PUT', { ...input, apiKey: '' });
  assert.equal(row().enabled, 1);
  const revision = row().revision;
  assert.notEqual(revision, privateConfig.value.revision);
  assert.equal(
    (await request(settings, owner, 'PUT', { preferencesOnly: true, shareHistory: false })).status,
    200,
  );
  assert.equal(row().revision, revision);
  const chat = { question: 'test', stream: true };
  assert.equal((await request('/api/assistant/chat', owner, 'POST', chat)).status, 409);
  assert.equal(
    (
      await request('/api/assistant/chat', owner, 'POST', {
        ...chat,
        transport: 'browser',
        browserRevision: privateConfig.value.revision,
      })
    ).status,
    409,
  );
  assert.equal((await request(settings + '/test', owner, 'POST', {})).status, 409);
  assert.equal(
    (await request(settings, owner, 'PUT', { ...input, transport: undefined })).status,
    409,
  );
  await request('/api/logout', owner, 'POST', {});
  assert.equal((await request(credentials, owner, 'POST', {})).status, 401);
  const second = await login('member-b');
  assert.equal((await request(credentials, second, 'POST', {})).value.apiKey, input.apiKey);
  assert.equal((await request('/api/assistant/browser-settings', other, 'DELETE', {})).status, 200);
  assert.ok(row());
  await request('/api/assistant/browser-settings', second, 'DELETE', {});
  assert.equal(row(), undefined);
  assert.equal((await request(credentials, second, 'POST', {})).status, 409);
  assert.equal(
    (
      await request('/api/assistant/chat', second, 'POST', {
        ...chat,
        transport: 'browser',
        browserRevision: revision,
      })
    ).status,
    409,
  );
  assert.equal(outbound, 0);
});

test('version 8 migration preserves existing records and creates account credentials with cascading ownership', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-account-migration-'));
  const path = join(dir, 'fixture.sqlite');
  let db;
  try {
    db = openStore(path);
    seedDemo(db);
    db.prepare('INSERT INTO assistant_provider_settings VALUES (?,?,?,?,?)').run(
      'member-b',
      'existing-cipher',
      'https://example.com/v1',
      'old-model',
      'old-date',
    );
    const users = db.prepare('SELECT * FROM users ORDER BY id').all();
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
    db.exec('DROP TABLE assistant_browser_settings; PRAGMA user_version=8');
    db.close();
    db = null;
    db = openStore(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 26);
    assert.deepEqual(db.prepare('SELECT * FROM users ORDER BY id').all(), users);
    const upgradedTasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
    assert.deepEqual(
      upgradedTasks.map(({ original_creator_id, original_creator_name, ...rest }) => rest),
      tasks.map(({ original_creator_id, original_creator_name, ...rest }) => rest),
    );
    assert.ok(upgradedTasks.every((task) => task.original_creator_id === task.created_by));
    assert.equal(
      db.prepare('SELECT api_key_ciphertext FROM assistant_provider_settings').get()
        .api_key_ciphertext,
      'existing-cipher',
    );
    assert.ok(
      db
        .prepare('PRAGMA foreign_key_list(assistant_browser_settings)')
        .all()
        .some((r) => r.table === 'users' && r.on_delete === 'CASCADE'),
    );
    db.close();
    db = null;
    db = openStore(path);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assistant_browser_settings').get().n, 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 9 preferences migrate to unlimited without losing saved choices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-preferences-migration-'));
  const path = join(dir, 'fixture.sqlite');
  let db;
  try {
    db = openStore(path);
    seedDemo(db);
    db.exec(`DROP TABLE assistant_preferences;
      CREATE TABLE assistant_preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        answer_style TEXT NOT NULL DEFAULT 'balanced' CHECK(answer_style IN ('concise','balanced','detailed')),
        custom_instructions TEXT NOT NULL DEFAULT '',
        share_materials INTEGER NOT NULL DEFAULT 1 CHECK(share_materials IN (0,1)),
        share_live_data INTEGER NOT NULL DEFAULT 1 CHECK(share_live_data IN (0,1)),
        share_history INTEGER NOT NULL DEFAULT 1 CHECK(share_history IN (0,1)),
        updated_at TEXT NOT NULL
      );
      INSERT INTO assistant_preferences VALUES
        ('member-b','detailed','先给结论',0,1,0,'2026-09-01T00:00:00Z');
      PRAGMA user_version=9;`);
    db.close();
    db = null;
    db = openStore(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 26);
    assert.deepEqual(
      { ...db.prepare('SELECT * FROM assistant_preferences').get() },
      {
        user_id: 'member-b',
        answer_style: 'detailed',
        custom_instructions: '先给结论',
        share_materials: 0,
        share_live_data: 1,
        share_history: 0,
        vision_enabled: 0,
        updated_at: '2026-09-01T00:00:00Z',
      },
    );
    db.prepare(
      "UPDATE assistant_preferences SET answer_style='unlimited' WHERE user_id='member-b'",
    ).run();
    assert.equal(
      db.prepare('SELECT answer_style FROM assistant_preferences').get().answer_style,
      'unlimited',
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
