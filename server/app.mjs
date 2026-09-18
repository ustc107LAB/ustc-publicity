import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createStatements, openStore, seedDemo } from './store.mjs';
import { fail } from './validation.mjs';
import { requireMinister } from './permissions.mjs';
import { createHttpServer } from './http-server.mjs';
import { createAccountRoutes } from './routes/accounts.mjs';
import { createTaskRoutes } from './routes/tasks.mjs';
import { createReportRoutes } from './routes/reports.mjs';
import { createStatisticsRoutes } from './routes/statistics.mjs';
import { createDownloadRoutes } from './routes/downloads.mjs';
import { createBackupRoutes } from './routes/backups.mjs';
import { createNotificationRoutes } from './routes/notifications.mjs';
import { createWorkMaterialRoutes } from './routes/materials.mjs';
import { createAssistantRoutes } from './routes/assistant.mjs';

// Composition root: initialize per-instance resources and wire feature routes.
export function createApp({
  database = ':memory:',
  demo = false,
  inviteCode = '',
  setupCode = '',
  secureCookies = false,
  trustProxy = false,
  uploadDir,
  llmApiKey = '',
  llmBaseUrl = 'https://api.llm.ustc.edu.cn/v1',
  llmModel = 'deepseek-flash',
  llmFetch = globalThis.fetch,
  llmDnsLookup,
  llmTimeoutMs = 90000,
  assistantCredentialKey = '',
} = {}) {
  const db = openStore(database);
  uploadDir ??= join(database === ':memory:' ? process.cwd() : dirname(database), 'uploads');
  mkdirSync(uploadDir, { recursive: true });
  if (demo) seedDemo(db);
  const { get, all, run } = createStatements(db);
  const databaseContext = { db, get, all, run, requireMinister };
  const accounts = createAccountRoutes({
    ...databaseContext,
    uploadDir,
    demo,
    inviteCode,
    setupCode,
    secureCookies,
    trustProxy,
  });
  const privateRoutes = [
    createAssistantRoutes({
      db,
      get,
      all,
      run,
      apiKey: llmApiKey,
      baseUrl: llmBaseUrl,
      model: llmModel,
      fetchImpl: llmFetch,
      ...(llmDnsLookup ? { dnsLookup: llmDnsLookup } : {}),
      uploadDir,
      requestTimeoutMs: llmTimeoutMs,
      credentialKey: assistantCredentialKey,
    }),
    createDownloadRoutes({ get, uploadDir }),
    createBackupRoutes({ ...databaseContext, uploadDir }),
    createNotificationRoutes(databaseContext),
    accounts.privateRoutes,
    createWorkMaterialRoutes({ ...databaseContext, uploadDir }),
    createTaskRoutes({ ...databaseContext, uploadDir }),
    createStatisticsRoutes({ all, requireMinister }),
    createReportRoutes({ all, requireMinister }),
  ];
  async function dispatch(req, res) {
    const requestUrl = new URL(req.url, 'http://localhost');
    const context = { req, res, requestUrl, path: requestUrl.pathname, method: req.method };
    if (context.path === '/health' && context.method === 'GET') return { ok: true, demo };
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
    // A route returns undefined only when it does not match the request.
    for (const route of privateRoutes) {
      const result = await route(context);
      if (result !== undefined) return result;
    }
    fail(404, '接口不存在');
  }
  return { server: createHttpServer(dispatch), db };
}
