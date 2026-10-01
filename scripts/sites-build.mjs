import { build } from 'esbuild';
import { writeFile, mkdir, copyFile, cp } from 'node:fs/promises';
import { assets } from '../server/web-assets.mjs';
import './sites-prepare.mjs';
await mkdir('dist/server', { recursive: true });
await mkdir('dist/client', { recursive: true });
for (const file of new Set(Object.values(assets))) {
  await mkdir('dist/client/' + file.slice(0, Math.max(0, file.lastIndexOf('/'))), {
    recursive: true,
  });
  await copyFile('web/' + file, 'dist/client/' + file);
}
for (const file of ['pdf.mjs', 'pdf.worker.mjs']) {
  await mkdir('dist/client/vendor', { recursive: true });
  await copyFile('node_modules/pdfjs-dist/build/' + file, 'dist/client/vendor/' + file);
}
await copyFile('web/sites-previews.js', 'dist/client/sites-previews.js');
await mkdir('dist/client/fonts', { recursive: true });
await copyFile('sites/assets/NotoSansSC.ttf', 'dist/client/fonts/NotoSansSC.ttf');
const output = await build({
  entryPoints: ['sites/worker.mjs'],
  outfile: 'dist/server/index.js',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2023',
  conditions: ['workerd', 'worker', 'browser'],
  external: ['node:*', 'cloudflare:*'],
  minify: true,
  metafile: true,
  logLevel: 'warning',
});
const native = Object.keys(output.metafile.inputs).filter((name) =>
  /@napi-rs|officeparser|worker_threads/.test(name),
);
if (native.length) throw Error('Native dependency reached the Site: ' + native.join(', '));
await mkdir('dist/.openai', { recursive: true });
await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
await cp('drizzle', 'dist/.openai/drizzle', { recursive: true });
await writeFile(
  '.sites-runtime/build-inputs.json',
  JSON.stringify(Object.keys(output.metafile.inputs), null, 2),
);
console.log('Sites Worker and public assets built; no database, credentials, or uploads included.');
