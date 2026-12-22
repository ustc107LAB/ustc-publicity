import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const reports = [];
mkdirSync('.audit/native-sites-20261016', { recursive: true });
for (const script of ['scripts/verify-browser-ux.mjs', 'scripts/verify-browser-model.mjs']) {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, SITE_TEST_NATIVE: 'true' },
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  writeFileSync(
    '.audit/native-sites-20261016/' + script.split('/').at(-1) + '.log',
    (result.stdout || '') + (result.stderr || ''),
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
  const json = result.stdout.match(/(\{\s*"ok": true,[\s\S]*\})\s*$/)?.[1];
  if (!json) throw Error('Browser verification report missing');
  reports.push({ script, ...JSON.parse(json) });
}
writeFileSync(
  'verification/native-browser.json',
  JSON.stringify(
    {
      at: new Date().toISOString(),
      environment: 'local-native-function-with-platform-and-model-fixtures',
      platformVerified: false,
      reports,
    },
    null,
    2,
  ) + '\n',
);
