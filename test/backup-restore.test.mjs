import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { zip } from '../server/archive.mjs';
import { DatabaseSync } from 'node:sqlite';

const digest = (value) => createHash('sha256').update(value).digest('hex');

test('restore command validates and replaces a stopped workspace while retaining a rollback copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-restore-test-'));
  let target = '';
  try {
    const source = join(dir, 'source.sqlite'),
      sourceApp = createApp({
        database: source,
        demo: true,
        uploadDir: join(dir, 'source-uploads'),
      });
    sourceApp.db
      .prepare("UPDATE tasks SET title='来自备份的数据' WHERE id=(SELECT id FROM tasks LIMIT 1)")
      .run();
    const sourceBytes = Buffer.from(sourceApp.db.serialize());
    sourceApp.db.close();
    const manifest = {
      format: 'ustc-publicity-backup-v1',
      createdAt: new Date().toISOString(),
      database: { file: 'database.sqlite', bytes: sourceBytes.length, sha256: digest(sourceBytes) },
      attachments: [],
    };
    const backup = join(dir, 'backup.zip');
    writeFileSync(
      backup,
      zip([
        ['manifest.json', JSON.stringify(manifest)],
        ['database.sqlite', sourceBytes],
      ]),
    );

    target = join(dir, 'target.sqlite');
    const uploads = join(dir, 'target-uploads'),
      targetApp = createApp({ database: target, demo: true, uploadDir: uploads });
    targetApp.db
      .prepare("UPDATE tasks SET title='恢复前的数据' WHERE id=(SELECT id FROM tasks LIMIT 1)")
      .run();
    targetApp.db.close();
    writeFileSync(join(uploads, 'obsolete.txt'), 'old');

    const output = execFileSync(
      process.execPath,
      [
        'scripts/restore-backup.mjs',
        '--input',
        backup,
        '--database',
        target,
        '--uploads',
        uploads,
        '--confirm-restore',
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.match(output, /恢复完成/);
    const restored = new DatabaseSync(target);
    assert.equal(
      restored.prepare("SELECT COUNT(*) AS n FROM tasks WHERE title='来自备份的数据'").get().n,
      1,
    );
    restored.close();
    const rollback = readdirSync(dir).find((name) => name.startsWith('backup-before-restore-'));
    assert(rollback);
    assert(existsSync(join(dir, rollback, 'target.sqlite')));
    assert(existsSync(join(dir, rollback, 'uploads', 'obsolete.txt')));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // Windows can briefly retain the database file opened by the spawned restore process.
      if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
    }
  }
});
