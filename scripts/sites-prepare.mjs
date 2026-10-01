// Generate the portable copies from reviewed source, without touching runtime data.
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { portSources } from './sites-port.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, '.sites-runtime/source');
await mkdir(output, { recursive: true });
const overrides = join(root, 'sites/overrides');
await mkdir(join(overrides, 'routes'), { recursive: true });
const source = (name) => readFile(join(root, 'server', name), 'utf8');
let docxTemplate = (await source('assistant-document-export.mjs')).replaceAll(
  'images.map((_, index)',
  'images.map((image, index)',
);
docxTemplate = docxTemplate.slice(
  docxTemplate.indexOf('function documentText'),
  docxTemplate.indexOf('function chineseFont'),
);
docxTemplate = docxTemplate.replace(
  /async function normalizeImages[\s\S]*?\n\}\n\nfunction paragraph/,
  'function paragraph',
);
docxTemplate = docxTemplate
  .replaceAll('image${index + 1}.jpeg', 'image${index + 1}.${image.extension}')
  .replaceAll('image${index + 1}.jpeg', 'image${index + 1}.${image.extension}');
docxTemplate = docxTemplate.replace(
  '<Default Extension="jpeg" ContentType="image/jpeg"/>',
  '<Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/>',
);
await writeFile(
  join(output, 'docx-template.mjs'),
  "import { strToU8, zipSync } from 'fflate';\n" +
    docxTemplate +
    '\nexport { docx, fileName, documentText };\n',
);
const report = await portSources(root, output);
for (const name of [
  'store.mjs',
  'password.mjs',
  'assistant-browser-relay.mjs',
  'assistant-pdf-pages.mjs',
  'assistant-document-export.mjs',
]) {
  const origin =
    name === 'assistant-browser-relay.mjs'
      ? 'browser-relay.mjs'
      : name === 'assistant-pdf-pages.mjs'
        ? 'pdf-pages.mjs'
        : name === 'assistant-document-export.mjs'
          ? 'document-export.mjs'
          : name;
  await writeFile(join(output, name), `export * from '../../sites/${origin}';\n`);
}
console.log(`Prepared ${report.modules} shared business modules for asynchronous Sites bindings.`);
