import { createHash, randomUUID } from 'node:crypto';
import { nativeContext } from './context.mjs';
import { body } from '../../server/http-body.mjs';
import { validateUploadedAttachments } from '../../server/attachments.mjs';
import { mkdirSync, rm } from './fs.mjs';

const PART_BYTES = 512 * 1024;
const fail = (status, message) => {
  throw Object.assign(Error(message), { status });
};
const stamp = () => new Date().toISOString();
const DOWNLOADS_DDL = `CREATE TABLE IF NOT EXISTS native_downloads (
  id TEXT PRIMARY KEY,user_id TEXT NOT NULL,access_role TEXT NOT NULL,
  metadata TEXT NOT NULL,expires_at TEXT NOT NULL
)`;
function database() {
  const db = nativeContext().db;
  db.exec(`CREATE TABLE IF NOT EXISTS native_uploads (
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL,type TEXT NOT NULL,
    expected INTEGER NOT NULL,size INTEGER NOT NULL,chunks TEXT NOT NULL,
    ready INTEGER NOT NULL,sha256 TEXT,first_bytes TEXT,expires_at TEXT NOT NULL
  ); ${DOWNLOADS_DDL}`);
  db.prepare('DELETE FROM native_uploads WHERE expires_at<?').run(stamp());
  db.prepare('DELETE FROM native_downloads WHERE expires_at<?').run(stamp());
  return db;
}
const owned = (db, table, id, user) => {
  const row = db
    .prepare(`SELECT * FROM ${table} WHERE id=? AND user_id=? AND expires_at>?`)
    .get(id, user.id, stamp());
  if (!row) fail(404, '传输已结束或不存在，请重新选择文件');
  return row;
};

// Chunk downloads are plain GETs on the read-only request path. Reading them
// must not create tables, purge expired rows or bump DatabaseSync.version, or
// every chunk would force the workspace to upgrade to a write lease.
function downloadChunk(db, id, index, user) {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_downloads'")
    .get();
  if (!table) fail(404, '传输已结束或不存在，请重新选择文件');
  const row = owned(db, 'native_downloads', id, user);
  if (row.access_role !== user.access_role) fail(409, '职务已变化，请重新下载');
  const chunk = JSON.parse(row.metadata).chunks[Number(index)];
  if (!chunk) fail(404, '下载分片不存在');
  return chunk;
}

export function createNativeTransferRoutes() {
  return async ({ path, method, req, user }) => {
    if (!path.startsWith('/api/native/')) return undefined;
    const context = nativeContext();
    if (path === '/api/native/uploads' && method === 'POST') {
      const db = database();
      const input = await body(req, 2048);
      if (
        typeof input.name !== 'string' ||
        !input.name.trim() ||
        input.name.length > 180 ||
        /[\\/\0]/.test(input.name)
      )
        fail(400, '附件文件名不合法');
      if (
        typeof input.type !== 'string' ||
        input.type.length > 150 ||
        !Number.isInteger(input.size) ||
        input.size < 1 ||
        input.size > 10 * 1024 * 1024
      )
        fail(400, '单个附件不能超过 10 MB');
      const pending = db
        .prepare('SELECT COUNT(*) AS count FROM native_uploads WHERE user_id=?')
        .get(user.id).count;
      if (pending >= 50) fail(429, '未完成的附件过多，请稍后再试');
      const id = randomUUID();
      db.prepare('INSERT INTO native_uploads VALUES (?,?,?,?,?,?,?,0,NULL,NULL,?)').run(
        id,
        user.id,
        input.name.trim(),
        input.type,
        input.size,
        0,
        '[]',
        new Date(Date.now() + 3600000).toISOString(),
      );
      return { id, partBytes: PART_BYTES };
    }
    const upload = path.match(/^\/api\/native\/uploads\/([a-f0-9-]{36})(\/complete)?$/i);
    if (upload && method === 'DELETE') {
      const db = database();
      owned(db, 'native_uploads', upload[1], user);
      db.prepare('DELETE FROM native_uploads WHERE id=?').run(upload[1]);
      return { ok: true };
    }
    if (upload && method === 'POST') {
      const db = database();
      const row = owned(db, 'native_uploads', upload[1], user);
      if (row.ready) fail(409, '附件已经完成上传');
      if (upload[2]) {
        await body(req, 1024);
        if (row.size !== row.expected) fail(409, '附件上传不完整');
        const checksum = createHash('sha256');
        let firstBytes = Buffer.alloc(0);
        for (const chunk of JSON.parse(row.chunks)) {
          const bytes = await context.blobs.get(chunk);
          checksum.update(bytes);
          if (!firstBytes.length) firstBytes = bytes.subarray(0, 32);
        }
        const file = { name: row.name, type: row.type, size: row.size, firstBytes };
        validateUploadedAttachments([file]);
        db.prepare('UPDATE native_uploads SET ready=1,sha256=?,first_bytes=? WHERE id=?').run(
          checksum.digest('hex'),
          firstBytes.toString('hex'),
          row.id,
        );
        return { id: row.id, size: row.size };
      }
      const input = await body(req, Math.ceil(PART_BYTES / 3) * 4 + 1024);
      if (input.offset !== row.size) fail(409, '附件上传顺序不一致');
      if (
        typeof input.data !== 'string' ||
        !input.data ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(input.data)
      )
        fail(400, '附件分片格式有误');
      const bytes = Buffer.from(input.data, 'base64');
      if (
        !bytes.length ||
        bytes.length > PART_BYTES ||
        row.size + bytes.length > row.expected ||
        bytes.toString('base64') !== input.data
      )
        fail(413, '附件分片过大或格式有误');
      const chunks = JSON.parse(row.chunks);
      chunks.push(await context.blobs.put(bytes));
      db.prepare('UPDATE native_uploads SET size=?,chunks=? WHERE id=?').run(
        row.size + bytes.length,
        JSON.stringify(chunks),
        row.id,
      );
      return { ok: true, offset: row.size + bytes.length };
    }
    const download = path.match(/^\/api\/native\/downloads\/([a-f0-9-]{36})(?:\/(\d+))?$/i);
    if (download) {
      if (method === 'DELETE') {
        const db = database();
        const row = owned(db, 'native_downloads', download[1], user);
        if (row.access_role !== user.access_role) fail(409, '职务已变化，请重新下载');
        db.prepare('DELETE FROM native_downloads WHERE id=?').run(row.id);
        return { ok: true };
      }
      if (method === 'GET' && download[2] !== undefined) {
        const chunk = downloadChunk(context.db, download[1], download[2], user);
        return {
          __binary: await context.blobs.get(chunk),
          mime: 'application/octet-stream',
          filename: 'part',
        };
      }
    }
    fail(404, '传输接口不存在');
  };
}

