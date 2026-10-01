import { SitesStore, createStatements, record, transaction, id, now } from './store.mjs';
import { createAccountRoutes } from '../.sites-runtime/source/routes/accounts.mjs';
import { createTaskRoutes } from '../.sites-runtime/source/routes/tasks.mjs';
import { createShowcaseRoutes } from '../.sites-runtime/source/routes/showcase.mjs';
import { createReportRoutes } from '../.sites-runtime/source/routes/reports.mjs';
import { createStatisticsRoutes } from '../.sites-runtime/source/routes/statistics.mjs';
import { createDownloadRoutes } from '../.sites-runtime/source/routes/downloads.mjs';
import { createNotificationRoutes } from '../.sites-runtime/source/routes/notifications.mjs';
import { createDraftRoutes } from '../.sites-runtime/source/routes/drafts.mjs';
import { createWorkMaterialRoutes } from '../.sites-runtime/source/routes/materials.mjs';
import { createAssistantRoutes } from '../.sites-runtime/source/routes/assistant.mjs';
import { createSuccessionRoutes } from '../.sites-runtime/source/routes/succession.mjs';
import { createObservability } from '../server/observability.mjs';
import { createDeadlineReminderService } from '../.sites-runtime/source/deadline-reminders.mjs';
import { createMaterialIndexJobs } from '../.sites-runtime/source/assistant-material-jobs.mjs';
import { createBackupService } from './backup.mjs';
import { requireMinister } from '../server/permissions.mjs';
import { body } from '../server/http-body.mjs';
import { fail } from '../server/validation.mjs';
import { context } from './context.mjs';
import { imageDimensions } from '../server/image-dimensions.mjs';
import { persistentLimit } from './limits.mjs';
import { backupStatus } from './maintenance.mjs';

