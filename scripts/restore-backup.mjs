import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzip } from '../server/archive.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const usage = `
用法：
  node scripts/restore-backup.mjs --input <备份.zip> --confirm-restore [--database <数据库路径>] [--uploads <附件目录>]

默认目标：data/production.sqlite 与 data/uploads/

恢复前必须先停止宣传部协作台服务。脚本会校验 ZIP、数据库完整性和每个附件，
并将当前数据库与附件移动到同级的 backup-before-restore-<时间>/，以便人工回滚。
`;

function argumentsFrom(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--confirm-restore') result.confirm = true;
    else if (['--input', '--database', '--uploads'].includes(value)) {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw Error(value + ' 缺少值');
      result[value.slice(2)] = argv[++index];
    } else throw Error('不支持的参数：' + value);
  }
  return result;
}

function fileFromBackup(files, name) {
  const value = files.get(name);
  if (!value) throw Error('备份缺少 ' + name);
  return value;
}

function validateManifest(files) {
  let manifest;
  try {
    manifest = JSON.parse(fileFromBackup(files, 'manifest.json').toString('utf8'));
  } catch {
    throw Error('备份清单无法读取');
  }
  if (manifest?.format !== 'ustc-publicity-backup-v1' || !Array.isArray(manifest.attachments))
    throw Error('不是宣传部协作台生成的完整备份');
  const database = fileFromBackup(files, 'database.sqlite');
  if (
    manifest.database?.file !== 'database.sqlite' ||
    manifest.database.bytes !== database.length ||
    manifest.database.sha256 !== hash(database)
  )
    throw Error('备份数据库校验失败');
  const attachments = new Map();
  for (const attachment of manifest.attachments) {
    if (
      typeof attachment?.file !== 'string' ||
      !/^uploads\/[a-f0-9-]{36}\.[a-z0-9]{1,10}$/.test(attachment.file) ||
      attachments.has(attachment.file)
    )
      throw Error('备份附件清单不合法');
    attachments.set(attachment.file, attachment);
    const content = fileFromBackup(files, attachment.file);
    if (attachment.bytes !== content.length || attachment.sha256 !== hash(content))
      throw Error('备份附件校验失败：' + attachment.file);
  }
  const expected = new Set(['manifest.json', 'database.sqlite', ...attachments.keys()]);
  if (files.size !== expected.size || [...files.keys()].some((name) => !expected.has(name)))
    throw Error('备份含有未声明的文件');
  return { database, attachments };
}

function validateDatabase(path, attachments) {
  const db = new DatabaseSync(path);
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get();
    if (integrity.integrity_check !== 'ok') throw Error('备份数据库完整性检查失败');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw Error('备份数据库关联检查失败');
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    for (const name of [
      'users',
      'tasks',
      'slots',
      'claims',
      'submissions',
      'attachments',
      'events',
    ])
      if (!tables.has(name)) throw Error('备份数据库缺少数据表：' + name);
    const rows = db.prepare('SELECT stored_name,sha256,size FROM attachments').all();
    if (rows.length !== attachments.size) throw Error('数据库与附件清单数量不一致');
    for (const row of rows) {
      const name = 'uploads/' + row.stored_name;
      const attachment = attachments.get(name);
      if (!attachment) throw Error('数据库引用的附件不在备份中：' + row.stored_name);
      if (attachment.bytes !== row.size || attachment.sha256 !== row.sha256)
        throw Error('数据库与附件校验信息不一致：' + row.stored_name);
    }
  } finally {
    db.close();
  }
}

function moveIfExists(from, to) {
  if (existsSync(from)) renameSync(from, to);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function main() {
  const args = argumentsFrom(process.argv.slice(2));
  if (!args.input || !args.confirm) throw Error(usage);
  const input = resolve(args.input);
  if (!existsSync(input)) throw Error('找不到备份文件：' + input);
  const database = resolve(args.database || 'data/production.sqlite');
  const uploads = resolve(args.uploads || join(dirname(database), 'uploads'));
  const parent = dirname(database),
    databaseName = basename(database);
  mkdirSync(parent, { recursive: true });

  const files = unzip(readFileSync(input));
  const { database: databaseBytes, attachments } = validateManifest(files);
  const stage = mkdtempSync(join(parent, '.restore-stage-'));
  const stagedDatabase = join(stage, 'production.sqlite');
  const stagedUploads = join(stage, 'uploads');
  try {
    writeFileSync(stagedDatabase, databaseBytes, { flag: 'wx' });
    mkdirSync(stagedUploads);
    for (const name of attachments.keys()) {
      const relative = name.slice('uploads/'.length);
      writeFileSync(join(stagedUploads, relative), fileFromBackup(files, name), { flag: 'wx' });
    }
    validateDatabase(stagedDatabase, attachments);

    const rollback = join(parent, 'backup-before-restore-' + timestamp());
    mkdirSync(rollback);
    try {
      moveIfExists(database, join(rollback, databaseName));
      moveIfExists(database + '-wal', join(rollback, databaseName + '-wal'));
      moveIfExists(database + '-shm', join(rollback, databaseName + '-shm'));
      moveIfExists(uploads, join(rollback, 'uploads'));
      renameSync(stagedDatabase, database);
      renameSync(stagedUploads, uploads);
    } catch (error) {
      // Keep a partial replacement aside and put the former live data back whenever possible.
      try {
        const priorDatabase = join(rollback, databaseName),
          priorUploads = join(rollback, 'uploads'),
          priorWal = join(rollback, databaseName + '-wal'),
          priorShm = join(rollback, databaseName + '-shm');
        if (existsSync(priorDatabase)) {
          moveIfExists(database, join(rollback, 'failed-restored-' + databaseName));
          moveIfExists(priorDatabase, database);
        }
        // The WAL and SHM files belong to the original database state; restore them
        // too so committed transactions that lived only in the WAL are not lost.
        moveIfExists(priorWal, database + '-wal');
        moveIfExists(priorShm, database + '-shm');
        if (existsSync(priorUploads)) {
          moveIfExists(uploads, join(rollback, 'failed-restored-uploads'));
          moveIfExists(priorUploads, uploads);
        }
      } catch {
        // The rollback path is printed below so no data is silently discarded.
      }
      throw Error('恢复未完成；原数据或中间文件仍在 ' + rollback + '。' + error.message);
    }
    console.log('恢复完成。恢复前数据保存在：' + rollback);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message || String(error));
  process.exitCode = 1;
}
