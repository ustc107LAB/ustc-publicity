import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileNative } from './native-compiler.mjs';
import { createNativeTestClient } from '../test/native-test-client.mjs';
import { createPlatformStore } from '../functions/native/platform-store.mjs';
import { remoteAssets } from '../functions/native/remote-assets.mjs';
import { assets } from '../server/web-assets.mjs';

let ready;
export async function nativeTestRuntime() {
  ready ??= (async () => {
    mkdirSync(resolve('.audit/native-sites-20261016'), { recursive: true });
    const output = resolve(
      '.audit/native-sites-20261016/verification-runtime-' + process.pid + '.mjs',
    );
    await compileNative({
      entryPoints: ['scripts/native-test-entry.mjs'],
      outfile: output,
    });
    const runtime = await import(pathToFileURL(output).href);
    await runtime.initializeNativeRuntime(createAssetBlobs(seedAssetObjects()));
    return runtime;
  })();
  return ready;
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
function createAssetBlobs(objects) {
  return {
    async asset(key, metadata) {
      const bytes = objects.get(key);
      if (!bytes) throw Error('Missing native test asset');
      if (bytes.length !== metadata.size || digest(bytes) !== metadata.sha256)
        throw Error('Native test asset integrity failure');
      return bytes;
    },
  };
}
function seedAssetObjects() {
  const objects = new Map();
  for (const spec of Object.values(remoteAssets))
    objects.set(
      spec.key,
      readFileSync(resolve('.audit/native-assets', spec.key.split('/').at(-1))),
    );
  return objects;
}
export function nativeTestAssetBlobs() {
  return createAssetBlobs(seedAssetObjects());
}

// Local HTTP/PG/Storage fixture, not an independent production backend. Each API
// request constructs a new native handler and shares only the platform fixture.
export async function createNativeTestWorkspace(options = {}) {
  const core = await nativeTestRuntime(),
    client = createNativeTestClient();
  const store = createPlatformStore(client),
    objects = seedAssetObjects();
  let next = 0,
    base,
    inspection,
    savedVersion;
  const blobs = {
    chunkBytes: 4 * 1024 * 1024,
    ...createAssetBlobs(objects),
    async put(bytes) {
      const key = String(next++);
      objects.set(key, Buffer.from(bytes));
      return { key, size: bytes.length, sha256: digest(bytes) };
    },
    async get(chunk) {
      return objects.get(chunk.key);
    },
    async remove(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
  const inspectContext = { blobs };
  async function syncInspection() {
    const head = await store.readHead(),
      bytes = await store.readDatabase(head);
    if (!bytes) return;
    core.withNativeContext(inspectContext, () => {
      if (!inspection) {
        inspectContext.databaseBytes = bytes;
        inspection = new core.DatabaseSync();
      } else inspection.replace(bytes);
      savedVersion = inspection.version;
    });
  }
  async function applyInspectionChanges() {
    if (!inspection || inspection.version === savedVersion) return;
    const bytes = inspection.export(),
      lease = await store.acquire();
    try {
      await lease.commit(bytes, lease.head().files);
      savedVersion = inspection.version;
    } finally {
      await lease.release();
    }
  }
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, base);
      if (!url.pathname.startsWith('/functions/v1/app/')) {
        const file = assets[url.pathname];
        if (!file) {
          res.statusCode = 404;
          res.end();
          return;
        }
        let bytes = readFileSync(resolve('web', file));
        if (file === 'index.html')
          bytes = Buffer.from(
            bytes
              .toString()
              .replace(
                '<head>',
                '<head>\n<meta name="publicity-api-base" content="/functions/v1/app" />\n<meta name="publicity-runtime" content="qoder-native" />',
              ),
          );
        res.setHeader(
          'content-type',
          file.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : file.endsWith('.js')
              ? 'text/javascript; charset=utf-8'
              : file.endsWith('.css')
                ? 'text/css'
                : 'image/svg+xml',
        );
        res.setHeader(
          'content-security-policy',
          `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ${(options.assistantBrowserOrigins || ['https://api.llm.ustc.edu.cn']).join(' ')}; base-uri 'none'; frame-ancestors 'self'; form-action 'self'`,
        );
        res.end(bytes);
        return;
      }
      requests.push({ method: req.method, path: url.pathname });
      await applyInspectionChanges();
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers))
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) controller.abort();
      });
      const request = new Request(
        base + url.pathname.slice('/functions/v1/app'.length) + url.search,
        {
          method: req.method,
          headers,
          signal: controller.signal,
          ...(!['GET', 'HEAD'].includes(req.method)
            ? { body: Readable.toWeb(req), duplex: 'half' }
            : {}),
        },
      );
      const handler = core.createNativeHandler({
        bindings: () => ({ supabase: client, blobs }),
        allowEmpty: options.allowEmpty,
        appOptions: {
          ...options,
          publicOrigins: [base],
          releaseVersion: 'native-local-verification',
          releasedAt: '',
        },
      });
      const response = await handler(request, {
        remoteAddr: { hostname: req.socket.remoteAddress },
      });
      res.statusCode = response.status;
      for (const [name, value] of response.headers)
        if (!['set-cookie', 'content-length', 'transfer-encoding', 'connection'].includes(name))
          res.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      if (response.body)
        for await (const bytes of response.body) {
          if (!res.write(bytes)) await new Promise((resolve) => res.once('drain', resolve));
        }
      await syncInspection();
      res.end();
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const app = {
    server,
    close() {},
    db: {
      prepare(sql) {
        return Object.fromEntries(
          ['get', 'all', 'run'].map((method) => [
            method,
            (...args) =>
              core.withNativeContext(inspectContext, () =>
                inspection.prepare(sql)[method](...args),
              ),
          ]),
        );
      },
      exec(sql) {
        return core.withNativeContext(inspectContext, () => inspection.exec(sql));
      },
      close() {
        inspection?.close();
      },
    },
  };
  return {
    app,
    base,
    requests,
    closeProxy: async () => {},
    async close() {
      await new Promise((resolve) => server.close(resolve));
      app.db.close();
    },
  };
}
