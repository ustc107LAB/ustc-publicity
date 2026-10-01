import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import './sites-build.mjs';
if (!existsSync('.dev.vars')) {
  const secret = () => randomBytes(32).toString('base64url');
  writeFileSync(
    '.dev.vars',
    `SETUP_CODE=${secret()}\nINVITE_CODE=${secret()}\nASSISTANT_CREDENTIAL_KEY=${secret()}\n`,
    { flag: 'wx' },
  );
  console.log('Created ignored local development settings. Find the setup code in .dev.vars.');
}
const cli = 'node_modules/wrangler/bin/wrangler.js';
const migrated = spawnSync(process.execPath, [cli, 'd1', 'migrations', 'apply', 'DB', '--local'], {
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
});
if (migrated.status !== 0) process.exit(migrated.status || 1);
const preview = spawn(process.execPath, [cli, 'dev', '--local', '--port', '8787'], {
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
});
preview.on('exit', (code) => process.exit(code || 0));
