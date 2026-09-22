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
