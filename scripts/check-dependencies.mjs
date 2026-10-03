import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
const root = new URL('../', import.meta.url);
const require = createRequire(new URL('package.json', root));
try {
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw Error('Node.js 24 or newer is required');
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  for (const name of Object.keys(pkg.dependencies)) {
    let directory = dirname(require.resolve(name));
    let installed;
    while (directory !== dirname(directory)) {
      const path = join(directory, 'package.json');
      if (existsSync(path)) {
        const found = JSON.parse(readFileSync(path, 'utf8'));
        if (found.name === name) {
          installed = found;
          break;
        }
      }
      directory = dirname(directory);
    }
    if (installed?.version !== lock.packages['node_modules/' + name]?.version)
      throw Error(`Missing or outdated dependency: ${name}`);
    await import(name === 'pdfjs-dist' ? 'pdfjs-dist/legacy/build/pdf.mjs' : name);
  }
  const { createCanvas } = await import('@napi-rs/canvas');
  createCanvas(1, 1);
  console.log('Runtime dependencies match the lockfile; native canvas is available.');
} catch (error) {
  // stdout also keeps Windows PowerShell 5.1 from throwing NativeCommandError
  // before the launcher can inspect the nonzero exit code and install packages.
  console.log(error.message);
  process.exitCode = 1;
}
