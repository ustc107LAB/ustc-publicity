import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile, readdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
export async function testRuntime(bindings = {}) {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.otf': 'font/otf',
    '.ttf': 'font/ttf',
  };
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: 'dist/server/index.js',
      compatibilityDate: '2026-09-30',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'test-' + crypto.randomUUID() },
      r2Buckets: { BUCKET: 'test-' + crypto.randomUUID() },
      bindings: {
        SETUP_CODE: 'test-setup-secret-at-least-16',
        INVITE_CODE: 'test-invite-secret-at-least-16',
        ASSISTANT_CREDENTIAL_KEY: 'test-credential-key-not-a-production-secret',
        ...bindings,
      },
      serviceBindings: {
        ASSETS: async (request) => {
          const path = new URL(request.url).pathname;
          try {
            return new Response(await readFile(join('dist/client', path)), {
              headers: { 'Content-Type': mime[extname(path)] || 'application/octet-stream' },
            });
          } catch {
            return new Response('not found', { status: 404 });
          }
        },
      },
    }),
  );
  const db = await runtime.getD1Database('DB');
  for (const name of (await readdir('drizzle')).filter((name) => name.endsWith('.sql')).sort())
    for (const sql of (await readFile('drizzle/' + name, 'utf8'))
      .split('--> statement-breakpoint')
      .filter((sql) => sql.trim()))
      await db.prepare(sql).run();
  return { runtime, db };
}
