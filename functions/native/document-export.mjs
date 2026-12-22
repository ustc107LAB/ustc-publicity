import { documentLayout } from '../../server/assistant-document-layout.mjs';
import { fail } from '../../server/validation.mjs';
import { normalizeDocumentImages } from './images.mjs';
import { preparePdf } from './pdf-canvas.mjs';
import { documentText, fileName, docx, pdf } from './generated-document.mjs';
import { withNativeDocumentSlot } from './limits.mjs';

export async function exportWorkDocument(input, sourceImages = []) {
  const { widthMm, heightMm, ...requestedLayout } = input.layout || {};
  const document = {
    ...input,
    layout: documentLayout(requestedLayout),
    ...Object.fromEntries(
      ['title', 'subtitle', 'byline', 'lead'].map((name) => [
        name,
        documentText(input[name] || ''),
      ]),
    ),
    sections: input.sections.map((section) => ({
      heading: documentText(section.heading || ''),
      paragraphs: section.paragraphs.map(documentText),
    })),
  };
  const images = await normalizeDocumentImages(sourceImages, document.sections.length);
  const word = docx(document, images);
  if (word.length > 10 * 1024 * 1024) fail(413, '生成的 Word 超过 10 MiB，请减少内容或配图后重试');
  await preparePdf(images);
  const warnings = [];
  const printable = Buffer.from(await pdf(document, images, warnings));
  if (printable.length > 10 * 1024 * 1024)
    fail(413, '生成的 PDF 超过 10 MiB，请减少内容或配图后重试');
  const stem = fileName(document.title, document.kind);
  const files = [
    {
      name: `${stem}.docx`,
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: word.toString('base64'),
    },
    { name: `${stem}.pdf`, type: 'application/pdf', data: printable.toString('base64') },
  ];
  files.warnings = warnings;
  return files;
}
export async function exportWorkDocumentInWorker(document, images = [], options = {}) {
  return withNativeDocumentSlot(async () => {
    const { signal } = options;
    signal?.throwIfAborted();
    const files = await exportWorkDocument(document, images);
    signal?.throwIfAborted();
    const output = files.map(({ data, ...metadata }) => ({
      ...metadata,
      bytes: Buffer.from(data, 'base64'),
    }));
    output.warnings = files.warnings;
    return output;
  }, options);
}
