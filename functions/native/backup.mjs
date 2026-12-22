import { createHash, randomUUID } from 'node:crypto';
import { Zip, ZipPassThrough, ZipDeflate } from 'fflate';
import { fileChunks, open, rm, mkdirSync } from './fs.mjs';
import { nativeContext } from './context.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => {
  throw Object.assign(Error(message), { status });
};
export function createBackupService({ db, all, uploadDir }) {
  async function build(outputPath) {
    const database = Buffer.from(db.export());
    const attachments = all(
      'SELECT id,stored_name,original_name,mime,size,sha256 FROM attachments ORDER BY created_at,id',
    );
    const total = attachments.reduce((sum, file) => sum + Number(file.size), database.length);
    if (database.length > 512 * 1024 * 1024 || total > 1024 * 1024 * 1024)
      fail(413, '数据库快照超过 512 MiB 或备份总内容超过 1 GiB，无法创建可恢复归档');
    const manifest = {
      format: 'ustc-publicity-backup-v1',
      createdAt: new Date().toISOString(),
      database: { file: 'database.sqlite', sha256: sha(database), bytes: database.length },
      attachments: attachments.map((file) => ({
        file: 'uploads/' + file.stored_name,
        originalName: file.original_name,
        mime: file.mime,
        bytes: Number(file.size),
        sha256: file.sha256,
      })),
    };
    mkdirSync(outputPath.slice(0, outputPath.lastIndexOf('/')), { recursive: true });
    const handle = await open(outputPath, 'wx');
    let writes = Promise.resolve(),
      zipError;
    const archive = new Zip((error, bytes) => {
      if (error) {
        zipError = error;
        return;
      }
      writes = writes.then(() => handle.write(Buffer.from(bytes)));
    });
    const bufferEntry = async (name, bytes, compressed = false) => {
      const entry = compressed ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
      archive.add(entry);
      entry.push(bytes, true);
      await writes;
      if (zipError) throw zipError;
    };
    try {
      await bufferEntry('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
      await bufferEntry('database.sqlite', database, true);
      for (const file of attachments) {
        const entry = new ZipPassThrough('uploads/' + file.stored_name);
        const checksum = createHash('sha256');
        let size = 0;
        archive.add(entry);
        try {
          for await (const bytes of fileChunks(
            uploadDir.replaceAll('\\', '/') + '/' + file.stored_name,
          )) {
            checksum.update(bytes);
            size += bytes.length;
            entry.push(bytes, false);
            await writes;
            if (zipError) throw zipError;
          }
        } catch (error) {
          if (error.code === 'ENOENT')
            fail(410, `无法创建完整备份：附件 ${file.original_name} 已丢失`);
          throw error;
        }
        if (size !== Number(file.size) || checksum.digest('hex') !== file.sha256)
          fail(409, `无法创建完整备份：附件 ${file.original_name} 的完整性校验失败`);
        entry.push(new Uint8Array(), true);
        await writes;
      }
      archive.end();
      await writes;
      if (zipError) throw zipError;
      await handle.close();
      return { path: outputPath, size: nativeContext().files.get(outputPath).size };
    } catch (error) {
      archive.terminate();
      await writes.catch(() => {});
      await handle.close().catch(() => {});
      await rm(outputPath, { force: true });
      throw error;
    }
  }
  return {
    createAt: build,
    async createTemporary() {
      const filename =
        'ustc-publicity-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.zip';
      const path = '/tmp/native-backup-' + randomUUID() + '/' + filename;
      return { ...(await build(path)), filename, cleanup: () => rm(path, { force: true }) };
    },
  };
}
// Qoder Sites has no scheduled trigger. The user explicitly chose manual
// complete ZIP exports; do not start an isolate timer or imply automatic backup.
export function startBackupScheduler() {
  return { close() {}, snapshot: () => ({ enabled: false }) };
}
