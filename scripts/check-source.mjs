import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { assets } from '../server/web-assets.mjs';
import { LATEST_SCHEMA_VERSION } from '../server/migrations/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = join(root, 'web');
const serverRoot = join(root, 'server');
const webAssets = new Set(Object.values(assets));
const codeFiles = [];
const webSources = new Map();
const relativeImports = [];
const require = createRequire(import.meta.url);
const { SourceTextModule } = require('node:vm');

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

// Replace comments with spaces while keeping offsets, so a literal such as `style="` inside a
// comment can never be mistaken for markup.
function stripComments(source) {
  const out = [...source];
  let index = 0;
  let quote = '';
  const blank = (from, to) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  while (index < source.length) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 2;
      else {
        if (char === quote) quote = '';
        index++;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === '<' && source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      const stop = end < 0 ? source.length : end + 3;
      blank(index, stop);
      index = stop;
      continue;
    }
    index++;
  }
  return out.join('');
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

for (const folder of ['server', 'web', 'scripts', 'test', 'functions'])
  for (const file of filesUnder(join(root, folder)))
    if (/\.(?:mjs|js)$/.test(file)) codeFiles.push(file);

// Every web/ source that can carry markup: JS modules build markup in template literals and
// index.html is the only static document.
for (const file of filesUnder(webRoot))
  if (/\.(?:js|html)$/.test(file)) webSources.set(file, readFileSync(file, 'utf8'));

