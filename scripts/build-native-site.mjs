import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { compileNative } from './native-compiler.mjs';
import { assets } from '../server/web-assets.mjs';

const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
const normalizeImport = (name) => {
  const value = String(name);
  // Match native-compiler.mjs: bare builtins and node:-prefixed builtins are equivalent.
  return value.startsWith('node:') || builtins.has(value) ? value.replace(/^node:/, '') : value;
};
const prohibited = new Set(
  [
    'node:sqlite',
    'node:fs',
    'node:fs/promises',
    '@napi-rs/canvas',
    'officeparser',
    'worker_threads',
  ].map(normalizeImport),
);

export function prohibitedRuntimeImports(metafile) {
  const imported = Object.values(metafile?.outputs || {}).flatMap((output) =>
    (output?.imports || []).map((entry) => entry.path),
  );
  return [
    ...new Set(
      imported.filter(
        (specifier) => typeof specifier === 'string' && prohibited.has(normalizeImport(specifier)),
      ),
    ),
  ];
}

async function main() {
  const root = resolve(import.meta.dirname, '..');
  await import('./prepare-native-sources.mjs');
  await import('./prepare-remote-assets.mjs');
  const build = await compileNative({
    entryPoints: [join(root, 'functions/native/entry.mjs')],
    outfile: join(root, 'functions/native-app.mjs'),
    minify: true,
  });
  const runtime = readFileSync(join(root, 'functions/native-app.mjs'));
  if (runtime.length > 50 * 1024 * 1024) throw Error('Function exceeds Qoder 50 MiB package limit');
  const unsupported = prohibitedRuntimeImports(build.metafile);
  if (unsupported.length) throw Error('Unsupported runtime import: ' + unsupported[0]);
  const imported = Object.values(build.metafile.outputs).flatMap((output) =>
    output.imports.map((entry) => entry.path),
  );
  const files = {
    'functions/index.ts': readFileSync(join(root, 'functions/index.ts')),
    'functions/native-app.mjs': runtime,
    'feature-parity.json': readFileSync(join(root, 'FEATURE_PARITY.json')),
  };
  const packages = new Set();
  for (const name of Object.keys(build.metafile.inputs)) {
    const parts = name.replaceAll('\\', '/').split('/'),
      index = parts.lastIndexOf('node_modules');
    if (index < 0) continue;
    const end = index + (parts[index + 1].startsWith('@') ? 3 : 2);
    packages.add(parts.slice(0, end).join('/'));
  }
  for (const folder of packages) {
    const metadata = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    for (const name of readdirSync(join(root, folder)))
      if (/^(?:license|copying|notice)(?:\.(?:txt|md))?$/i.test(name))
        files[
          'licenses/' + metadata.name.replaceAll('/', '-') + '-' + metadata.version + '-' + name
        ] = readFileSync(join(root, folder, name));
  }
  for (const name of ['FONT-LICENSE.txt', 'GPL-2.txt', 'PDFIUM-LICENSE.txt'])
    if (existsSync(join(root, 'functions/native/vendor', name)))
      files['licenses/' + name] = readFileSync(join(root, 'functions/native/vendor', name));
  // The SQLite npm wrapper declares Apache-2.0; SQLite itself is public domain.
  files['licenses/Apache-2.0.txt'] = readFileSync(join(root, 'node_modules/pdfjs-dist/LICENSE'));
  files['licenses/runtime-notices.txt'] = Buffer.from(
    'SQLite WASM engine: https://sqlite.org/wasm/ (SQLite public domain), npm wrapper @sqlite.org/sqlite-wasm Apache-2.0.\nPDFium engine and third-party notices: https://pdfium.googlesource.com/pdfium/ and package @hyzyla/pdfium.\nWenQuanYi Zen Hei source: https://packages.debian.org/fonts-wqy-zenhei ; original TTC regular face extracted with FontTools, then gzip embedded. GPL-2 font embedding exception and M+ terms are preserved.\nSupabase JS 2.57.4 is imported by the Deno npm runtime and retains its package notices.\n',
  );
  for (const file of new Set(Object.values(assets))) {
    let bytes = readFileSync(join(root, 'web', file));
    if (file === 'index.html')
      bytes = Buffer.from(
        bytes
          .toString('utf8')
          .replace(
            '<head>',
            '<head>\n    <meta name="publicity-api-base" content="/functions/v1/app" />\n    <meta name="publicity-runtime" content="qoder-native" />',
          ),
      );
    files['dist/' + file] = bytes;
    const path = join(root, 'dist', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const staging = join(root, 'release/native-candidate');
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(staging, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const manifest = {
    format: 'qoder-sites-native-candidate-v1',
    builtAt: new Date().toISOString(),
    status: 'requires-platform-verification-and-data-migration',
    webDirectory: 'dist',
    functionDirectory: 'functions',
    spa: false,
    function: {
      name: 'app',
      runtime: 'edge',
      auth_mode: 'anonymous',
      database_access: 'read_write',
    },
    schema: {
      sql: 'platform-schema.sql',
      expectedVersion: null,
      expectedFingerprint: null,
      note: 'Read live version/fingerprint; apply additive tables and full policies before Function release.',
    },
    parityRequirement: 'original-version-with-qoder-sites-only-hosting',
    completeParity: false,
    parityReport: 'feature-parity.json',
    remainingDifferences: [
      'Deadline reminders materialize on visits.',
      'Backups are complete manual ZIP exports.',
      'PDF fonts use the embedded font rather than all fonts installed on the original server.',
    ],
    runtimeImports: [...new Set(imported)].sort(),
    files: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [
        name,
        { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      ]),
    ),
  };
  files['platform-schema.sql'] = readFileSync(join(root, 'functions/native/schema.sql'));
  files['deployment.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  files['DO-NOT-PUBLISH-YET.txt'] = Buffer.from(
    '候选版本，尚未通过真实 qoder WASM/资源限制/数据迁移验收。不得覆盖现有站点。\n仅 Qoder Sites 托管；与原版尚有定时提醒、自动备份、PDF 字体差异，详见 feature-parity.json，不能标为完全等价。\n部署目录：dist + functions（只含 index.ts/native-app.mjs）。不需要 Node 后端。\n',
  );
  for (const name of ['platform-schema.sql', 'deployment.json', 'DO-NOT-PUBLISH-YET.txt'])
    writeFileSync(join(staging, name), files[name]);
  const bytes = zipSync(files, { level: 6 });
  if (bytes.length > 50 * 1024 * 1024)
    throw Error('Deployment artifact exceeds Qoder 50 MiB limit');
  const output = join(root, 'release/ustc-publicity-sites-native-candidate.zip');
  writeFileSync(output, bytes);
  writeFileSync(
    join(root, 'release/manifest.json'),
    JSON.stringify(
      {
        builtAt: manifest.builtAt,
        architecture: 'qoder-sites-native',
        status: manifest.status,
        candidate: {
          file: 'ustc-publicity-sites-native-candidate.zip',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
        independentBackend: false,
        platformVerified: false,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    JSON.stringify({
      candidate: output,
      bytes: bytes.length,
      functionBytes: runtime.length,
      independentBackend: false,
      platformVerified: false,
      files: Object.keys(files).length,
    }),
  );
}

// `npm run build:site` runs scripts/build-site.mjs, which imports this module to
// perform the build; importing this file from tests must not start a build.
const samePath = (left, right) =>
  process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (
  samePath(entry, resolve(fileURLToPath(import.meta.url))) ||
  samePath(entry, resolve(import.meta.dirname, 'build-site.mjs'))
)
  await main();
