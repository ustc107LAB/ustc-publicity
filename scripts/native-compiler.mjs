import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { resolve, join } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const core = join(root, 'server');
const native = join(root, 'functions/native');
const posix = (file) => file.replaceAll('\\', '/');
const replacements = new Map(
  Object.entries({
    'assistant-document-export.mjs': 'document-export.mjs',
    'assistant-pdf-pages.mjs': 'pdf-reader.mjs',
    'document-worker.mjs': 'worker.mjs',
    'backup-service.mjs': 'backup.mjs',
    'assistant-material-jobs.mjs': 'jobs.mjs',
    'assistant-browser-relay.mjs': 'browser-relay.mjs',
    'assistant-guardrails.mjs': 'guardrails.mjs',
    'observability.mjs': 'observability.mjs',
  }).map(([from, to]) => [posix(join(core, from)), join(native, to)]),
);
const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));

export async function compileNative({ entryPoints, outfile, outdir, minify = false }) {
  const plugins = [
    {
      name: 'qoder-native-runtime',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.namespace === 'native-builtins') return { path: args.path, external: true };
          if (args.path === 'node:sqlite') return { path: join(native, 'sqlite.mjs') };
          if (args.path === '@napi-rs/canvas') return { path: join(native, 'image-canvas.mjs') };
          if (['node:fs', 'fs', 'node:fs/promises', 'fs/promises'].includes(args.path))
            return { path: join(native, 'fs.mjs') };
          const standard = args.path.replace(/^node:/, '');
          if (builtins.has(standard))
            return { path: 'node:' + standard, namespace: 'native-builtins' };
          if (args.path.startsWith('.')) {
            const target = posix(resolve(args.resolveDir, args.path));
            if (replacements.has(target)) return { path: replacements.get(target) };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'native-builtins' }, (args) => ({
          contents: `import * as value from ${JSON.stringify(args.path)}; module.exports = value.default || value;`,
          loader: 'js',
        }));
        builder.onLoad({ filter: /server[\\/]app\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          if (!contents.includes('httpServerFactory = createHttpServer'))
            throw Error('Core transport composition changed');
          contents = contents.replace(
            "import { createHttpServer } from './http-server.mjs';",
            "import { createFetchTransport as createHttpServer } from './fetch-transport.mjs';",
          );
          contents =
            `import { nativeContext } from ${JSON.stringify(posix(join(native, 'context.mjs')))};\n` +
            contents;
          contents =
            `import { createNativeTransferRoutes } from ${JSON.stringify(posix(join(native, 'transfers.mjs')))};\n` +
            contents;
          contents =
            `import { createNativeImportRoutes } from ${JSON.stringify(posix(join(native, 'import.mjs')))};\n` +
            contents;
          contents = contents.replace(
            'const privateRoutes = [',
            'const privateRoutes = [createNativeImportRoutes(),createNativeTransferRoutes(),',
          );
          contents = contents.replace(
            'context.user = accounts.auth(req);',
            'context.user = accounts.auth(req); nativeContext().user = context.user;',
          );
          contents = contents.replace(
            'recoverInterruptedWorkProposals({ run });',
            'if (nativeContext().recoverInterrupted) recoverInterruptedWorkProposals({ run });',
          );
          return { contents, loader: 'js' };
        });
        builder.onLoad({ filter: /server[\\/]routes[\\/]accounts\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          if (!contents.includes('const attempts = new Map();'))
            throw Error('Core login throttle changed');
          contents =
            `import { sharedLoginAttempts } from ${JSON.stringify(posix(join(native, 'login-attempts.mjs')))};\n` +
            contents;
          return {
            contents: contents.replace(
              'const attempts = new Map();',
              'const attempts = sharedLoginAttempts();',
            ),
            loader: 'js',
          };
        });
        builder.onLoad({ filter: /server[\\/]assistant-provider\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          if (!contents.includes('export async function fetchProvider('))
            throw Error('Core provider composition changed');
          contents = contents.replace(
            'export async function fetchProvider(',
            'async function coreFetchProvider(',
          );
          contents =
            `import { withSuspendedProvider } from ${JSON.stringify(posix(join(native, 'provider-io.mjs')))};\n` +
            contents;
          contents +=
            '\nexport function fetchProvider(...args) { return withSuspendedProvider(() => coreFetchProvider(...args)); }\n';
          return { contents, loader: 'js' };
        });
        builder.onLoad({ filter: /server[\\/]routes[\\/]assistant-control\.mjs$/ }, (args) => {
          const contents = readFileSync(args.path, 'utf8');
          if (!contents.includes('const image = browserRelay.image('))
            throw Error('Core browser image route changed');
          return {
            contents: contents.replace(
              'const image = browserRelay.image(',
              'const image = await browserRelay.image(',
            ),
            loader: 'js',
          };
        });
        builder.onLoad({ filter: /server[\\/]http-server\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          contents = contents.replace("import { createServer } from 'node:http';", '');
          const marker = contents.indexOf('export function createHttpServer(');
          if (marker < 0) throw Error('Core HTTP adapter changed');
          contents = contents.slice(0, marker);
          if (!contents.includes('const result = await dispatch(req, res);'))
            throw Error('Core result dispatch changed');
          contents =
            `import { prepareNativeDownload } from ${JSON.stringify(posix(join(native, 'transfers.mjs')))};\n` +
            contents;
          contents = contents.replace(
            'const result = await dispatch(req, res);',
            'const result = await prepareNativeDownload(req, await dispatch(req, res));',
          );
          contents = contents.replace(
            "import { createSiteProxyGuard } from './site-proxy.mjs';",
            "const createSiteProxyGuard = () => { throw Error('Independent backend proxies are disabled in the native runtime'); }; ",
          );
          return { contents, loader: 'js' };
        });
        builder.onLoad({ filter: /sqlite-wasm[\\/]dist[\\/]index\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          const marker =
            'if (!cache.memory) cache.memory = target.memory instanceof WebAssembly.Memory ? target.memory : target.exports.memory;';
          if (!contents.includes(marker)) throw Error('SQLite heap wrapper changed');
          contents = contents.replace(
            marker,
            'if (!cache.memory) cache.memory = target.memory instanceof WebAssembly.Memory ? target.memory : (target.exports?.memory || globalThis.__publicitySqliteMemory || globalThis.sqlite3ApiConfig?.memory); if (!cache.memory) throw Error("SQLite memory unavailable: exports=" + !!target.exports?.memory + " configured=" + !!globalThis.__publicitySqliteMemory);',
          );
          return { contents, loader: 'js' };
        });
        builder.onLoad({ filter: /server[\\/]http-body\.mjs$/ }, (args) => {
          let contents = readFileSync(args.path, 'utf8');
          if (!contents.includes('export async function multipart('))
            throw Error('Core multipart parser changed');
          contents = contents.replace(
            'export async function multipart(',
            'async function coreMultipart(',
          );
          contents =
            `import { attachStagedUploads } from ${JSON.stringify(posix(join(native, 'transfers.mjs')))};\n` +
            contents;
          contents +=
            '\nexport async function multipart(req, options) { return attachStagedUploads(req, await coreMultipart(req, options), options); }\n';
          return { contents, loader: 'js' };
        });
      },
    },
  ];
  return build({
    entryPoints,
    outfile,
    outdir,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'import'],
    plugins,
    minify,
    charset: 'utf8',
    target: 'es2022',
    banner: {
      js: "import { Buffer as RuntimeBuffer } from 'node:buffer'; if (!globalThis.Buffer) globalThis.Buffer = RuntimeBuffer;",
    },
    metafile: true,
    sourcemap: false,
  });
}
