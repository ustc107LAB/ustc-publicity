import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.mjs';
const demo = process.argv.includes('--demo');
if (demo && process.env.NODE_ENV === 'production')
  throw new Error('Demo mode is disabled in production');
const database = resolve(
  demo ? './data/demo.sqlite' : process.env.DATABASE_PATH || './data/production.sqlite',
);
mkdirSync(dirname(database), { recursive: true });
const {
  server,
  db,
  close: closeApp,
} = createApp({
  database,
  demo,
  inviteCode: process.env.INVITE_CODE,
  setupCode: process.env.SETUP_CODE,
  secureCookies: process.env.COOKIE_SECURE === 'true',
  trustProxy: process.env.TRUST_PROXY === 'true',
  llmApiKey: process.env.LLM_API_KEY,
  llmBaseUrl: process.env.LLM_BASE_URL,
  llmModel: process.env.LLM_MODEL,
  assistantCredentialKey: process.env.ASSISTANT_CREDENTIAL_KEY,
  assistantAllowedHosts: String(process.env.ASSISTANT_ALLOWED_HOSTS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  assistantBrowserOrigins: String(
    process.env.ASSISTANT_BROWSER_ORIGINS ?? 'https://api.llm.ustc.edu.cn',
  )
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  publicOrigins: String(process.env.PUBLIC_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  ...(process.env.SITE_PROXY_SECRET
    ? {
        siteProxy: {
          secret: process.env.SITE_PROXY_SECRET,
          origins: process.env.SITE_PUBLIC_ORIGINS,
        },
        publicOrigins: String(process.env.SITE_PUBLIC_ORIGINS || '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      }
    : {}),
  trustedProxyAddresses: String(process.env.TRUSTED_PROXY_ADDRESSES || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 10 * 60 * 1000),
  reminderIntervalMs: Number(process.env.REMINDER_INTERVAL_MS || 15 * 60 * 1000),
  automaticBackupDir: process.env.AUTO_BACKUP_DIR,
  automaticBackupIntervalHours: Number(process.env.AUTO_BACKUP_INTERVAL_HOURS || 0),
  automaticBackupRetention: Number(process.env.AUTO_BACKUP_RETENTION || 14),
  logRequests: process.env.LOG_REQUESTS === 'true',
});
const host = demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1';
server.listen(Number(process.env.PORT || 8787), host, () =>
  console.log(
    `Publicity workspace: http://${host}:${server.address().port}/ (${demo ? 'LOCAL DEMO' : 'MEMBER ACCOUNTS'})`,
  ),
);
function close() {
  closeApp();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
