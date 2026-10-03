import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseOffice } from 'officeparser';
import {
  ensureMaterialIndexes,
  retrieveIndexedMaterials,
} from '../server/assistant-material-index.mjs';
import { createStatements, openStore, seedDemo } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('工作资料附件会本地解析、分块检索并保留章节位置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-material-index-'));
  const uploadDir = join(dir, 'uploads');
  mkdirSync(uploadDir);
  const db = openStore(':memory:');
  seedDemo(db);
  const statements = createStatements(db);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const source = await parseOffice(
    Buffer.from('# 推送排版规范\n正文统一使用十五像素字号，发布前必须检查错别字。'),
    { fileType: 'md' },
  );
  const document = await source.to('docx');
  const materialId = randomUUID();
  const attachmentId = randomUUID();
  const storedName = attachmentId + '.docx';
  writeFileSync(join(uploadDir, storedName), document.value);
  const timestamp = new Date().toISOString();
  statements.run(
    'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    materialId,
    'requirement',
    '推送排版手册',
    '宣传推送的统一规范。',
    '',
    'minister',
    timestamp,
    timestamp,
  );
  statements.run(
    'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
    attachmentId,
    storedName,
    '推送排版手册.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    document.value.length,
    'a'.repeat(64),
    timestamp,
    'minister',
  );
  statements.run('INSERT INTO work_material_attachments VALUES (?,?,0)', materialId, attachmentId);

  const status = await ensureMaterialIndexes({ db, ...statements }, uploadDir, materialId);
  assert.deepEqual(status, [{ attachmentId, status: 'ready' }]);
  const results = retrieveIndexedMaterials(statements, '推送发布前字号和错别字怎么检查？');
  assert.equal(results[0].id, materialId);
  assert.match(results[0].excerpts.map((item) => item.content).join('\n'), /十五像素字号/);
  assert.match(results[0].excerpts[0].location, /章节|正文/);
});

test('资料解析 Worker 不继承父进程的 input-type 标志', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'publicity-worker-flags-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = await parseOffice(Buffer.from('# 校对规范\n发布前检查标题与正文。'), {
    fileType: 'md',
  });
  const document = await source.to('docx');
  const path = join(root, '规范.docx');
  writeFileSync(path, document.value);
  const moduleUrl = new URL('../server/assistant-material-index.mjs', import.meta.url).href;
  const script = `import { parseInWorker } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await parseInWorker(process.argv[1], '.docx')));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script, path],
    { timeout: 15000 },
  );
  assert.match(
    JSON.parse(stdout)
      .map((chunk) => chunk.content)
      .join('\n'),
    /检查标题与正文/,
  );
});

test('部长可强制重建失败的资料索引，普通账号不能读取状态或发起重建', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'publicity-reindex-api-'));
  const uploadDir = join(root, 'uploads');
  const app = createApp({
    demo: true,
    database: ':memory:',
    uploadDir,
    llmApiKey: 'index-dummy-key',
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, cookie, method = 'GET', data) {
    const response = await fetch(base + path, {
      method,
      headers: { Cookie: cookie || '', Origin: base, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const minister = (await request('/api/web/demo', '', 'POST', { account: 'minister' })).cookie;
  const staff = (await request('/api/web/demo', '', 'POST', { account: 'member-a' })).cookie;
  const source = await parseOffice(Buffer.from('# 推送规范\n重建索引后应重新读取正文与标题。'), {
    fileType: 'md',
  });
  const document = await source.to('docx');
  const created = await request('/api/materials', minister, 'POST', {
    category: 'requirement',
    title: '索引恢复测试',
    description: '隔离资料',
    attachments: [
      {
        name: '规范.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: Buffer.from(document.value).toString('base64'),
      },
    ],
  });
  assert.equal(created.status, 200);
  const file = app.db
    .prepare(
      'SELECT a.* FROM attachments a JOIN work_material_attachments ma ON ma.attachment_id=a.id WHERE ma.work_material_id=?',
    )
    .get(created.body.id);
  const filePath = join(uploadDir, file.stored_name);
  assert.equal(
    (await request('/api/assistant/material-index', minister)).body.files.find(
      (item) => item.attachmentId === file.id,
    ).status,
    'ready',
  );
  writeFileSync(filePath, 'PK damaged document');
  for (const path of ['/api/materials/reindex', '/api/assistant/material-index'])
    assert.equal(
      (
        await request(
          path,
          staff,
          path.endsWith('reindex') ? 'POST' : 'GET',
          path.endsWith('reindex') ? {} : undefined,
        )
      ).status,
      403,
    );
  assert.equal(
    app.db.prepare('SELECT status FROM assistant_material_files WHERE attachment_id=?').get(file.id)
      .status,
    'ready',
  );
  const failed = await request('/api/materials/reindex', minister, 'POST', {});
  assert.equal(failed.status, 200);
  const failedFile = failed.body.files.find((item) => item.attachmentId === file.id);
  assert.equal(failedFile.status, 'failed');
  assert.equal(failedFile.chunks, 0);
  assert.match(failedFile.error, /无法解析/);
  assert.equal(
    (await request('/api/assistant/material-index', minister)).body.files.find(
      (item) => item.attachmentId === file.id,
    ).status,
    'failed',
  );
  writeFileSync(filePath, document.value);
  const restored = await request('/api/materials/reindex', minister, 'POST', {});
  assert.equal(restored.status, 200);
  const restoredFile = restored.body.files.find((item) => item.attachmentId === file.id);
  assert.equal(restoredFile.status, 'ready');
  assert.ok(restoredFile.chunks > 0);
  assert.match(
    retrieveIndexedMaterials(createStatements(app.db), '重新读取正文与标题')[0]
      .excerpts.map((item) => item.content)
      .join('\n'),
    /重新读取正文与标题/,
  );
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('两字索引能检索早于最近2000片段的正文，长短词组合也能召回', (t) => {
  const db = openStore(':memory:');
  seedDemo(db);
  t.after(() => db.close());
  const s = createStatements(db);
  const timestamp = new Date().toISOString();
  const materialId = randomUUID(),
    attachmentId = randomUUID();
  s.run(
    'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    materialId,
    'requirement',
    '历史规范',
    '',
    '',
    'minister',
    timestamp,
    timestamp,
  );
  s.run(
    'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
    attachmentId,
    attachmentId + '.docx',
    '历史规范.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    1,
    'a'.repeat(64),
    timestamp,
    'minister',
  );
  s.run('INSERT INTO work_material_attachments VALUES (?,?,0)', materialId, attachmentId);
  const add = (content) =>
    s.run(
      'INSERT INTO assistant_material_chunks (id,material_id,attachment_id,source_name,location,content,created_at) VALUES (?,?,?,?,?,?,?)',
      randomUUID(),
      materialId,
      attachmentId,
      '历史规范.docx',
      '正文',
      content,
      timestamp,
    );
  add('海报需要注意文字排版。AI设计结束后，投稿前检查标题。');
  for (let i = 0; i < 2100; i++) add('活动新闻应客观记录现场采访信息，避免使用夸张表述。');
  for (const question of ['海报', '排版', 'AI', '海报有哪些排版要求？']) {
    const result = retrieveIndexedMaterials(s, question);
    assert.equal(result[0]?.id, materialId, question);
    assert.ok(
      result[0].excerpts.some((item) => item.content.includes('海报需要')),
      question,
    );
    assert.ok(result[0].excerpts.length <= 6);
  }
  assert.deepEqual(retrieveIndexedMaterials(s, ''), []);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
