import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { nativeContext } from './context.mjs';
import { body } from '../../server/http-body.mjs';
import { fail } from '../../server/validation.mjs';
import { requireMinister } from '../../server/permissions.mjs';
import { LATEST_SCHEMA_VERSION, migrateStore } from '../../server/migrations/index.mjs';
import { materialBigrams } from '../../server/material-bigrams.mjs';

// Same wire chunking as the attachment transfer channel: the platform gateway's
// request body ceiling is unpublished, so nothing here sends a larger payload.
const PART_BYTES = 512 * 1024;
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 2000;
const MAX_PARTS = Math.ceil(MAX_DATABASE_BYTES / PART_BYTES);
const UPLOADS = '/workspace/uploads/';
const HEXADECIMAL = /^[a-f0-9]{64}$/;
const STORED_NAME = /^uploads\/[a-f0-9-]{36}\.[a-z0-9]{1,10}$/;
const SQLITE_HEADER = 'SQLite format 3\0';
const COUNTED_TABLES = [
  'users',
  'tasks',
  'slots',
  'claims',
  'submissions',
  'attachments',
  'events',
  'assistant_conversations',
  'assistant_messages',
];
// Transport state of the source instance: leases, reservations, rate windows and
// object cursors must not survive into the workspace being restored.
const TRANSIENT_TABLES = [
  'native_transient_maps',
  'native_uploads',
  'native_downloads',
  'native_metrics',
  'native_gc_cursor',
  'native_assistant_rates',
  'native_assistant_inflight',
  'native_assistant_reservations',
];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stamp = () => new Date().toISOString();
const exists = (db, name) =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));

function savepoint(db, operation) {
  db.exec('SAVEPOINT publicity_import');
  try {
    const result = operation();
    db.exec('RELEASE SAVEPOINT publicity_import');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT publicity_import');
    db.exec('RELEASE SAVEPOINT publicity_import');
    throw error;
  }
}

// The restored image is migrated and inspected in a scratch connection. Request
// cleanup persists the live database even when a handler throws, so a rejected
// backup must never reach it: the live connection is replaced only by an image
// that already passed every check.
function restoredImage(bytes, entries) {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('publicity_bigrams', { deterministic: true }, materialBigrams);
    db.replace(bytes);
    // The replacement dropped the accounts this session authenticated with, so the
    // live write guard cannot run again here; savepoints keep each step atomic.
    migrateStore(db, { transaction: savepoint, id: randomUUID });
    if (db.prepare('PRAGMA user_version').get().user_version !== LATEST_SCHEMA_VERSION)
      fail(409, '备份业务库无法升级到当前结构版本');
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok')
      fail(409, '备份业务库完整性检查失败');
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail(409, '备份业务库关联检查失败');
    const stored = db.prepare('SELECT stored_name,size,sha256 FROM attachments').all();
    if (stored.length !== entries.size) fail(409, '数据库与备份附件数量不符');
    for (const row of stored) {
      const item = entries.get('uploads/' + row.stored_name);
      if (!item || item.bytes !== row.size || item.sha256 !== row.sha256)
        fail(409, '数据库引用附件与备份不符');
    }
    for (const name of TRANSIENT_TABLES) if (exists(db, name)) db.exec('DELETE FROM ' + name);
    return Buffer.from(db.export());
  } finally {
    db.close();
  }
}

