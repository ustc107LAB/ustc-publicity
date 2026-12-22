import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { compileNative } from './native-compiler.mjs';

await import('./prepare-remote-assets.mjs');
const directory = resolve('.audit/native-sites-20261016');
mkdirSync(directory, { recursive: true });
await compileNative({
  entryPoints: ['scripts/native-test-entry.mjs'],
  outfile: resolve(directory, 'deno-verification-runtime.mjs'),
});
const bundled = resolve(directory, 'deno/package/deno.exe');
const deno = process.env.DENO_BIN || (existsSync(bundled) ? bundled : 'deno');
const result = spawnSync(
  deno,
  [
    'run',
    '--no-prompt',
    '--node-modules-dir=manual',
    '--deny-read',
    '--deny-write',
    '--deny-net',
    '--deny-env',
    '--deny-ffi',
    'verification/native-deno-probe.mjs',
  ],
  { encoding: 'utf8', env: { ...process.env, DENO_DIR: resolve(directory, 'deno-cache') } },
);
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
if (result.error) throw Error('需要本机 Deno，或设置 DENO_BIN。' + result.error.message);
if (result.status !== 0) process.exit(result.status || 1);
const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
writeFileSync(
  'verification/native-deno.json',
  JSON.stringify({ at: new Date().toISOString(), ...report }, null, 2) + '\n',
);