for (const file of codeFiles) {
  const source = readFileSync(file, 'utf8');
  // Build generators contain source-code strings. Parse actual static imports
  // instead of mistaking a quoted replacement snippet for this file's imports.
  const actualStatic = SourceTextModule
    ? new Set(new SourceTextModule(source).dependencySpecifiers)
    : null;
  for (const match of source.matchAll(
    /\b(?:from\s*|(?<dynamic>import\s*\(\s*)|import\s*)(['"])(\.{1,2}\/[^'"]+)\2/g,
  ))
    if (match.groups.dynamic || !actualStatic || actualStatic.has(match[3]))
      relativeImports.push({ file, specifier: match[3], dynamic: Boolean(match.groups.dynamic) });
}
const staticImports = relativeImports.filter((entry) => !entry.dynamic);

// 1. Syntax: one in-process ESM parse per file. `vm.SourceTextModule` parses a module without
// executing it, which is why the whole tree costs one Node process instead of 141 `--check` runs.
let syntaxFallbacks = 0;

function parseModule(source) {
  new SourceTextModule(source); // eslint-disable-line no-new -- construct-only syntax probe
}

function checkSyntax(file) {
  const name = relative(root, file);
  const source = readFileSync(file, 'utf8');
  if (SourceTextModule) {
    try {
      parseModule(source);
      return;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      let message = String(error.message);
      if (message.startsWith(name)) message = message.slice(name.length).replace(/^:\s*/, '');
      assert.fail(`${name}: ${message}`);
    }
  }
  // Node without --experimental-vm-modules (or a future removal of the API) falls back here.
  syntaxFallbacks++;
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, `${relative(root, file)}: ${checked.stderr || checked.stdout}`);
}

for (const file of codeFiles) checkSyntax(file);

// 2. Local imports must exist; browser modules must stay inside `web/` and stay allowlisted.
for (const { file, specifier } of relativeImports) {
  const name = relative(root, file);
  const imported = resolve(dirname(file), specifier);
  assert.ok(existsSync(imported), `${name}: missing local import ${specifier}`);
  if (file.startsWith(webRoot + sep)) {
    assert.ok(imported.startsWith(webRoot + sep), `${name}: browser import escapes web/`);
    assert.ok(
      webAssets.has(relative(webRoot, imported).replaceAll('\\', '/')),
      `${name}: browser import ${specifier} is absent from web asset allowlist`,
    );
  }
}

// 3. The served `web/` file set must equal the allowlist, and index.html may only cite it.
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

// 4. Migration versions must stay consecutive.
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

// 5. The page CSP forbids inline styles, so no `web/` module may write one. This guard exists
// because `style="left:…;top:…%"` on an absolutely-positioned marker, written straight into
// markup, was silently dropped by `style-src 'self'` and pinned the marker to the top-left.
const httpServer = readFileSync(join(serverRoot, 'http-server.mjs'), 'utf8');
const cspBlock = httpServer.match(/Content-Security-Policy[\s\S]*?`([^`]*)`/);
assert.ok(cspBlock, 'server/http-server.mjs: cannot locate the Content-Security-Policy header');
const csp = stripComments(cspBlock[1]).replace(/\s+/g, ' ').trim();
const styleSrc = csp.split(';').find((directive) => /^\s*style-src\b/i.test(directive));
assert.ok(
  styleSrc,
  `server/http-server.mjs: the page CSP has no style-src directive, so web/ inline styles are no longer checked:\n${csp}`,
);
const allowsInlineStyle =
  styleSrc.includes("'unsafe-inline'") || /'nonce-|'sha(?:256|384|512)-/.test(styleSrc);
const inlineStyles = [];
if (!allowsInlineStyle) {
  for (const [file, source] of webSources) {
    const body = stripComments(source);
    for (const match of body.matchAll(/\bstyle\s*=\s*["']/g))
      inlineStyles.push(`${relative(root, file)}:${lineOf(body, match.index)}`);
    for (const match of body.matchAll(/<style\b/gi))
      inlineStyles.push(`${relative(root, file)}:${lineOf(body, match.index)}`);
  }
}
if (inlineStyles.length) {
  const located = inlineStyles.map((entry) => `  ${entry}`).join('\n');
  assert.fail(
    `Inline styles are discarded by the page CSP (style-src ${styleSrc.trim().replace(/^style-src\s*/i, '')}) — no 'unsafe-inline', nonce or hash:\n${located}\n` +
      'Apply per-element values through the CSSOM instead, e.g. `element.style.setProperty("left", left + "%")` or `element.style.top = top + "%"` in the module that renders the marker, ' +
      'and keep only class-based rules in web/*.css. A `style="…"` attribute or a `<style>` block in JavaScript markup will render as if the declaration did not exist.',
  );
}

// 6. `previewableMimes` (server) and `canPreview` (web) decide the same MIME types; only this
// check keeps the two hand-written lists in sync.
function stringSetFrom(source, file, declaration) {
  const start = source.indexOf(declaration);
  assert.ok(start >= 0, `${relative(root, file)}: cannot locate ${declaration}`);
  const equals = source.indexOf('=', start + declaration.length);
  assert.ok(equals >= 0, `${relative(root, file)}: ${declaration} has no initializer`);
  // Descend to the container that actually holds the values, so an arrow-function parameter
  // list (`canPreview = (mime) => [...]`) is skipped instead of ending the scan immediately.
  const opening = source.slice(equals).search(/[[{]/);
  assert.ok(opening >= 0, `${relative(root, file)}: ${declaration} lists no container`);
  const closer = { '[': ']', '{': '}' };
  const stack = [];
  let end = -1;
  for (let index = equals + opening; index < source.length; index++) {
    const char = source[index];
    if (char === '[' || char === '{') stack.push(closer[char]);
    else if (char === ']' || char === '}') {
      if (stack.pop() !== char) break;
      if (!stack.length) {
        end = index + 1;
        break;
      }
    }
  }
  assert.ok(end > 0, `${relative(root, file)}: cannot delimit the initializer of ${declaration}`);
  const values = [...source.slice(start, end).matchAll(/'([^']*)'|"([^"]*)"/g)].map(
    (match) => match[1] ?? match[2],
  );
  assert.ok(values.length, `${relative(root, file)}: ${declaration} lists no MIME types`);
  return new Set(values);
}

const downloadsSource = readFileSync(join(serverRoot, 'routes', 'downloads.mjs'), 'utf8');
const downloadsFile = join(serverRoot, 'routes', 'downloads.mjs');
const previewableMimes = stringSetFrom(downloadsSource, downloadsFile, 'previewableMimes');
const uiSource = readFileSync(join(webRoot, 'ui.js'), 'utf8');
const canPreview = stringSetFrom(uiSource, join(webRoot, 'ui.js'), 'canPreview');
const onlyInDownloads = [...previewableMimes].filter((mime) => !canPreview.has(mime));
const onlyInCanPreview = [...canPreview].filter((mime) => !previewableMimes.has(mime));
if (onlyInDownloads.length || onlyInCanPreview.length)
  assert.fail(
    'server/routes/downloads.mjs `previewableMimes` and web/ui.js `canPreview` must list the same MIME types:\n' +
      `  only in previewableMimes: ${onlyInDownloads.join(', ') || '(none)'}\n` +
      `  only in canPreview: ${onlyInCanPreview.join(', ') || '(none)'}\n` +
      'Add the missing MIME type to both hand-written lists, or remove it from both.',
  );

// 7. The static relative-import graph must stay acyclic: a static cycle is evaluated in an order
// neither module controls, which is why the agreed remedy for a back-edge is a call-site
// `await import(...)` instead. Dynamic imports are therefore excluded here, and a dynamic
// back-edge that would still complete a cycle is reported in the deployment notes rather than
// hidden behind an allowlist. Any static cycle fails this check.
const graph = new Map();
for (const file of codeFiles)
  graph.set(
    file,
    staticImports
      .filter((entry) => entry.file === file)
      .map((entry) => resolve(dirname(file), entry.specifier)),
  );

function findImportCycles(edges) {
  const cycles = [];
  const state = new Map();
  const stack = [];
  const seen = new Set();
  const visit = (file) => {
    state.set(file, 'visiting');
    stack.push(file);
    for (const dependency of edges.get(file) || []) {
      if (!edges.has(dependency)) continue;
      if (state.get(dependency) === 'visiting') {
        const cycle = stack.slice(stack.indexOf(dependency)).concat(dependency);
        const key = [...new Set(cycle)].sort().join('|');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (!state.has(dependency)) visit(dependency);
    }
    stack.pop();
    state.set(file, 'done');
  };
  for (const file of edges.keys()) if (!state.has(file)) visit(file);
  return cycles;
}

const cycles = findImportCycles(graph);
if (cycles.length)
  assert.fail(
    `Static relative-import cycles must be resolved (${cycles.length}); move the back-edge to a call-site \`await import(...)\`:\n` +
      cycles
        .map((cycle) => `  ${cycle.map((file) => relative(root, file)).join('\n    -> ')}`)
        .join('\n'),
  );

