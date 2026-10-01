import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { assets } from '../server/web-assets.mjs';
import { LATEST_SCHEMA_VERSION } from '../server/migrations/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = join(root, 'web');
const webAssets = new Set(Object.values(assets));
const codeFiles = [];
await import('./sites-prepare.mjs');

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

for (const folder of ['server', 'web', 'scripts', 'test', 'sites', '.sites-runtime/source'])
  for (const file of filesUnder(join(root, folder)))
    if (/\.(?:mjs|js)$/.test(file)) codeFiles.push(file);

for (const file of codeFiles) {
  const name = relative(root, file);
  const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `${name}: ${syntax.stderr || syntax.stdout}`);
  const source = readFileSync(file, 'utf8');
  // Override imports are relative to their generated location. The generated
  // modules below undergo the same syntax and local-import checks.
  if (name.replaceAll('\\', '/').startsWith('sites/overrides/')) continue;
  const imports = /\b(?:from\s*|import\s*\(\s*|import\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;
  for (const match of source.matchAll(imports)) {
    if (match[2].includes('${')) continue;
    const imported = resolve(dirname(file), match[2]);
    assert.ok(existsSync(imported), `${name}: missing local import ${match[2]}`);
    if (file.startsWith(webRoot + sep)) {
      assert.ok(imported.startsWith(webRoot + sep), `${name}: browser import escapes web/`);
      assert.ok(
        webAssets.has(relative(webRoot, imported).replaceAll('\\', '/')),
        `${name}: browser import ${match[2]} is absent from web asset allowlist`,
      );
    }
  }
}

const browserFiles = filesUnder(webRoot)
  .filter((file) => /\.(?:js|css|html|svg)$/.test(file))
  .map((file) => relative(webRoot, file).replaceAll('\\', '/'));
assert.deepEqual(
  browserFiles.sort(),
  [...webAssets].sort(),
  'Web asset allowlist must match web/ files',
);
for (const match of readFileSync(join(webRoot, 'index.html'), 'utf8').matchAll(
  /(?:src|href)="(\/[^"#?]+)"/g,
))
  assert.ok(assets[match[1]], `index.html: ${match[1]} is absent from web asset allowlist`);

const migrations = filesUnder(join(root, 'server', 'migrations'))
  .filter((file) => /v\d+-v\d+\.mjs$/.test(file))
  .flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/if \(schemaVersion < (\d+)\)/g)].map((match) =>
      Number(match[1]),
    ),
  )
  .sort((a, b) => a - b);
assert.deepEqual(
  migrations,
  Array.from({ length: LATEST_SCHEMA_VERSION }, (_, index) => index + 1),
  'Migration versions must be consecutive',
);

console.log(
  `Source checks passed: ${codeFiles.length} JS modules, ${browserFiles.length} web assets, ${migrations.length} migrations`,
);
