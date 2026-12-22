import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { unzip } from '../server/archive.mjs';
import { compileNative } from './native-compiler.mjs';
import { remoteAssets } from '../functions/native/remote-assets.mjs';

// Offline preparation only. No credentials are read, no network requests made,
// no live database opened, no source folder or existing output overwritten.
const args = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index],
    value = process.argv[index + 1];
  if (!['--input', '--instance-id'].includes(name) || !value)
    throw Error(
      '用法：node scripts/prepare-native-import.mjs --input <完整备份.zip> --instance-id <目标站点数据库UUID>',
    );
  args[name.slice(2)] = value;
}
if (
  !args.input ||
  !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
    args['instance-id'] || '',
  )
)
  throw Error('需要完整备份和经 qoder 核实的目标实例 UUID');
const root = resolve(import.meta.dirname, '..'),
  audit = join(root, '.audit/private-native-import');
const output = join(
  audit,
  new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8),
);
if (relative(audit, output).startsWith('..') || existsSync(output))
  throw Error('Invalid private import destination');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const files = unzip(readFileSync(resolve(args.input)));
const manifest = JSON.parse(files.get('manifest.json')?.toString() || '{}');
if (manifest.format !== 'ustc-publicity-backup-v1' || !Array.isArray(manifest.attachments))
  throw Error('需要应用生成的完整 ZIP 备份；历史 JSON 导出不能替代');
const database = files.get('database.sqlite');
if (
  !database ||
  manifest.database?.bytes !== database.length ||
  manifest.database.sha256 !== sha(database)
)
  throw Error('数据库备份摘要不符');
const expected = new Set(['manifest.json', 'database.sqlite']);
for (const file of manifest.attachments) {
  if (!/^uploads\/[a-f0-9-]{36}\.[a-z0-9]{1,10}$/.test(file.file) || expected.has(file.file))
    throw Error('附件清单路径重复或不合法');
  const bytes = files.get(file.file);
  if (!bytes || file.bytes !== bytes.length || file.sha256 !== sha(bytes))
    throw Error('附件备份摘要不符');
  expected.add(file.file);
}
if (files.size !== expected.size || [...files.keys()].some((name) => !expected.has(name)))
  throw Error('备份含有清单以外文件');
mkdirSync(output, { recursive: true });
const bundle = join(output, 'validation-runtime.mjs');
await compileNative({
  entryPoints: [join(root, 'scripts/native-import-entry.mjs')],
  outfile: bundle,
});
const core = await import(pathToFileURL(bundle).href);
const sqlite = remoteAssets.sqlite,
  sqliteBytes = readFileSync(join(root, '.audit/native-assets', sqlite.key.split('/').at(-1)));
await core.initializeNativeRuntime({
  async asset(key) {
    if (key !== sqlite.key) throw Error('Unexpected native import asset');
    return sqliteBytes;
  },
});
await core.withNativeContext({ databaseBytes: database }, async () => {
  const db = core.openStore(':memory:');
  try {
    if (
      db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').all().length
    )
      throw Error('备份业务库完整性或关联检查失败');
    const rows = db.prepare('SELECT stored_name,size,sha256 FROM attachments').all();
    if (rows.length !== manifest.attachments.length) throw Error('数据库与备份附件数量不符');
    for (const row of rows) {
      const bytes = files.get('uploads/' + row.stored_name);
      if (!bytes || row.size !== bytes.length || row.sha256 !== sha(bytes))
        throw Error('数据库引用附件与备份不符');
    }
    // Transient transport/request state is not user data and must not retain
    // expired leases, reservations or old platform object namespaces on restore.
    for (const name of [
      'native_transient_maps',
      'native_uploads',
      'native_downloads',
      'native_metrics',
      'native_gc_cursor',
      'native_assistant_rates',
      'native_assistant_inflight',
      'native_assistant_reservations',
    ])
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name))
        db.exec('DELETE FROM ' + name);
    const bytes = Buffer.from(db.export()),
      snapshot = randomUUID(),
      packed = gzipSync(bytes, { level: 6 });
    const snapshotRows = [];
    for (let offset = 0; offset < packed.length; offset += 48 * 1024) {
      const position = snapshotRows.length;
      snapshotRows.push({
        id: snapshot + ':' + position,
        workspace_id: 'main',
        snapshot_id: snapshot,
        position_no: position,
        data: packed.subarray(offset, offset + 48 * 1024).toString('base64'),
        created_at: new Date().toISOString(),
      });
    }
    const fileManifest = {},
      objects = [];
    mkdirSync(join(output, 'objects'));
    for (const row of rows) {
      const content = files.get('uploads/' + row.stored_name),
        chunks = [];
      for (let offset = 0; offset < content.length; offset += 4 * 1024 * 1024) {
        const part = content.subarray(offset, offset + 4 * 1024 * 1024),
          id = randomUUID();
        const key = 'native-v1/' + args['instance-id'] + '/' + id;
        writeFileSync(join(output, 'objects', id), part);
        objects.push({
          id: key,
          source: 'objects/' + id,
          size: part.length,
          sha256: sha(part),
          created_at: new Date().toISOString(),
        });
        chunks.push({ key, size: part.length, sha256: sha(part) });
      }
      fileManifest['/workspace/uploads/' + row.stored_name] = {
        size: content.length,
        chunks,
        mtimeMs: Date.now(),
      };
    }
    const counts = {};
    for (const table of [
      'users',
      'tasks',
      'slots',
      'claims',
      'submissions',
      'attachments',
      'events',
      'assistant_conversations',
      'assistant_messages',
    ])
      counts[table] = db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count;
    writeFileSync(
      join(output, 'snapshots.jsonl'),
      snapshotRows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
    writeFileSync(join(output, 'objects.json'), JSON.stringify(objects, null, 2));
    writeFileSync(
      join(output, 'workspace-head.json'),
      JSON.stringify(
        {
          id: 'main',
          revision: 1,
          snapshot_id: snapshot,
          snapshot_chunks: snapshotRows.length,
          snapshot_sha256: sha(bytes),
          snapshot_codec: 'gzip-v1',
          files: fileManifest,
          lease_token: null,
          lease_expires: null,
          updated_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(output, 'receipt.json'),
      JSON.stringify(
        {
          format: 'private-native-import-v1',
          counts,
          targetInstance: args['instance-id'],
          databaseSha256: sha(bytes),
          originalBackupDatabaseSha256: manifest.database.sha256,
          objects: objects.length,
          snapshotRows: snapshotRows.length,
          uploaded: false,
          headReplaced: false,
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(output, '导入顺序.txt'),
      '这是含真实数据的私密导入材料，禁止发布到静态目录或 Git。\n1. 核实目标实例 UUID、版本与 fingerprint，先导出线上完整数据与附件。\n2. 加表及策略后，上传 objects 至私有 attachments bucket，校验每个 SHA；登记 publicity_native_objects。\n3. 分批插入 snapshots.jsonl 至 publicity_native_snapshots，读回校验。\n4. 仅在 main 尚无 snapshot_id、无活跃租约时，以条件更新写入 workspace-head.json；已有数据时必须停止并另行制定替换/回滚。\n5. 保留原 ASSISTANT_CREDENTIAL_KEY，检查 receipt 各表计数、角色、历史、附件字节、模型凭证解密，试导出再恢复。\n该脚本没有执行任何线上写入；平台旧 v8 数据须先单独完整导出并转换，不能被此包覆盖或忽略。\n',
    );
    console.log(
      JSON.stringify({ prepared: output, counts, uploaded: false, originalUntouched: true }),
    );
  } finally {
    db.close();
  }
});
