import { extractDocxImages } from '../../server/assistant-docx-images.mjs';
import { parseDocumentText } from './office-text.mjs';
import { readFile } from './fs.mjs';
import { renderScannedPdfPages } from './pdf-reader.mjs';
import { exportWorkDocument } from './document-export.mjs';
import { withNativeDocumentSlot } from './limits.mjs';

export async function runDocumentWorker(file, data, options = {}) {
  options.signal?.throwIfAborted();
  return withNativeDocumentSlot(async () => {
    let result;
    const name = new URL(file).pathname.split('/').at(-1);
    if (name === 'assistant-material-worker.mjs')
      result = { chunks: await parseDocumentText(await readFile(data.path), data.extension) };
    else if (name === 'assistant-docx-image-worker.mjs')
      result = await extractDocxImages(data.path);
    else if (name === 'assistant-pdf-page-worker.mjs')
      result = await renderScannedPdfPages(data.path, data.imageLimit, data.byteLimit);
    else if (name === 'assistant-export-worker.mjs') {
      const files = await exportWorkDocument(data.document, data.images || []);
      result = {
        files: files.map(({ data, ...metadata }) => ({
          ...metadata,
          bytes: Buffer.from(data, 'base64'),
        })),
        warnings: files.warnings || [],
      };
    } else throw Error('Unsupported native document operation: ' + name);
    options.signal?.throwIfAborted();
    return { ok: true, ...result };
  }, options);
}
