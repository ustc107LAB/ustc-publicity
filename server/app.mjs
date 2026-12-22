import { constants, mkdirSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createStatements, openStore, seedDemo, withWriteGuard } from './store.mjs';
import { fail } from './validation.mjs';
import { requireMinister } from './permissions.mjs';
import { createHttpServer } from './http-server.mjs';
import { createAccountRoutes } from './routes/accounts.mjs';
import { createTaskRoutes } from './routes/tasks.mjs';
import { createShowcaseRoutes } from './routes/showcase.mjs';
import { createReportRoutes } from './routes/reports.mjs';
import { createStatisticsRoutes } from './routes/statistics.mjs';
import { createDownloadRoutes } from './routes/downloads.mjs';
import { createBackupRoutes } from './routes/backups.mjs';
import { createNotificationRoutes } from './routes/notifications.mjs';
import { createDraftRoutes } from './routes/drafts.mjs';
import { createWorkMaterialRoutes } from './routes/materials.mjs';
import { createAssistantRoutes } from './routes/assistant.mjs';
import { recoverInterruptedWorkProposals } from './assistant-work.mjs';
import { createObservability } from './observability.mjs';
import { createBackupService, startBackupScheduler } from './backup-service.mjs';
import { createDeadlineReminderService } from './deadline-reminders.mjs';
import { createMaterialIndexJobs } from './assistant-material-jobs.mjs';
import { createSuccessionRoutes } from './routes/succession.mjs';
import { body, cleanupPendingUploads, withBodyBudget } from './http-body.mjs';
import { id, now, record, transaction } from './store.mjs';

const packageVersion = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

