import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { SitesStore, createStatements } from './store.mjs';
import { createDeadlineReminderService } from '../.sites-runtime/source/deadline-reminders.mjs';
import { createMaterialIndexJobs } from '../.sites-runtime/source/assistant-material-jobs.mjs';
import { createBackupService } from './backup.mjs';
import { fail } from '../server/validation.mjs';
const digest = (value) => createHash('sha256').update(value).digest();
export async function backupStatus(env) {
  const row = await env.DB.prepare("SELECT value FROM sites_jobs WHERE key='backup'").first();
  return {
    retention: 7,
    storage: 'Sites R2',
    ...(row ? JSON.parse(row.value) : {}),
    enabled: env.SITES_BACKUP_SCHEDULE_ENABLED === 'true',
  };
}
async function saveArchive(bucket, stream, key) {
  const upload = await bucket.createMultipartUpload(key, {
    httpMetadata: { contentType: 'application/zip' },
  });
  let part = 1,
    total = 0,
    pieces = [],
    size = 0;
  const completed = [];
  async function flush() {
    if (!size) return;
    completed.push(await upload.uploadPart(part++, Buffer.concat(pieces)));
    pieces = [];
    size = 0;
  }
  try {
    const reader = stream.getReader();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > 1024 * 1024 * 1024) {
        await reader.cancel();
        fail(413, '完整备份超过 1 GiB，请先规划容量');
      }
      pieces.push(Buffer.from(chunk.value));
      size += chunk.value.length;
      if (size >= 5 * 1024 * 1024) await flush();
    }
    await flush();
    await upload.complete(completed);
    return total;
  } catch (error) {
    await upload.abort();
    throw error;
  }
}
export async function runMaintenance(env, { backup = false } = {}) {
  const store = new SitesStore(env.DB),
    database = { db: store, ...createStatements(store) };
  const reminders = await createDeadlineReminderService(database);
  await store.transaction(() => reminders.enqueue());
  await (await createMaterialIndexJobs(database, '/uploads')).run();
  const previews = (
    await env.DB.prepare(
      'SELECT * FROM sites_previews p WHERE expires<? AND NOT EXISTS(SELECT 1 FROM attachments a WHERE a.sha256=p.source_sha AND p.page=0) LIMIT 500',
    )
      .bind(Date.now())
      .all()
  ).results;
  for (const preview of previews)
    await env.BUCKET.delete(`previews/${preview.user_id}/${preview.source_sha}/${preview.page}`);
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM sites_previews WHERE expires<? AND NOT EXISTS(SELECT 1 FROM attachments a WHERE a.sha256=sites_previews.source_sha AND sites_previews.page=0)',
    ).bind(Date.now()),
    env.DB.prepare('DELETE FROM sites_pdf_packets WHERE expires<?').bind(Date.now()),
    env.DB.prepare('DELETE FROM sites_throttle WHERE bucket<?').bind(
      Math.floor(Date.now() / 60000) - 2,
    ),
    env.DB.prepare('DELETE FROM sites_inflight WHERE expires<?').bind(Date.now()),
  ]);
  const relays = (
    await env.DB.prepare('SELECT id FROM sites_relays WHERE expires<? LIMIT 100')
      .bind(Date.now())
      .all()
  ).results;
  for (const relay of relays) {
    await env.BUCKET.delete(Array.from({ length: 8 }, (_, i) => `relay/${relay.id}/${i}`));
    await env.DB.prepare('DELETE FROM sites_relays WHERE id=?').bind(relay.id).run();
  }
  if (backup) {
    try {
      const fresh = new SitesStore(env.DB),
        archive = await createBackupService(fresh, env.BUCKET).download(),
        key =
          'backups/' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID() + '.zip';
      const bytes = await saveArchive(env.BUCKET, archive.__stream, key);
      await env.DB.prepare(
        "INSERT INTO sites_jobs VALUES ('backup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
        .bind(
          JSON.stringify({ lastSuccess: new Date().toISOString(), lastError: null, key, bytes }),
        )
        .run();
      const prior = (await env.BUCKET.list({ prefix: 'backups/', limit: 100 })).objects.sort(
        (a, b) => b.key.localeCompare(a.key),
      );
      if (prior.length > 7) await env.BUCKET.delete(prior.slice(7).map((object) => object.key));
    } catch (error) {
      const previous = await backupStatus(env);
      await env.DB.prepare(
        "INSERT INTO sites_jobs VALUES ('backup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
        .bind(JSON.stringify({ ...previous, lastError: '最近备份失败，请检查容量与日志后重试' }))
        .run();
      throw error;
    }
  }
  return { ok: true, backup: await backupStatus(env) };
}
export async function maintenanceRequest(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/sites/maintenance') return null;
  const key = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
  if (
    !env.SITES_MAINTENANCE_KEY ||
    env.SITES_MAINTENANCE_KEY.length < 32 ||
    !timingSafeEqual(digest(key), digest(env.SITES_MAINTENANCE_KEY))
  )
    fail(404, '接口不存在');
  if (request.method !== 'POST') fail(405, '维护接口需要 POST');
  return Response.json(
    await runMaintenance(env, { backup: url.searchParams.get('backup') === '1' }),
  );
}
