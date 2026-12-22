import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zip } from '../server/archive.mjs';
import * as importNativeBackup from '../scripts/import-native-backup.mjs';
import { prohibitedRuntimeImports } from '../scripts/build-native-site.mjs';

const root = resolve(import.meta.dirname, '..');
const restoreScript = join(root, 'scripts/restore-backup.mjs');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

const TABLES = `
CREATE TABLE users(id TEXT PRIMARY KEY);
CREATE TABLE tasks(id TEXT PRIMARY KEY);
CREATE TABLE slots(id TEXT PRIMARY KEY);
CREATE TABLE claims(id TEXT PRIMARY KEY);
CREATE TABLE submissions(id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id));
CREATE TABLE attachments(id TEXT PRIMARY KEY, stored_name TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL);
CREATE TABLE events(id TEXT PRIMARY KEY);
`;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ustc-scripts-audit-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // Windows can briefly retain a database file opened by a spawned process.
      if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
    }
  });
  return dir;
}

function sqliteBytes(path, schema) {
  const db = new DatabaseSync(path);
  try {
    db.exec(schema);
  } finally {
    db.close();
  }
  return readFileSync(path);
}

function restoreBackupArchive(dir, database) {
  const manifest = {
    format: 'ustc-publicity-backup-v1',
    createdAt: new Date().toISOString(),
    database: { file: 'database.sqlite', bytes: database.length, sha256: digest(database) },
    attachments: [],
  };
  const backup = join(dir, 'backup.zip');
  writeFileSync(
    backup,
    zip([
      ['manifest.json', JSON.stringify(manifest)],
      ['database.sqlite', database],
    ]),
  );
  return backup;
}

function runRestore(args) {
  return spawnSync(process.execPath, [restoreScript, ...args, '--confirm-restore'], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('restore rejects a backup database with dangling foreign keys before replacing live data', (t) => {
  const dir = tempDir(t);
  const database = sqliteBytes(
    join(dir, 'dangling.sqlite'),
    TABLES +
      `PRAGMA foreign_keys=OFF;
       INSERT INTO submissions(id, task_id) VALUES ('submission-1', 'missing-task');`,
  );
  const backup = restoreBackupArchive(dir, database);
  const target = join(dir, 'target.sqlite');
  const original = sqliteBytes(target, TABLES + `INSERT INTO tasks(id) VALUES ('live-task');`);
  const uploads = join(dir, 'uploads');
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'keep.txt'), 'keep');

  const result = runRestore(['--input', backup, '--database', target, '--uploads', uploads]);
  assert.notEqual(result.status, 0, 'restore must fail for a database with dangling foreign keys');
  assert.match(result.stderr, /关联检查/);
  assert.deepEqual(readFileSync(target), original);
  assert.equal(readFileSync(join(uploads, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('backup-before-restore-')),
    false,
  );
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('.restore-stage-')),
    false,
  );
});

test('restore rollback restores the original database, WAL and SHM after a failure following the swap', (t) => {
  const dir = tempDir(t);
  const backup = restoreBackupArchive(dir, sqliteBytes(join(dir, 'source.sqlite'), TABLES));
  const target = join(dir, 'live.sqlite');
  const originalDatabase = sqliteBytes(
    target,
    TABLES + `INSERT INTO tasks(id) VALUES ('before-restore');`,
  );
  const originalWal = Buffer.from('original-wal-bytes');
  const originalShm = Buffer.from('original-shm-bytes');
  writeFileSync(target + '-wal', originalWal);
  writeFileSync(target + '-shm', originalShm);

  // Make the uploads swap fail only after the staged database has been moved into
  // place: the destination's parent is a regular file, not a directory.
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not-a-directory');
  const uploads = join(blocker, 'uploads');

  const result = runRestore(['--input', backup, '--database', target, '--uploads', uploads]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /恢复未完成/);
  assert.deepEqual(readFileSync(target), originalDatabase);
  assert.deepEqual(readFileSync(target + '-wal'), originalWal);
  assert.deepEqual(readFileSync(target + '-shm'), originalShm);
  const rollbacks = readdirSync(dir).filter((name) => name.startsWith('backup-before-restore-'));
  assert.equal(rollbacks.length, 1);
  const rollbackEntries = readdirSync(join(dir, rollbacks[0]));
  assert(rollbackEntries.includes('failed-restored-live.sqlite'));
  assert(!rollbackEntries.includes('live.sqlite-wal'));
  assert(!rollbackEntries.includes('live.sqlite-shm'));
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('.restore-stage-')),
    false,
  );
});

test('successful restore moves the previous database, WAL, SHM and uploads into the rollback directory', (t) => {
  const dir = tempDir(t);
  const backup = restoreBackupArchive(dir, sqliteBytes(join(dir, 'source.sqlite'), TABLES));
  const target = join(dir, 'live.sqlite');
  const originalDatabase = sqliteBytes(
    target,
    TABLES + `INSERT INTO tasks(id) VALUES ('before-restore');`,
  );
  const originalWal = Buffer.from('success-wal-bytes');
  const originalShm = Buffer.from('success-shm-bytes');
  writeFileSync(target + '-wal', originalWal);
  writeFileSync(target + '-shm', originalShm);
  const uploads = join(dir, 'uploads');
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'old.txt'), 'old');

  const result = runRestore(['--input', backup, '--database', target, '--uploads', uploads]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /恢复完成/);
  assert.equal(existsSync(target + '-wal'), false);
  assert.equal(existsSync(target + '-shm'), false);
  const restored = new DatabaseSync(target);
  try {
    assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
  } finally {
    restored.close();
  }
  const rollbacks = readdirSync(dir).filter((name) => name.startsWith('backup-before-restore-'));
  assert.equal(rollbacks.length, 1);
  const folder = join(dir, rollbacks[0]);
  assert.deepEqual(readFileSync(join(folder, 'live.sqlite')), originalDatabase);
  assert.deepEqual(readFileSync(join(folder, 'live.sqlite-wal')), originalWal);
  assert.deepEqual(readFileSync(join(folder, 'live.sqlite-shm')), originalShm);
  assert.equal(readFileSync(join(folder, 'uploads', 'old.txt'), 'utf8'), 'old');
  assert.deepEqual(readdirSync(uploads), []);
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('.restore-stage-')),
    false,
  );
});