// 8. `acceptsMultipart()` in server/http-server.mjs gates which routes may send a multipart body.
// We parse its predicates and require each one to still be a live route that reads multipart,
// so a stale entry (a route that was renamed or removed) is caught here. The forward direction —
// a `multipart()` call site missing from the list — is not asserted textually: multipart calls
// sit behind dynamic path matches (`path.match(...)` plus a method test), and any heuristic that
// claims to prove coverage would be less reliable than this check.
const acceptSource = stripComments(httpServer);
const acceptFunction = acceptSource.match(/function acceptsMultipart\s*\([^)]*\)\s*\{/);
assert.ok(acceptFunction, 'server/http-server.mjs: cannot locate function acceptsMultipart');
let braceDepth = 1;
let bodyEnd = acceptFunction.index + acceptFunction[0].length;
for (; bodyEnd < acceptSource.length && braceDepth > 0; bodyEnd++) {
  if (acceptSource[bodyEnd] === '{') braceDepth++;
  else if (acceptSource[bodyEnd] === '}') braceDepth--;
}
const acceptBody = acceptSource.slice(acceptFunction.index + acceptFunction[0].length, bodyEnd - 1);
const accepted = acceptBody
  .split('||')
  .map((clause, index) => {
    const literal = /path\s*===\s*(['"])((?:\\.|[^\\])*?)\1/.exec(clause);
    const pattern = /(?:^|[=(!]\s{0,4}|\breturn\s+)\/((?:\\.|[^\\/]){1,80})\/\.test\(path\)/.exec(
      clause,
    );
    const method =
      /method\s*===\s*'([A-Z]+)'/.exec(clause)?.[1] ||
      /'([A-Z]+)'\s*,\s*method\b/.exec(clause)?.[1];
    return {
      kind: literal ? 'literal' : 'regex',
      path: literal ? literal[2] : pattern?.[1],
      method: method || '?',
      line: lineOf(acceptSource, acceptFunction.index + acceptBody.indexOf(clause) + index),
    };
  })
  .filter((entry) => entry.path)
  .sort((left, right) => left.line - right.line);
assert.ok(
  accepted.length >= 5,
  `server/http-server.mjs: parsed only ${accepted.length} acceptsMultipart entries; the function shape changed and this check needs updating`,
);

// http-server.mjs only holds the predicate list itself, so it is never the module that declares
// or parses the route.
const routeSources = filesUnder(serverRoot)
  .filter((file) => /\.mjs$/.test(file) && file !== join(serverRoot, 'http-server.mjs'))
  .map((file) => [relative(root, file), stripComments(readFileSync(file, 'utf8'))]);
for (const entry of accepted) {
  const found = routeSources.filter(([, source]) => {
    const routePresent =
      entry.kind === 'literal'
        ? source.includes(`'${entry.path}'`) || source.includes(`"${entry.path}"`)
        : source.includes(entry.path);
    const methodPresent = new RegExp(
      `method\\s*===\\s*['"]${entry.method}['"]|['"]${entry.method}['"]\\s*,\\s*method`,
    ).test(source);
    return routePresent && methodPresent;
  });
  assert.ok(
    found.length,
    `server/http-server.mjs:${entry.line}: acceptsMultipart() allows ${entry.method} ${entry.path}, but no server module declares that route any more (stale entry)`,
  );
  assert.ok(
    found.some(
      ([, source]) =>
        /\bmultipart\s*\(/.test(source) ||
        (/\breadAssistantInput\s*\(/.test(source) &&
          /import\s*\{\s*readAssistantInput\s*\}\s*from\s*['"](?:\.\.\/|\.\/)assistant-input\.mjs['"]/.test(
            source,
          ) &&
          /\bmultipart\s*\(/.test(
            stripComments(readFileSync(join(serverRoot, 'assistant-input.mjs'), 'utf8')),
          )),
    ),
    `server/http-server.mjs:${entry.line}: acceptsMultipart() allows ${entry.method} ${entry.path}, but ${found
      .map(([name]) => name)
      .join(', ')} never parses a multipart body (stale entry)`,
  );
}

console.log(
  `Source checks passed: ${codeFiles.length} JS modules, ${browserFiles.length} web assets, ${migrations.length} migrations`,
);
