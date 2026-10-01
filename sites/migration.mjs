import { createHash, timingSafeEqual } from 'node:crypto';
import { fail } from '../server/validation.mjs';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const names = new Set(
  'users sessions credentials attachments tasks slots claims submissions reviews events workspace_settings registration_reviews task_attachments submission_attachments work_materials work_material_attachments assistant_material_files assistant_material_chunks assistant_messages assistant_usage assistant_preferences assistant_provider_settings assistant_conversations assistant_conversation_memory assistant_followups assistant_feedback assistant_message_attachments assistant_browser_settings assistant_work_proposals assistant_provider_errors task_comments task_materials notification_preferences notifications account_drafts task_templates idempotency_records published_works showcase_favorites handover_proposals operations_events'.split(
    ' ',
  ),
);
const quote = (name) => '"' + name + '"';

async function bounded(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const part of request.body || []) {
    size += part.length;
    if (size > limit) fail(413, '迁移文件超过大小限制');
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}
async function empty(db) {
  if (await db.prepare('SELECT 1 FROM users LIMIT 1').first())
    fail(409, '迁移仅允许导入全新的空网站，现有数据不会被覆盖');
}
export async function migrationRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/sites/import/')) return null;
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
  if (
    !env.SITES_MIGRATION_KEY ||
    env.SITES_MIGRATION_KEY.length < 32 ||
    !timingSafeEqual(
      Buffer.from(hash(token), 'hex'),
      Buffer.from(hash(env.SITES_MIGRATION_KEY), 'hex'),
    )
  )
    fail(404, '接口不存在');
  if (request.method !== 'POST') fail(405, '迁移接口需要 POST');
  await empty(env.DB);
  const session = url.searchParams.get('session');
  if (!/^[a-f0-9-]{36}$/.test(session || '')) fail(400, '迁移编号无效');
  const prefix = 'migration/' + session + '/';
  if (url.pathname.endsWith('/start')) {
    const bytes = await bounded(request, 8 * 1024 * 1024),
      data = JSON.parse(bytes.toString());
    if (
      data.format !== 'ustc-publicity-sites-import' ||
      data.schemaVersion !== 28 ||
      !Array.isArray(data.tables) ||
      !Array.isArray(data.attachments)
    )
      fail(400, '迁移数据版本不匹配');
    const seen = new Set();
    for (const table of data.tables) {
      if (
        !names.has(table.name) ||
        seen.has(table.name) ||
        !Array.isArray(table.columns) ||
        !Array.isArray(table.rows)
      )
        fail(400, '迁移表无效');
      seen.add(table.name);
      const actual = (
        await env.DB.prepare(`PRAGMA table_info(${quote(table.name)})`).all()
      ).results.map((column) => column.name);
      if (
        table.columns.length !== actual.length + 1 ||
        table.columns[0] !== 'rowid' ||
        !actual.every((column) => table.columns.includes(column)) ||
        new Set(table.columns).size !== table.columns.length
      )
        fail(400, '迁移字段不匹配');
      for (const row of table.rows)
        if (
          !Array.isArray(row) ||
          row.length !== table.columns.length ||
          row.some(
            (value) =>
              value !== null &&
              typeof value !== 'string' &&
              (typeof value !== 'number' || !Number.isFinite(value)),
          )
        )
          fail(400, '迁移记录无效');
    }
    const attachmentTable = data.tables.find((table) => table.name === 'attachments');
    if (seen.size !== names.size) fail(400, '迁移清单缺少业务表');
    if (!attachmentTable || attachmentTable.rows.length !== data.attachments.length)
      fail(400, '迁移附件清单不匹配');
    for (const file of data.attachments) {
      if (
        !/^[a-zA-Z0-9_.-]+$/.test(file.stored_name) ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Number.isInteger(file.size) ||
        file.size > 10 * 1024 * 1024 ||
        file.size < 0
      )
        fail(400, '迁移附件无效');
    }
    await env.BUCKET.put(prefix + 'data.json', bytes);
    return Response.json({ ok: true, digest: hash(bytes) });
  }
  const object = await env.BUCKET.get(prefix + 'data.json');
  if (!object) fail(404, '迁移会话不存在');
  const raw = Buffer.from(await object.arrayBuffer()),
    data = JSON.parse(raw.toString());
  if (url.pathname.endsWith('/file')) {
    const key = url.searchParams.get('key');
    const expected =
      data.attachments.find((file) => 'uploads/' + file.stored_name === key) ||
      data.previews?.find((file) => file.key === key);
    if (!expected) fail(400, '文件不在迁移清单中');
    const bytes = await bounded(request, 10 * 1024 * 1024);
    if (bytes.length !== expected.size || hash(bytes) !== expected.sha256)
      fail(400, '迁移文件校验失败');
    if (!/^(?:uploads\/[a-zA-Z0-9_.-]+|previews\/[a-f0-9-]{36}\/[a-f0-9]{64}\/0)$/.test(key))
      fail(400, '迁移文件路径无效');
    const existing = await env.BUCKET.get(key);
    if (existing) {
      if (hash(Buffer.from(await existing.arrayBuffer())) !== expected.sha256)
        fail(409, '目标文件已存在，拒绝覆盖');
      return Response.json({ ok: true });
    }
    const saved = await env.BUCKET.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: expected.mime || 'application/octet-stream' },
      customMetadata: { sha256: expected.sha256 },
    });
    if (!saved) fail(409, '目标文件刚刚被其他请求写入，请重试');
    return Response.json({ ok: true });
  }
  if (url.pathname.endsWith('/finish')) {
    const input = JSON.parse((await bounded(request, 1024)).toString());
    if (input.digest !== hash(raw)) fail(409, '迁移清单已变化');
    for (const file of [
      ...data.attachments.map((file) => ({ ...file, key: 'uploads/' + file.stored_name })),
      ...(data.previews || []),
    ]) {
      const stored = await env.BUCKET.head(file.key);
      if (!stored || stored.size !== file.size || stored.customMetadata?.sha256 !== file.sha256)
        fail(409, '迁移附件尚未全部上传或校验失败');
    }
    const statements = [
      env.DB.prepare('PRAGMA defer_foreign_keys=ON'),
      env.DB.prepare(
        'INSERT INTO sites_write_guard (token,valid) SELECT ?,NOT EXISTS(SELECT 1 FROM users)',
      ).bind(session),
    ];
    for (const table of data.tables) {
      const batchRows = Math.floor(100 / table.columns.length);
      for (let offset = 0; offset < table.rows.length; offset += batchRows) {
        const rows = table.rows.slice(offset, offset + batchRows);
        statements.push(
          env.DB.prepare(
            `INSERT INTO ${quote(table.name)} (${table.columns.map(quote).join(',')}) VALUES ${rows.map(() => '(' + table.columns.map(() => '?').join(',') + ')').join(',')}`,
          ).bind(...rows.flat()),
        );
      }
    }
    statements.push(
      env.DB.prepare('UPDATE sites_revision SET revision=revision+1 WHERE id=1'),
      env.DB.prepare('DELETE FROM sites_write_guard WHERE token=?').bind(session),
    );
    // All business records, foreign keys and the empty-site check commit together.
    await env.DB.batch(statements);
    await env.BUCKET.delete(prefix + 'data.json');
    return Response.json({
      ok: true,
      counts: Object.fromEntries(data.tables.map((table) => [table.name, table.rows.length])),
    });
  }
  fail(404, '接口不存在');
}