function archiveFixture(dir) {
  const database = sqliteBytes(join(dir, 'archive.sqlite'), TABLES);
  const attachmentName = 'uploads/12345678-1234-4234-9234-123456789abc.txt';
  const attachment = Buffer.from('attachment-bytes');
  const manifest = {
    format: 'ustc-publicity-backup-v1',
    createdAt: new Date().toISOString(),
    database: { file: 'database.sqlite', bytes: database.length, sha256: digest(database) },
    attachments: [
      {
        file: attachmentName,
        originalName: '资料.txt',
        mime: 'text/plain',
        bytes: attachment.length,
        sha256: digest(attachment),
      },
    ],
  };
  return { database, attachmentName, attachment, manifest };
}

test('archive prevalidation accepts a complete backup archive', (t) => {
  const dir = tempDir(t);
  const { database, attachmentName, attachment, manifest } = archiveFixture(dir);
  const archive = zip([
    ['manifest.json', JSON.stringify(manifest)],
    ['database.sqlite', database],
    [attachmentName, attachment],
  ]);
  const parsed = importNativeBackup.readArchive(archive);
  assert.deepEqual(parsed.manifest, manifest);
  assert.deepEqual(parsed.database, database);
  assert.deepEqual(parsed.files.get(attachmentName), attachment);
});

test('archive prevalidation rejects invalid database names, attachment paths, duplicates and missing fields', (t) => {
  const dir = tempDir(t);
  const { database, attachmentName, attachment, manifest } = archiveFixture(dir);
  const copy = () => JSON.parse(JSON.stringify(manifest));
  const pack = (m, extra = {}) =>
    zip([
      ['manifest.json', JSON.stringify(m)],
      ['database.sqlite', extra.database || database],
      ...(extra.files || [[attachmentName, attachment]]),
    ]);

  let invalid = copy();
  invalid.database.file = 'other.sqlite';
  assert.throws(() => importNativeBackup.readArchive(pack(invalid)), /不合法/);

  invalid = copy();
  delete invalid.database.file;
  assert.throws(() => importNativeBackup.readArchive(pack(invalid)), /不合法/);

  invalid = copy();
  const badPath = 'uploads/not-a-uuid.txt';
  invalid.attachments[0].file = badPath;
  assert.throws(
    () => importNativeBackup.readArchive(pack(invalid, { files: [[badPath, attachment]] })),
    /不合法/,
  );

  invalid = copy();
  invalid.attachments[0].file = '../escape.txt';
  assert.throws(() => importNativeBackup.readArchive(pack(invalid, { files: [] })), /不合法/);

  invalid = copy();
  invalid.attachments.push({ ...invalid.attachments[0] });
  assert.throws(() => importNativeBackup.readArchive(pack(invalid)), /不合法/);

  invalid = copy();
  delete invalid.attachments[0].sha256;
  assert.throws(() => importNativeBackup.readArchive(pack(invalid)), /不合法/);

  const notDatabase = Buffer.from('this is not a sqlite database');
  invalid = copy();
  invalid.attachments = [];
  invalid.database.bytes = notDatabase.length;
  invalid.database.sha256 = digest(notDatabase);
  assert.throws(
    () => importNativeBackup.readArchive(pack(invalid, { database: notDatabase, files: [] })),
    /SQLite/,
  );
});

test('archive rejected by prevalidation never contacts the target or uploads a chunk', async (t) => {
  const dir = tempDir(t);
  const { database, attachmentName, attachment, manifest } = archiveFixture(dir);
  manifest.database.file = 'wrong.sqlite';
  const archive = zip([
    ['manifest.json', JSON.stringify(manifest)],
    ['database.sqlite', database],
    [attachmentName, attachment],
  ]);
  const calls = [];
  const call = async (method, path) => {
    calls.push(method + ' ' + path);
    throw Error('unexpected target call');
  };
  await assert.rejects(() => importNativeBackup.importBackup({ archive, call }), /不合法/);
  assert.deepEqual(calls, []);
});

test('native build import guard rejects node:-prefixed prohibited modules and accepts safe imports', () => {
  const metafile = (paths) => ({
    outputs: {
      'functions/native-app.mjs': {
        imports: paths.map((path) => ({ path, kind: 'import-statement', external: true })),
      },
    },
  });
  assert.deepEqual(prohibitedRuntimeImports(metafile(['node:worker_threads'])), [
    'node:worker_threads',
  ]);
  assert.deepEqual(prohibitedRuntimeImports(metafile(['worker_threads'])), ['worker_threads']);
  assert.deepEqual(
    prohibitedRuntimeImports(
      metafile(['node:sqlite', 'node:fs', 'node:fs/promises', '@napi-rs/canvas', 'officeparser']),
    ),
    ['node:sqlite', 'node:fs', 'node:fs/promises', '@napi-rs/canvas', 'officeparser'],
  );
  assert.deepEqual(
    prohibitedRuntimeImports(
      metafile(['node:assert', 'node:crypto', 'node:buffer', 'node:zlib', 'react', './chunk.mjs']),
    ),
    [],
  );
});
