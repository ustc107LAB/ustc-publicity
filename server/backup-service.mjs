import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { crc32 as nativeCrc32, createDeflateRaw } from 'node:zlib';
import { runDocumentWorker } from './document-worker.mjs';
import { createConcurrencyLimit } from './concurrency-limit.mjs';

const attachmentListSql =
  'SELECT id,stored_name,original_name,mime,size,sha256 FROM attachments ORDER BY created_at,id';
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

function backupError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Node 22+ ships CRC-32 in zlib. The previous implementation walked every byte of every
// attachment in JavaScript to fill the same ZIP field, and that loop dominated backup CPU.
function crc32Start() {
  let crc = 0;
  return {
    update(buffer) {
      crc = nativeCrc32(buffer, crc);
    },
    digest() {
      return crc >>> 0;
    },
  };
}

function crc32(buffer) {
  return nativeCrc32(buffer) >>> 0;
}

// One streaming pass over a staged file yields both the ZIP CRC and the manifest digest,
// so the database snapshot never has to be held in memory as a whole.
async function fileChecksums(path) {
  const sha256 = createHash('sha256');
  let crc = 0;
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk);
    crc = nativeCrc32(chunk, crc);
    size += chunk.length;
  }
  return { size, crc: crc >>> 0, sha256: sha256.digest('hex') };
}

function safeEntryName(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 240 ||
    name.includes('\\') ||
    name.startsWith('/') ||
    name.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw Error('备份文件路径不合法');
  return name;
}

async function snapshotAttachment(source, destination, expected) {
  const digest = createHash('sha256');
  const crc = crc32Start();
  let size = 0;
  const inspect = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      digest.update(chunk);
      crc.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    createReadStream(source),
    inspect,
    createWriteStream(destination, { flags: 'wx' }),
  );
  if (size !== expected.size || digest.digest('hex') !== expected.sha256)
    throw backupError(409, `无法创建完整备份：附件 ${expected.original_name} 校验失败`);
  return { size, crc: crc.digest() };
}

function sameAttachments(left, right) {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.id === right[index]?.id &&
        item.stored_name === right[index]?.stored_name &&
        item.sha256 === right[index]?.sha256 &&
        item.size === right[index]?.size,
    )
  );
}

