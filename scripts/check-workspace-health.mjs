import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  nonceHeader,
  publicOrigins,
  signature,
  signatureHeader,
  timestampHeader,
} from '../functions/protocol.mjs';

// Used for both cutover and rollback. Read the running release's private config,
// without loading it into this process or passing its secrets on the command line.
export async function checkWorkspaceHealth({
  url,
  env = {},
  timeoutMs = 3000,
  fetch: transport = globalThis.fetch,
}) {
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) ||
    endpoint.pathname !== '/health' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error('Health checks must use the local /health endpoint');
  const headers = new Headers({ accept: 'application/json' });
  if (env.SITE_PROXY_SECRET) {
    headers.set(
      'x-publicity-proxy-origin',
      publicOrigins(env.SITE_PUBLIC_ORIGINS, { allowLocal: true })[0],
    );
    headers.set(timestampHeader, String(Date.now()));
    headers.set(nonceHeader, crypto.randomUUID());
    headers.set(signatureHeader, await signature(env.SITE_PROXY_SECRET, 'GET', '/health', headers));
  }
  const response = await transport(endpoint, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw Error('Workspace health check failed');
  const health = await response.json();
  if (health.ok !== true || health.demo !== false)
    throw Error('Production workspace is not healthy');
  return health;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , url, config, ...extra] = process.argv;
    if (!url || !config || extra.length) throw Error('Invalid health check arguments');
    await checkWorkspaceHealth({ url, env: parseEnv(readFileSync(config, 'utf8')) });
    console.log('Production workspace health: ok');
  } catch {
    console.log('Production workspace health check failed');
    process.exitCode = 1;
  }
}
