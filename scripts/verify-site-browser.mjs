import { spawnSync } from 'node:child_process';

for (const script of ['scripts/verify-browser-ux.mjs', 'scripts/verify-browser-model.mjs']) {
  const result = spawnSync(process.execPath, [script], {
    stdio: 'inherit',
    env: { ...process.env, SITE_TEST_PROXY: 'true' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
