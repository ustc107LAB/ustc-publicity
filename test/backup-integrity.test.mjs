import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync } from 'fflate';
import { createBackupService } from '../server/backup-service.mjs';
import { openStore, seedDemo, createStatements } from '../server/store.mjs';
import { zip, unzip } from '../server/archive.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
test('ZIP 条目伪报解压长度时在解压上限内拒绝，不信任压缩包声明', () => {
  const malicious = zip([['oversized.txt', Buffer.alloc(1024 * 1024, 65)]]);
  const end = malicious.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const central = malicious.readUInt32LE(end + 16);
  malicious.writeUInt32LE(1, central + 24);
  assert.throws(() => unzip(malicious), /备份条目过大或不完整/);
});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publicity-backup-integrity-'));
  const uploadDir = join(dir, 'uploads');
  mkdirSync(uploadDir);
  const db = openStore(join(dir, 'source.sqlite'));
  seedDemo(db);
  const s = createStatements(db);
  const bytes = Buffer.from('附件内容');
  writeFileSync(join(uploadDir, '12345678-1234-4234-9234-123456789abc.txt'), bytes);
  s.run(
    'INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?)',
    'backup-attachment',
    '12345678-1234-4234-9234-123456789abc.txt',
    '资料.txt',
    'text/plain',
    bytes.length,
    digest(bytes),
    new Date().toISOString(),
    'minister',
  );
  const service = createBackupService({ db, all: s.all, uploadDir });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dir, uploadDir, db, service, bytes };
}
test('文件数据库由 Worker 快照备份，附件与数据库哈希校验后可完整恢复', async (t) => {
  const { dir, db, service, bytes } = fixture(t);
  const task = db.prepare('SELECT id,title FROM tasks LIMIT 1').get();
  const backup = await service.createAt(join(dir, 'backup.zip'));
  const entries = unzipSync(readFileSync(backup.path));
  assert.ok(backup.size < backup.manifest.database.bytes, '数据库使用 ZIP deflate 压缩');
  assert.equal(backup.manifest.database.sha256, digest(entries['database.sqlite']));
  assert.equal(
    backup.manifest.attachments[0].sha256,
    digest(entries['uploads/12345678-1234-4234-9234-123456789abc.txt']),
  );
  const target = join(dir, 'restored.sqlite'),
    uploads = join(dir, 'restored-uploads');
  execFileSync(
    process.execPath,
    [
      'scripts/restore-backup.mjs',
      '--input',
      backup.path,
      '--database',
      target,
      '--uploads',
      uploads,
      '--confirm-restore',
    ],
    { encoding: 'utf8' },
  );
  const restored = openStore(target);
  try {
    assert.equal(
      restored.prepare('SELECT title FROM tasks WHERE id=?').get(task.id).title,
      task.title,
    );
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    restored.close();
  }
  assert.deepEqual(readFileSync(join(uploads, '12345678-1234-4234-9234-123456789abc.txt')), bytes);
});
test('损坏备份恢复被拒绝，原数据库及附件不被覆盖', async (t) => {
  const { dir, service, bytes } = fixture(t);
  const backup = await service.createAt(join(dir, 'backup.zip'));
  const entries = unzipSync(readFileSync(backup.path));
  entries['uploads/12345678-1234-4234-9234-123456789abc.txt'] = Buffer.from('篡改附件');
  const broken = join(dir, 'broken.zip');
  writeFileSync(broken, zipSync(entries));
  const target = join(dir, 'existing.sqlite'),
    uploads = join(dir, 'existing-uploads');
  const targetDb = openStore(target);
  seedDemo(targetDb);
  targetDb.close();
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'keep.txt'), bytes);
  const before = readFileSync(target);
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        'scripts/restore-backup.mjs',
        '--input',
        broken,
        '--database',
        target,
        '--uploads',
        uploads,
        '--confirm-restore',
      ],
      { stdio: 'pipe' },
    ),
  );
  assert.deepEqual(readFileSync(target), before);
  assert.deepEqual(readFileSync(join(uploads, 'keep.txt')), bytes);
});
test('备份失败不删除已有同名归档；缺失附件不会发布残缺备份', async (t) => {
  const { dir, uploadDir, service } = fixture(t);
  const output = join(dir, 'existing.zip'),
    previous = Buffer.from('previous archive');
  writeFileSync(output, previous);
  await assert.rejects(service.createAt(output), (error) => error.code === 'EEXIST');
  assert.deepEqual(readFileSync(output), previous);
  rmSync(join(uploadDir, '12345678-1234-4234-9234-123456789abc.txt'));
  const missing = join(dir, 'missing.zip');
  await assert.rejects(service.createAt(missing), (error) => error.status === 410);
  assert.equal(existsSync(missing), false);
  await assert.rejects(service.createAt(output), (error) => error.status === 410);
  assert.deepEqual(readFileSync(output), previous);
});
