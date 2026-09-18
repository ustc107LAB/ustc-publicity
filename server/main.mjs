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
const { server, db } = createApp({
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
});
const host = demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1';
server.listen(Number(process.env.PORT || 8787), host, () =>
  console.log(
    `Publicity workspace: http://${host}:${server.address().port}/ (${demo ? 'LOCAL DEMO' : 'MEMBER ACCOUNTS'})`,
  ),
);
function close() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
