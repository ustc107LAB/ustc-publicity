import { resolve, relative, isAbsolute } from 'node:path';
import { requireSecret, publicOrigins } from '../functions/protocol.mjs';

// This entry never rewrites .env, imports cloud data, or uses the original workspace.
requireSecret(process.env.SITE_PROXY_SECRET);
publicOrigins(process.env.SITE_PUBLIC_ORIGINS);
for (const name of ['SETUP_CODE', 'ASSISTANT_CREDENTIAL_KEY'])
  if (typeof process.env[name] !== 'string' || process.env[name].length < 32)
    throw Error(`${name} must be configured with at least 32 characters`);
const database = resolve(process.env.DATABASE_PATH || './data/production.sqlite');
const local = relative(process.cwd(), database);
if (!local || local.startsWith('..') || isAbsolute(local))
  throw Error('The site backend DATABASE_PATH must stay inside its own workspace');
process.env.COOKIE_SECURE = 'true';
await import('./main.mjs');