// Composition root: initialize per-instance resources and wire feature routes.
export function createApp({
  httpServerFactory = createHttpServer,
  database = ':memory:',
  demo = false,
  inviteCode = '',
  setupCode = '',
  secureCookies = false,
  trustProxy = false,
  trustedProxyAddresses = [],
  throttleByIp = true,
  uploadDir,
  llmApiKey = '',
  llmBaseUrl = 'https://api.llm.ustc.edu.cn/v1',
  llmModel = 'deepseek-flash',
  llmFetch = globalThis.fetch,
  llmDnsLookup,
  llmTimeoutMs = 90000,
  assistantCredentialKey = '',
  assistantAllowedHosts = [],
  assistantBrowserOrigins = ['https://api.llm.ustc.edu.cn'],
  publicOrigins = [],
  siteProxy,
  requestTimeoutMs = 10 * 60 * 1000,
  reminderIntervalMs = 15 * 60 * 1000,
  startupReminderScan = true,
  automaticBackupDir = '',
  automaticBackupIntervalHours = 0,
  automaticBackupRetention = 14,
  logRequests = false,
  releaseVersion = process.env.APP_RELEASE_VERSION || packageVersion,
  releasedAt = process.env.APP_RELEASED_AT || '',
} = {}) {
  const releaseTime = Number.isFinite(Date.parse(releasedAt))
    ? new Date(releasedAt).toISOString()
    : null;
  const browserOrigins = [
    ...new Set(
      assistantBrowserOrigins.map((value) => {
        const url = new URL(value);
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          url.pathname !== '/'
        )
          throw Error('ASSISTANT_BROWSER_ORIGINS must contain HTTPS origins without paths');
        return url.origin;
      }),
    ),
  ];
  const db = openStore(database);
  uploadDir ??= join(database === ':memory:' ? process.cwd() : dirname(database), 'uploads');
  mkdirSync(uploadDir, { recursive: true });
  void cleanupPendingUploads(uploadDir).catch((error) =>
    console.error('Pending upload cleanup failed:', error.message),
  );
  if (demo) seedDemo(db);
  const { get, all, run } = createStatements(db);
  recoverInterruptedWorkProposals({ run });
  const observability = createObservability({ logRequests });
  const deadlineReminders = createDeadlineReminderService({
    db,
    all,
    run,
    intervalMs: reminderIntervalMs,
    startupScan: startupReminderScan,
  });
  const backupService = createBackupService({ db, all, uploadDir });
  const materialIndexJobs = createMaterialIndexJobs({ db, get, all, run }, uploadDir);
  const backupScheduler = startBackupScheduler({
    service: backupService,
    directory: automaticBackupDir,
    intervalHours: automaticBackupIntervalHours,
    retention: automaticBackupRetention,
  });
  const databaseContext = { db, get, all, run, requireMinister };
  const accounts = createAccountRoutes({
    ...databaseContext,
    uploadDir,
    demo,
    inviteCode,
    setupCode,
    secureCookies,
    trustProxy,
    trustedProxyAddresses,
    throttleByIp,
  });
  const taskRoutes = createTaskRoutes({ ...databaseContext, uploadDir, deadlineReminders });
  const assistantRoutes = createAssistantRoutes({
    db,
    get,
    all,
    run,
    apiKey: llmApiKey,
    baseUrl: llmBaseUrl,
    model: llmModel,
    fetchImpl: llmFetch,
    ...(llmDnsLookup ? { dnsLookup: llmDnsLookup } : {}),
    allowedProviderHosts: assistantAllowedHosts,
    materialIndexJobs,
    uploadDir,
    requestTimeoutMs: llmTimeoutMs,
    credentialKey: assistantCredentialKey,
    browserOrigins,
    taskRoutes,
  });
  const privateRoutes = [
    assistantRoutes,
    createDownloadRoutes({ get, uploadDir }),
    createBackupRoutes({ requireMinister, backupService }),
    createNotificationRoutes(databaseContext),
    createSuccessionRoutes(databaseContext),
    createDraftRoutes(databaseContext),
    accounts.privateRoutes,
    createWorkMaterialRoutes({ ...databaseContext, uploadDir, materialIndexJobs }),
    taskRoutes,
    createShowcaseRoutes({ ...databaseContext, materialIndexJobs }),
    createStatisticsRoutes({ all, requireMinister }),
    createReportRoutes({ all, requireMinister }),
  ];
  async function dispatch(req, res) {
    const requestUrl = new URL(req.url, 'http://localhost');
    const context = { req, res, requestUrl, path: requestUrl.pathname, method: req.method };
    if (context.path === '/health' && context.method === 'GET') {
      try {
        get('SELECT 1 AS ok');
        await access(uploadDir, constants.R_OK | constants.W_OK);
      } catch {
        fail(503, '服务未就绪');
      }
      return {
        ok: true,
        demo,
        database: 'ok',
        uploads: 'ok',
        uptimeSeconds: observability.snapshot().uptimeSeconds,
      };
    }
    if (context.path === '/api/config' && context.method === 'GET')
      return {
        demo,
        webEnabled: true,
        assistantEnabled: Boolean(llmApiKey?.trim() || assistantCredentialKey?.trim()),
        setupRequired: !demo && !get("SELECT id FROM users WHERE role='admin' LIMIT 1"),
      };
    const publicResult = await accounts.publicRoutes(context);
    if (publicResult !== undefined) return publicResult;
    context.user = accounts.auth(req);
    return withBodyBudget(req, () =>
      withWriteGuard(
        db,
        () => {
          const account = get('SELECT status FROM users WHERE id=?', context.user.id);
          if (!account || account.status !== 'approved') fail(403, '账号已停用，请重新登录');
          const current = accounts.auth(req);
          if (current.id !== context.user.id || current.access_role !== context.user.access_role)
            fail(409, '账号职务已变化，请刷新后重试');
        },
        async () => {
          if (context.path === '/api/admin/metrics' && context.method === 'GET') {
            requireMinister(context.user);
            return { ...observability.snapshot(), assistant: assistantRoutes.snapshot() };
          }
          if (context.path === '/api/admin/operations/restore-drill' && context.method === 'POST') {
            requireMinister(context.user);
            const input = await body(context.req, 1024);
            const note = typeof input.note === 'string' ? input.note.trim() : '';
            if (!note || note.length > 200) fail(400, '请记录恢复演练的验证结果（200 字以内）');
            return transaction(db, () => {
              run(
                'INSERT INTO operations_events (id,type,user_id,note,created_at) VALUES (?,?,?,?,?)',
                id(),
                'restore-drill',
                context.user.id,
                note,
                now(),
              );
              record(db, null, context.user.id, '记录恢复演练', note);
              return { ok: true };
            });
          }
          if (context.path === '/api/admin/operations' && context.method === 'GET') {
            requireMinister(context.user);
            const databaseBytes =
              get('PRAGMA page_count').page_count * get('PRAGMA page_size').page_size;
            const attachments = get(
              'SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS bytes FROM attachments',
            );
            const indexing = all(
              'SELECT status,COUNT(*) AS count FROM assistant_material_files GROUP BY status',
            );
            const pendingReviews = get(
              "SELECT COUNT(*) AS count,MIN(updated_at) AS oldest FROM claims WHERE status='submitted'",
            );
            const blockers = get(
              "SELECT COUNT(*) AS count,MIN(blocker_since) AS oldest FROM claims WHERE blocker_reason!='' AND status IN ('active','revision')",
            );
            const providerErrors = get(
              'SELECT COUNT(*) AS count,MAX(created_at) AS latest FROM assistant_provider_errors WHERE created_at>=?',
              new Date(Date.now() - 86400000).toISOString(),
            );
            const restoreDrill = get(
              "SELECT e.created_at AS createdAt,e.note,u.nickname AS operatorName FROM operations_events e JOIN users u ON u.id=e.user_id WHERE e.type='restore-drill' ORDER BY e.created_at DESC LIMIT 1",
            );
            return {
              databaseBytes,
              attachments,
              indexing,
              pendingReviews,
              blockers,
              providerErrors,
              restoreDrill: restoreDrill || null,
              backup: backupScheduler.snapshot?.() || { enabled: false },
              metrics: observability.snapshot(),
              assistant: assistantRoutes.snapshot(),
              release: { version: releaseVersion, releasedAt: releaseTime },
              archiveLimitBytes: 1024 * 1024 * 1024,
            };
          }
          // A route returns undefined only when it does not match the request.
          for (const route of privateRoutes) {
            const result = await route(context);
            if (result !== undefined) return result;
          }
          fail(404, '接口不存在');
        },
      ),
    );
  }
  return {
    server: httpServerFactory(dispatch, {
      observability,
      requestTimeoutMs,
      connectOrigins: browserOrigins,
      publicOrigins,
      siteProxy,
    }),
    db,
    close() {
      deadlineReminders.close();
      backupScheduler.close();
    },
  };
}