async function writeStoredZip(outputPath, entries) {
  const handle = await open(outputPath, 'wx', 0o600);
  let completed = false;
  const central = [];
  let offset = 0;
  const write = async (buffer) => {
    let position = 0;
    while (position < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, position, buffer.length - position);
      if (!bytesWritten) throw Error('备份写入失败');
      position += bytesWritten;
      offset += bytesWritten;
    }
  };
  try {
    for (const entry of entries) {
      const name = safeEntryName(entry.name);
      const nameBuffer = Buffer.from(name);
      const size = entry.buffer?.length ?? entry.size;
      const compressedSize = entry.compressedSize ?? size;
      const method = entry.compressedSize === undefined ? 0 : 8;
      const crc = entry.buffer ? crc32(entry.buffer) : entry.crc;
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 0xffffffff ||
        !Number.isSafeInteger(compressedSize) ||
        compressedSize < 0 ||
        compressedSize > 0xffffffff
      )
        throw Error('备份条目过大');
      const localOffset = offset;
      const local = Buffer.alloc(30 + nameBuffer.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressedSize, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(nameBuffer.length, 26);
      nameBuffer.copy(local, 30);
      await write(local);
      if (entry.buffer) await write(entry.buffer);
      else {
        for await (const chunk of createReadStream(entry.path)) await write(chunk);
      }
      const directory = Buffer.alloc(46 + nameBuffer.length);
      directory.writeUInt32LE(0x02014b50, 0);
      directory.writeUInt16LE(20, 4);
      directory.writeUInt16LE(20, 6);
      directory.writeUInt16LE(0, 8);
      directory.writeUInt16LE(method, 10);
      directory.writeUInt32LE(crc, 16);
      directory.writeUInt32LE(compressedSize, 20);
      directory.writeUInt32LE(size, 24);
      directory.writeUInt16LE(nameBuffer.length, 28);
      directory.writeUInt32LE(localOffset, 42);
      nameBuffer.copy(directory, 46);
      central.push(directory);
    }
    const directoryOffset = offset;
    for (const item of central) await write(item);
    const directorySize = offset - directoryOffset;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directorySize, 12);
    end.writeUInt32LE(directoryOffset, 16);
    await write(end);
    completed = true;
  } finally {
    await handle.close();
    if (!completed) await rm(outputPath, { force: true }).catch(() => {});
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

async function buildArchive({ db, all, uploadDir, outputPath }) {
  const stage = mkdtempSync(join(tmpdir(), 'ustc-publicity-backup-'));
  try {
    const initial = all(attachmentListSql);
    const staged = [];
    let totalBytes = 0;
    for (const attachment of initial) {
      totalBytes += Number(attachment.size);
      if (totalBytes > MAX_ARCHIVE_BYTES) throw backupError(413, '备份内容超过 1 GiB 安全上限');
      const stagedPath = join(stage, attachment.stored_name);
      let metadata;
      try {
        metadata = await snapshotAttachment(
          join(uploadDir, attachment.stored_name),
          stagedPath,
          attachment,
        );
      } catch (error) {
        if (error.code === 'ENOENT')
          throw backupError(410, `无法创建完整备份：附件 ${attachment.original_name} 已丢失`);
        throw error;
      }
      staged.push({ ...attachment, path: stagedPath, ...metadata });
    }
    const current = all(attachmentListSql);
    if (!sameAttachments(initial, current)) throw backupError(409, '备份期间附件发生变化，请重试');
    // VACUUM INTO writes a consistent, compacted snapshot straight to a file. The previous
    // db.serialize() copied the entire database into a Buffer first, so a large database
    // doubled its memory footprint before the archive was even written. The snapshot is
    // staged next to the attachments and streamed into the ZIP from there.
    const databasePath = join(stage, 'database.sqlite');
    const source = db
      .prepare('PRAGMA database_list')
      .all()
      .find((item) => item.name === 'main')?.file;
    if (source) {
      const snapshot = await runDocumentWorker(
        new URL('./backup-snapshot-worker.mjs', import.meta.url),
        { source, target: databasePath, attachmentListSql },
        { timeoutMs: 300000 },
      );
      if (!sameAttachments(initial, snapshot.attachments))
        throw backupError(409, '备份期间附件发生变化，请重试');
    } else {
      // In-memory fixtures cannot be reopened from another thread.
      db.prepare('VACUUM INTO ?').run(databasePath);
    }
    const snapshotSize = statSync(databasePath).size;
    if (snapshotSize > 512 * 1024 * 1024 || totalBytes + snapshotSize > MAX_ARCHIVE_BYTES)
      throw backupError(413, '数据库快照超过 512 MiB 或备份总内容超过 1 GiB，无法创建可恢复归档');
    const database = await fileChecksums(databasePath);
    // Compress the snapshot as a stream into staging. ZIP headers can then carry
    // known compressed sizes while the manifest keeps hashes of original bytes.
    const compressedDatabasePath = join(stage, 'database.deflate');
    await pipeline(
      createReadStream(databasePath),
      createDeflateRaw({ level: 6 }),
      createWriteStream(compressedDatabasePath, { flags: 'wx' }),
    );
    const compressedDatabaseSize = statSync(compressedDatabasePath).size;
    const manifest = {
      format: 'ustc-publicity-backup-v1',
      createdAt: new Date().toISOString(),
      database: { file: 'database.sqlite', sha256: database.sha256, bytes: database.size },
      attachments: staged.map((attachment) => ({
        file: 'uploads/' + attachment.stored_name,
        originalName: attachment.original_name,
        mime: attachment.mime,
        bytes: attachment.size,
        sha256: attachment.sha256,
      })),
    };
    const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2));
    if (totalBytes + database.size + manifestBuffer.length > MAX_ARCHIVE_BYTES)
      throw backupError(413, '备份总内容超过 1 GiB，无法创建可恢复归档');
    await writeStoredZip(outputPath, [
      { name: 'manifest.json', buffer: manifestBuffer },
      {
        name: 'database.sqlite',
        path: compressedDatabasePath,
        size: database.size,
        compressedSize: compressedDatabaseSize,
        crc: database.crc,
      },
      ...staged.map((attachment) => ({
        name: 'uploads/' + attachment.stored_name,
        path: attachment.path,
        size: attachment.size,
        crc: attachment.crc,
      })),
    ]);
    return { path: outputPath, size: statSync(outputPath).size, manifest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function createBackupService({ db, all, uploadDir }) {
  const queue = createConcurrencyLimit(1, { maxWaiting: 4 });
  const exclusive = (operation) => queue.run(operation, { timeoutMs: 300000 });
  const createAt = (outputPath) =>
    exclusive(() => buildArchive({ db, all, uploadDir, outputPath }));
  const createTemporary = async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ustc-publicity-download-'));
    const filename = 'ustc-publicity-backup-' + stamp() + '.zip';
    const outputPath = join(directory, filename);
    try {
      const archive = await createAt(outputPath);
      return {
        ...archive,
        filename,
        cleanup: async () => rm(directory, { recursive: true, force: true }),
      };
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  };
  return { createAt, createTemporary };
}

export function startBackupScheduler({ service, directory, intervalHours, retention = 14 }) {
  const hours = Number(intervalHours);
  if (!directory || !Number.isFinite(hours) || hours <= 0) return { close() {} };
  const target = String(directory);
  mkdirSync(target, { recursive: true });
  const keep = Math.max(1, Math.min(365, Number(retention) || 14));
  let stopped = false;
  let running = false;
  let lastAttempt = null;
  let lastSuccess = null;
  let lastError = '';

  async function run() {
    if (stopped || running) return;
    running = true;
    lastAttempt = new Date().toISOString();
    const filename = 'ustc-publicity-auto-' + stamp() + '.zip';
    const pending = join(target, '.' + filename + '.pending');
    const finalPath = join(target, filename);
    try {
      await service.createAt(pending);
      renameSync(pending, finalPath);
      lastSuccess = new Date().toISOString();
      lastError = '';
      const archives = readdirSync(target)
        .filter((name) => /^ustc-publicity-auto-.*\.zip$/.test(name))
        .map((name) => ({
          name,
          path: join(target, name),
          time: statSync(join(target, name)).mtimeMs,
        }))
        .sort((left, right) => right.time - left.time);
      for (const archive of archives.slice(keep)) rmSync(archive.path, { force: true });
      console.log(
        JSON.stringify({
          type: 'automatic_backup',
          status: 'completed',
          file: basename(finalPath),
        }),
      );
    } catch (error) {
      lastError = error?.message || String(error);
      if (existsSync(pending)) rmSync(pending, { force: true });
      console.error(
        JSON.stringify({
          type: 'automatic_backup',
          status: 'failed',
          error: error?.message || String(error),
        }),
      );
    } finally {
      running = false;
    }
  }

  const first = setTimeout(run, 5000);
  const timer = setInterval(run, Math.max(60000, hours * 3600000));
  first.unref?.();
  timer.unref?.();
  return {
    snapshot() {
      const archives = readdirSync(target)
        .filter((name) => /^ustc-publicity-auto-.*\.zip$/.test(name))
        .map((name) => ({ name, time: statSync(join(target, name)).mtime.toISOString() }))
        .sort((a, b) => b.time.localeCompare(a.time));
      return {
        enabled: true,
        running,
        lastAttempt,
        lastSuccess,
        lastError,
        latestArchive: archives[0] || null,
        archiveCount: archives.length,
        retention: keep,
      };
    },
    close() {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
