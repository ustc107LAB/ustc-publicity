import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, seedDemo, createStatements } from '../server/store.mjs';

test('v28 文件库升级时回填两字索引，正文和标题更新及删除保持索引一致', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-bigrams-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'previous.sqlite');
  let db = openStore(path);
  try {
    seedDemo(db);
    const s = createStatements(db),
      timestamp = new Date().toISOString();
    s.run(
      'INSERT INTO work_materials (id,category,title,description,link,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
      'material',
      'requirement',
      '报纸规范',
      '',
      '',
      'minister',
      timestamp,
      timestamp,
    );
    s.run(
      'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
      'file',
      'file.docx',
      '文档.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      1,
      'a'.repeat(64),
      timestamp,
      'minister',
    );
    s.run('INSERT INTO work_material_attachments VALUES (?,?,0)', 'material', 'file');
    s.run(
      'INSERT INTO assistant_material_chunks (id,material_id,attachment_id,source_name,location,content,created_at) VALUES (?,?,?,?,?,?,?)',
      'chunk',
      'material',
      'file',
      '文档.docx',
      '正文',
      '海报排版',
      timestamp,
    );
    db.exec(
      `DROP TRIGGER assistant_material_bigrams_ai; DROP TRIGGER assistant_material_bigrams_ad; DROP TRIGGER assistant_material_bigrams_au; DROP TRIGGER assistant_material_bigrams_title; DROP TABLE assistant_material_bigrams_fts; PRAGMA user_version=28`,
    );
  } finally {
    db.close();
  }
  db = openStore(path);
  try {
    const count = (term) =>
      db
        .prepare(
          'SELECT count(*) n FROM assistant_material_bigrams_fts WHERE assistant_material_bigrams_fts MATCH ?',
        )
        .get(term).n;
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 29);
    assert.equal(count('海报'), 1);
    assert.equal(count('报纸'), 1);
    db.prepare('UPDATE assistant_material_chunks SET content=? WHERE id=?').run(
      '摄影构图',
      'chunk',
    );
    assert.equal(count('海报'), 0);
    assert.equal(count('摄影'), 1);
    db.prepare('UPDATE work_materials SET title=? WHERE id=?').run('新闻规范', 'material');
    assert.equal(count('报纸'), 0);
    assert.equal(count('新闻'), 1);
    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT rowid FROM assistant_material_bigrams_fts WHERE assistant_material_bigrams_fts MATCH ? LIMIT 120',
      )
      .all('摄影');
    assert.ok(
      plan.some((row) => /VIRTUAL TABLE INDEX/.test(row.detail)),
      JSON.stringify(plan),
    );
    db.prepare('DELETE FROM assistant_material_chunks WHERE id=?').run('chunk');
    assert.equal(count('摄影'), 0);
    assert.equal(count('新闻'), 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