// The header is untrusted input: owner, expiry, count, byte integrity and magic
// are rechecked in the authenticated request before exposing trusted temp files.
export async function attachStagedUploads(req, parsed, options = {}) {
  const header = req.headers['x-publicity-upload-ids'];
  if (!header) return parsed;
  let ids;
  try {
    ids = JSON.parse(header);
  } catch {
    fail(400, '附件引用格式有误');
  }
  const maximum = options.maxFiles ?? 5;
  if (
    !Array.isArray(ids) ||
    ids.length + parsed.files.length > maximum ||
    ids.some((id) => typeof id !== 'string') ||
    new Set(ids).size !== ids.length
  )
    fail(400, '附件数量或引用格式有误');
  const context = nativeContext(),
    db = database();
  if (!context.user) fail(401, '请先登录');
  const rows = ids.map((id) => owned(db, 'native_uploads', id, context.user));
  for (const row of rows) {
    if (
      !row.ready ||
      row.size !== row.expected ||
      row.size > (options.maxFileBytes ?? 10 * 1024 * 1024)
    )
      fail(400, '附件尚未完成上传或超过限制');
    const tempPath = '/workspace/uploads/.pending/upload-' + randomUUID() + '.part';
    mkdirSync('/workspace/uploads/.pending', { recursive: true });
    context.files.set(tempPath, {
      size: row.size,
      chunks: JSON.parse(row.chunks),
      mtimeMs: Date.now(),
    });
    parsed.files.push({
      name: row.name,
      type: row.type,
      size: row.size,
      sha256: row.sha256,
      firstBytes: Buffer.from(row.first_bytes, 'hex'),
      tempPath,
    });
  }
  for (const row of rows) db.prepare('DELETE FROM native_uploads WHERE id=?').run(row.id);
  return parsed;
}

export function restoreDownloadRegistrations(db, rows) {
  db.exec(DOWNLOADS_DDL);
  const insert = db.prepare('INSERT OR REPLACE INTO native_downloads VALUES (?,?,?,?,?)');
  for (const row of rows) insert.run(...row);
}

export async function prepareNativeDownload(req, result) {
  if (req.headers['x-publicity-download'] !== 'chunks' || (!result?.__binary && !result?.__file))
    return result;
  const context = nativeContext();
  if (!context.user) fail(401, '请先登录');
  const chunks = [];
  const append = async (bytes) => {
    // Gateway requests and responses stay small even for a full 1 GiB ZIP.
    for (let offset = 0; offset < bytes.length; offset += PART_BYTES)
      chunks.push(await context.blobs.put(bytes.subarray(offset, offset + PART_BYTES)));
  };
  try {
    if (result.__binary) await append(result.__binary);
    else {
      const metadata = context.files.get(result.__file.replaceAll('\\', '/'));
      if (!metadata) fail(410, '下载文件不存在');
      if (metadata.bytes) await append(metadata.bytes);
      else
        for (const chunk of metadata.chunks) {
          if (chunk.size <= PART_BYTES) chunks.push(chunk);
          else await append(await context.blobs.get(chunk));
        }
    }
    const id = randomUUID(),
      size = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
    const metadata = { filename: result.filename, mime: result.mime, size, chunks };
    const row = [
      id,
      context.user.id,
      context.user.access_role,
      JSON.stringify(metadata),
      new Date(Date.now() + 15 * 60000).toISOString(),
    ];
    database()
      .prepare('INSERT INTO native_downloads VALUES (?,?,?,?,?)')
      .run(...row);
    (context.requiredDownloads ??= []).push(row);
    return {
      nativeDownload: {
        id,
        filename: result.filename,
        mime: result.mime,
        size,
        parts: chunks.length,
      },
    };
  } finally {
    await result.__cleanup?.();
  }
}
