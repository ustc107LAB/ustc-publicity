import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import { createHash } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const referenceIndex = args.indexOf('--reference');
const reference = resolve(
  referenceIndex >= 0 ? args[referenceIndex + 1] : join(root, '../ustc-publicity'),
);
const adapters = new Set([
  'server/app.mjs',
  'server/client-address.mjs',
  'server/http-server.mjs',
  'server/main.mjs',
  'server/web-assets.mjs',
  'web/actions/showcase-actions.js',
  'web/actions/task-actions.js',
  'web/api.js',
  'web/browser-model.js',
  'web/drafts.js',
  'web/ui.js',
  'web/views/assistant-workspace.js',
  'web/views/showcase.js',
]);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function files(directory, list = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files(path, list);
    else if (entry.isFile()) list.push(relative(reference, path).replaceAll('\\', '/'));
  }
  return list;
}
const canonical = [...files(join(reference, 'server')), ...files(join(reference, 'web'))];
const checked = canonical.filter((path) => !adapters.has(path));
const mismatches = checked.filter(
  (path) =>
    !existsSync(join(root, path)) ||
    sha(readFileSync(join(root, path))) !== sha(readFileSync(join(reference, path))),
);
const policy = JSON.parse(readFileSync(join(root, 'FEATURE_PARITY.json'), 'utf8'));
console.log(
  JSON.stringify(
    {
      coreSourceMatchesOriginal: mismatches.length === 0,
      checkedFiles: checked.length,
      mismatches,
      adapterFilesRequiringRuntimeTests: [...adapters],
      ...policy,
    },
    null,
    2,
  ),
);
if (mismatches.length) process.exitCode = 1;
else if (args.includes('--require-complete') && !policy.completeParity) process.exitCode = 2;
