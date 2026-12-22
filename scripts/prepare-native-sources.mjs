import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { format } from 'prettier';
const root = resolve(import.meta.dirname, '..');
const source = readFileSync(join(root, 'server/assistant-document-export.mjs'), 'utf8');
function between(start, end) {
  const from = source.indexOf(start),
    to = source.indexOf(end, from);
  if (from < 0 || to <= from) throw Error(`Original document module changed: ${start}`);
  return source.slice(from, to);
}
mkdirSync(join(root, 'functions/native'), { recursive: true });
writeFileSync(
  join(root, 'functions/native/generated-document.mjs'),
  await format(
    '// Generated from the original OOXML and page-layout implementations.\n' +
      "import { strToU8, zipSync } from 'fflate';\n" +
      "import { PDFDocument, chineseFont, planPdfFonts } from './pdf-canvas.mjs';\n" +
      between('function documentText(', 'async function normalizeImages(') +
      between('function paragraph(', 'function chineseFont(') +
      between('function pdf(', 'export async function exportWorkDocument(') +
      '\nexport { documentText, fileName, docx, pdf };\n',
    { parser: 'babel', singleQuote: true, printWidth: 100 },
  ),
);
console.log('Portable document source generated from original formatting logic.');
