import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

const original = resolve('../ustc-publicity');
const rows = JSON.parse(readFileSync('.audit/native-sites-20261016/original-before.json', 'utf8'));
const changed = [];
for (const row of rows) {
  const file = join(original, row.path),
    info = statSync(file);
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (
    info.size !== row.bytes ||
    Math.abs(info.mtimeMs - row.mtimeMs) > 0.1 ||
    digest !== row.sha256
  )
    changed.push(row.path);
}
const report = {
  at: new Date().toISOString(),
  original,
  checked: rows.length,
  changed,
  contentAndModificationTimesUnchanged: changed.length === 0,
};
writeFileSync(
  'verification/native-original-preservation.json',
  JSON.stringify(report, null, 2) + '\n',
);
console.log(JSON.stringify({ checked: rows.length, changed: changed.length }));
if (changed.length) process.exitCode = 1;