export function createNativeImportRoutes() {
  return async ({ path, method, req, user }) => {
    if (path !== '/api/native/import' && path !== '/api/native/import/parts') return undefined;
    requireMinister(user);
    const context = nativeContext();
    if (path === '/api/native/import/parts') {
      if (method !== 'POST') fail(405, '导入分片只接受提交');
      const input = await body(req, Math.ceil(PART_BYTES / 3) * 4 + 1024);
      if (typeof input.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.data))
        fail(400, '导入分片格式有误');
      const bytes = Buffer.from(input.data, 'base64');
      if (!bytes.length || bytes.length > PART_BYTES || bytes.toString('base64') !== input.data)
        fail(413, '导入分片过大或格式有误');
      return await context.blobs.put(bytes);
    }
    const db = context.db;
    if (method === 'GET') {
      const count = (table) =>
        exists(db, table) ? db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count : 0;
      return {
        partBytes: PART_BYTES,
        maxDatabaseBytes: MAX_DATABASE_BYTES,
        maxAttachments: MAX_ATTACHMENTS,
        schemaVersion: LATEST_SCHEMA_VERSION,
        current: {
          users: count('users'),
          tasks: count('tasks'),
          attachments: count('attachments'),
        },
      };
    }
    if (method !== 'POST') fail(405, '导入只接受查询或提交');
    const input = await body(req, 1024 * 1024);
    if (input.confirm !== true) fail(400, '导入会整体覆盖当前工作区，需要显式确认');
    const manifest = input.manifest;
    if (manifest?.format !== 'ustc-publicity-backup-v1' || !Array.isArray(manifest.attachments))
      fail(400, '需要应用生成的完整 ZIP 备份清单');
    if (manifest.attachments.length > MAX_ATTACHMENTS) fail(400, '备份附件数量超过导入上限');
    const database = manifest.database;
    if (
      database?.file !== 'database.sqlite' ||
      !HEXADECIMAL.test(database.sha256 || '') ||
      !Number.isInteger(database.bytes) ||
      database.bytes < 1 ||
      database.bytes > MAX_DATABASE_BYTES
    )
      fail(400, '备份数据库清单不合法');
    const entries = new Map();
    for (const item of manifest.attachments) {
      if (
        !STORED_NAME.test(item?.file || '') ||
        entries.has(item.file) ||
        !HEXADECIMAL.test(item.sha256 || '') ||
        !Number.isInteger(item.bytes) ||
        item.bytes < 1 ||
        item.bytes > MAX_ATTACHMENT_BYTES
      )
        fail(400, '备份附件清单路径重复或不合法');
      entries.set(item.file, item);
    }
    const chunks = input.chunks;
    if (!chunks || typeof chunks !== 'object' || Array.isArray(chunks))
      fail(400, '导入分片清单不合法');
    const names = Object.keys(chunks);
    if (
      names.length !== entries.size + 1 ||
      !Object.hasOwn(chunks, 'database.sqlite') ||
      names.some((name) => name !== 'database.sqlite' && !entries.has(name))
    )
      fail(400, '导入分片清单与备份清单不一致');
    const listed = (name) => {
      const parts = chunks[name];
      if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS)
        fail(400, '导入分片清单不合法');
      for (const chunk of parts)
        if (
          typeof chunk?.key !== 'string' ||
          !Number.isInteger(chunk.size) ||
          chunk.size < 1 ||
          chunk.size > context.blobs.chunkBytes ||
          !HEXADECIMAL.test(chunk.sha256 || '')
        )
          fail(400, '导入分片清单不合法');
      return parts;
    };
    const staged = Object.fromEntries(names.map((name) => [name, listed(name)]));
    const read = async (name, expected) => {
      const parts = staged[name];
      const total = parts.reduce((sum, chunk) => sum + chunk.size, 0);
      if (total !== expected.bytes) fail(409, `${name} 分片总长度与备份清单不符`);
      const hash = createHash('sha256');
      const buffers = [];
      for (const chunk of parts) {
        // blobs re-checks each object's own digest and storage scope on read.
        const bytes = await context.blobs.get(chunk);
        hash.update(bytes);
        buffers.push(bytes);
      }
      if (hash.digest('hex') !== expected.sha256) fail(409, `${name} 内容与备份摘要不符`);
      return Buffer.concat(buffers);
    };
    const bytes = await read('database.sqlite', database);
    if (bytes.subarray(0, SQLITE_HEADER.length).toString('latin1') !== SQLITE_HEADER)
      fail(409, '备份数据库不是有效的 SQLite 文件');
    for (const [name, item] of entries) await read(name, item);
    const restored = restoredImage(bytes, entries);
    db.replace(restored);
    const kept = new Set([...entries.keys()].map((name) => '/workspace/' + name));
    for (const file of [...context.files.keys()])
      if (file.startsWith(UPLOADS) && !file.startsWith(UPLOADS + '.pending/') && !kept.has(file)) {
        context.files.delete(file);
      }
    const mtimeMs = Date.now();
    for (const [name, item] of entries)
      context.files.set('/workspace/' + name, {
        size: item.bytes,
        chunks: staged[name],
        mtimeMs,
      });
    const minister = db
      .prepare(
        "SELECT id FROM users WHERE access_role='minister' AND status='approved' ORDER BY created_at LIMIT 1",
      )
      .get();
    if (minister)
      db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)').run(
        randomUUID(),
        null,
        minister.id,
        '导入完整备份',
        `整体覆盖导入，业务库结构版本 ${LATEST_SCHEMA_VERSION}，附件 ${entries.size} 个`,
        stamp(),
      );
    // This is still an in-memory replacement. The transport commits the new
    // snapshot only after this route returns. Never remove old Storage objects
    // here: a rejected or ambiguous commit must leave the previous workspace
    // fully readable. The collector rechecks committed references on later
    // visits and reclaims both superseded uploads and staged database parts.
    return {
      ok: true,
      relogin: true,
      schemaVersion: LATEST_SCHEMA_VERSION,
      attachments: entries.size,
      counts: Object.fromEntries(
        COUNTED_TABLES.map((table) => [
          table,
          db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
        ]),
      ),
    };
  };
}