export async function createSitesApp(env, metrics) {
  const db = new SitesStore(env.DB);
  const database = { db, ...createStatements(db), requireMinister };
  const { get, all, run } = database;
  const uploadDir = '/uploads';
  const observability = metrics || createObservability();
  const deadlineReminders = await createDeadlineReminderService(database);
  const materialIndexJobs = await createMaterialIndexJobs(database, uploadDir);
  const backupService = createBackupService(db, env.BUCKET);
  const accounts = await createAccountRoutes({
    ...database,
    uploadDir,
    demo: false,
    setupCode: env.SETUP_CODE || '',
    inviteCode: env.INVITE_CODE || '',
    secureCookies: true,
    trustProxy: true,
  });
  const taskRoutes = await createTaskRoutes({ ...database, uploadDir, deadlineReminders });
  const privateRoutes = [
    await createAssistantRoutes({
      ...database,
      uploadDir,
      apiKey: env.LLM_API_KEY || '',
      baseUrl: env.LLM_BASE_URL || 'https://api.llm.ustc.edu.cn/v1',
      model: env.LLM_MODEL || 'deepseek-flash',
      credentialKey: env.ASSISTANT_CREDENTIAL_KEY || '',
      allowedProviderHosts: (env.ASSISTANT_ALLOWED_HOSTS || 'api.llm.ustc.edu.cn')
        .split(',')
        .filter(Boolean),
      browserOrigins: ['https://api.llm.ustc.edu.cn'],
      taskRoutes,
      materialIndexJobs,
      fetchImpl: fetch,
      requestTimeoutMs: 90000,
    }),
    await createDownloadRoutes({ get, uploadDir }),
    await createNotificationRoutes(database),
    await createSuccessionRoutes(database),
    await createDraftRoutes(database),
    accounts.privateRoutes,
    await createWorkMaterialRoutes({ ...database, uploadDir, materialIndexJobs }),
    taskRoutes,
    await createShowcaseRoutes({ ...database, materialIndexJobs }),
    await createStatisticsRoutes({ all, requireMinister }),
    await createReportRoutes({ all, requireMinister }),
  ];
  async function dispatch(req, res) {
    const requestUrl = new URL(req.url, 'https://sites.local');
    const route = { req, res, requestUrl, path: requestUrl.pathname, method: req.method };
    if (route.path === '/health' && route.method === 'GET') {
      await get('SELECT 1 AS ok');
      await env.BUCKET.list({ limit: 1 });
      return { ok: true, demo: false, database: 'ok', uploads: 'ok', hosting: 'sites' };
    }
    if (route.path === '/api/config' && route.method === 'GET')
      return {
        demo: false,
        hosting: 'sites',
        webEnabled: true,
        assistantEnabled: Boolean(env.LLM_API_KEY || env.ASSISTANT_CREDENTIAL_KEY),
        setupRequired: !(await get("SELECT id FROM users WHERE role='admin' LIMIT 1")),
      };
    const publicResult = await accounts.publicRoutes(route);
    if (publicResult !== undefined) return publicResult;
    route.user = await accounts.auth(req);
    context().user = route.user;
    if (route.path === '/api/sites/pdf-packet' && route.method === 'POST') {
      const input = await body(req, 2048);
      if (
        !/^[a-f0-9]{64}$/.test(input.sha || '') ||
        !Number.isInteger(input.totalPages) ||
        input.totalPages < 1 ||
        input.totalPages > 10000 ||
        !Number.isInteger(input.inspected) ||
        input.inspected < 0 ||
        input.inspected > Math.min(40, input.totalPages) ||
        !Number.isInteger(input.scanned) ||
        input.scanned < 0 ||
        input.scanned > input.inspected
      )
        fail(400, 'PDF 预览记录无效');
      await env.DB.prepare(
        'INSERT INTO sites_pdf_packets VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,source_sha) DO UPDATE SET total_pages=excluded.total_pages,inspected=excluded.inspected,scanned=excluded.scanned,expires=excluded.expires',
      )
        .bind(
          route.user.id,
          input.sha,
          input.totalPages,
          input.inspected,
          input.scanned,
          Date.now() + 86400000,
        )
        .run();
      return { ok: true };
    }
    if (route.path === '/api/sites/previews' && route.method === 'POST') {
      const sha = requestUrl.searchParams.get('sha'),
        page = Number(requestUrl.searchParams.get('page'));
      if (!/^[a-f0-9]{64}$/.test(sha || '') || !Number.isInteger(page) || page < 0 || page > 40)
        fail(400, '文件预览标识无效');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) fail(413, '文件预览过大');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const dimensions = imageDimensions(bytes);
      if (
        bytes.length < 4 ||
        bytes[0] !== 255 ||
        bytes[1] !== 216 ||
        !dimensions ||
        dimensions[0] * dimensions[1] > 3_000_000
      )
        fail(400, '文件预览格式或尺寸无效');
      await persistentLimit(env.DB, 'preview:' + route.user.id, 90);
      const quota = await get(
        'SELECT COALESCE(SUM(size),0) AS bytes FROM sites_previews p WHERE user_id=? AND expires>? AND NOT EXISTS(SELECT 1 FROM attachments a WHERE a.sha256=p.source_sha)',
        route.user.id,
        Date.now(),
      );
      if (quota.bytes + size > 64 * 1024 * 1024) fail(413, '暂存预览过多，请稍后再上传');
      const count = await get(
        'SELECT COUNT(*) AS n FROM sites_previews WHERE user_id=? AND source_sha=? AND expires>?',
        route.user.id,
        sha,
        Date.now(),
      );
      if (
        count.n >= 9 &&
        !(await get(
          'SELECT 1 FROM sites_previews WHERE user_id=? AND source_sha=? AND page=?',
          route.user.id,
          sha,
          page,
        ))
      )
        fail(413, '文件预览数量过多');
      await env.BUCKET.put(`previews/${route.user.id}/${sha}/${page}`, bytes, {
        httpMetadata: { contentType: 'image/jpeg' },
      });
      await env.DB.prepare(
        'INSERT INTO sites_previews VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,source_sha,page) DO UPDATE SET size=excluded.size,expires=excluded.expires',
      )
        .bind(route.user.id, sha, page, 'image/jpeg', size, Date.now() + 86400000)
        .run();
      return { ok: true };
    }
    if (route.path === '/api/admin/metrics' && route.method === 'GET') {
      requireMinister(route.user);
      return observability.snapshot();
    }
    if (route.path === '/api/admin/backups/latest' && route.method === 'GET') {
      requireMinister(route.user);
      return backupService.download();
    }
    if (route.path === '/api/admin/operations/restore-drill' && route.method === 'POST') {
      requireMinister(route.user);
      const input = await body(req, 1024);
      const note = String(input.note || '').trim();
      if (!note || note.length > 200) fail(400, '请记录恢复演练的验证结果（200 字以内）');
      return transaction(db, async () => {
        await run(
          'INSERT INTO operations_events (id,type,user_id,note,created_at) VALUES (?,?,?,?,?)',
          id(),
          'restore-drill',
          route.user.id,
          note,
          now(),
        );
        await record(db, null, route.user.id, '记录恢复演练', note);
        return { ok: true };
      });
    }
    if (route.path === '/api/admin/operations' && route.method === 'GET') {
      requireMinister(route.user);
      return {
        databaseBytes: (await env.DB.prepare('SELECT 1 AS ok').run()).meta.size_after ?? null,
        attachments: await get(
          'SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS bytes FROM attachments',
        ),
        indexing: await all(
          'SELECT status,COUNT(*) AS count FROM assistant_material_files GROUP BY status',
        ),
        pendingReviews: await get(
          "SELECT COUNT(*) AS count,MIN(updated_at) AS oldest FROM claims WHERE status='submitted'",
        ),
        blockers: await get(
          "SELECT COUNT(*) AS count,MIN(blocker_since) AS oldest FROM claims WHERE blocker_reason!='' AND status IN ('active','revision')",
        ),
        providerErrors: await get(
          'SELECT COUNT(*) AS count,MAX(created_at) AS latest FROM assistant_provider_errors WHERE created_at>=?',
          new Date(Date.now() - 86400000).toISOString(),
        ),
        restoreDrill:
          (await get(
            "SELECT e.created_at AS createdAt,e.note,u.nickname AS operatorName FROM operations_events e JOIN users u ON u.id=e.user_id WHERE e.type='restore-drill' ORDER BY e.created_at DESC LIMIT 1",
          )) || null,
        backup: await backupStatus(env),
        metrics: observability.snapshot(),
        release: { version: 'sites-1', releasedAt: env.APP_RELEASED_AT || null },
        archiveLimitBytes: 1024 * 1024 * 1024,
      };
    }
    for (const handler of privateRoutes) {
      const result = await handler(route);
      if (result !== undefined) return result;
    }
    fail(404, '接口不存在');
  }
  return { dispatch, observability, db, deadlineReminders, materialIndexJobs };
}
