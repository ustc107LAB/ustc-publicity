import { PDFiumLibrary } from '@hyzyla/pdfium';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { nativeAsset } from './assets.mjs';
import { readFile } from './fs.mjs';
import { withNativeDocumentSlot } from './limits.mjs';

async function openDocument(bytes) {
  const module = await nativeAsset('pdfium');
  const library = await PDFiumLibrary.init({
    instantiateWasm(imports, receive) {
      WebAssembly.instantiate(module, imports).then((instance) => receive(instance, module));
      return {};
    },
  });
  try {
    return { library, document: await library.loadDocument(bytes) };
  } catch (error) {
    library.destroy();
    throw error;
  }
}
export async function pdfTextChunks(bytes) {
  const { library, document } = await openDocument(bytes);
  try {
    const chunks = [];
    let characters = 0;
    for (const page of document.pages()) {
      try {
        const text = page.getText().replace(/\s+/g, ' ').trim();
        for (
          let offset = 0;
          offset < text.length && chunks.length < 300 && characters < 250000;
          offset += 1080
        ) {
          const content = text.slice(offset, offset + 1200);
          chunks.push({ content, location: `第 ${page.number} 页` });
          characters += content.length;
        }
      } finally {
        page.close();
      }
      if (chunks.length >= 300 || characters >= 250000) break;
    }
    return chunks;
  } finally {
    document.destroy();
    library.destroy();
  }
}
export async function renderScannedPdfPages(path, imageLimit = 8, byteLimit = 20 * 1024 * 1024) {
  const { library, document } = await openDocument(await readFile(path));
  try {
    const totalPages = document.getPageCount();
    const inspected = Math.min(totalPages, 40);
    const images = [];
    let omitted = 0,
      totalBytes = 0;
    for (let pageNumber = 0; pageNumber < inspected; pageNumber++) {
      const page = document.getPage(pageNumber);
      try {
        if (page.getText().replace(/\s/g, '').length >= 40) continue;
        if (images.length >= Math.min(imageLimit, 8)) {
          omitted++;
          continue;
        }
        const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
        const scale = Math.min(2.5, 1600 / width, Math.sqrt(3000000 / (width * height)));
        const rendered = await page.render({ scale, render: 'bitmap', colorSpace: 'RGBA' });
        const bitmap = {
          width: rendered.width,
          height: rendered.height,
          data: Buffer.from(rendered.data),
        };
        let bytes = PNG.sync.write(bitmap),
          mime = 'image/png';
        if (bytes.length > 10 * 1024 * 1024) {
          bytes = Buffer.from(jpeg.encode(bitmap, 90).data);
          mime = 'image/jpeg';
        }
        if (
          bytes.length > 10 * 1024 * 1024 ||
          totalBytes + bytes.length > Math.min(byteLimit, 20 * 1024 * 1024)
        )
          omitted++;
        else {
          totalBytes += bytes.length;
          images.push({
            bytes,
            mime,
            description: `第 ${pageNumber + 1} 页扫描图`,
            pageNumber: pageNumber + 1,
          });
        }
      } finally {
        page.close();
      }
    }
    return { images, omitted, unexamined: totalPages - inspected, totalPages };
  } finally {
    document.destroy();
    library.destroy();
  }
}
export async function renderScannedPdfPagesInWorker(path, imageLimit, byteLimit, options = {}) {
  return withNativeDocumentSlot(async () => {
    const { signal } = options;
    signal?.throwIfAborted();
    const result = await renderScannedPdfPages(path, imageLimit, byteLimit);
    signal?.throwIfAborted();
    return result;
  }, options);
}
