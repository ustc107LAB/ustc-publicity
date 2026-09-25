import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';

const MAX_INSPECTED_PAGES = 40;
const MAX_RENDERED_PAGES = 8;
const MAX_PAGE_PIXELS = 3_000_000;
const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MIN_TEXT_CHARACTERS = 40;

export async function renderScannedPdfPages(
  path,
  imageLimit = MAX_RENDERED_PAGES,
  byteLimit = MAX_TOTAL_BYTES,
) {
  const [{ createCanvas }, { getDocument }] = await Promise.all([
    import('@napi-rs/canvas'),
    import('pdfjs-dist/legacy/build/pdf.mjs'),
  ]);
  const loading = getDocument({
    data: new Uint8Array(await readFile(path)),
    isEvalSupported: false,
    enableXfa: false,
    useSystemFonts: true,
    maxImageSize: 12_000_000,
    stopAtErrors: true,
  });
  try {
    const document = await loading.promise;
    const inspected = Math.min(document.numPages, MAX_INSPECTED_PAGES);
    const images = [];
    let omitted = 0;
    let totalBytes = 0;
    for (let pageNumber = 1; pageNumber <= inspected; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const text = await page.getTextContent();
      const textCharacters = text.items.reduce(
        (total, item) => total + String(item.str || '').replace(/\s/g, '').length,
        0,
      );
      if (textCharacters >= MIN_TEXT_CHARACTERS) {
        page.cleanup();
        continue;
      }
      if (images.length >= Math.min(imageLimit, MAX_RENDERED_PAGES)) {
        omitted++;
        page.cleanup();
        continue;
      }
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(
        2.5,
        1600 / base.width,
        Math.sqrt(MAX_PAGE_PIXELS / (base.width * base.height)),
      );
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
      let bytes = canvas.toBuffer('image/png');
      let mime = 'image/png';
      if (bytes.length > MAX_PAGE_BYTES) {
        bytes = canvas.toBuffer('image/jpeg', { quality: 0.9 });
        mime = 'image/jpeg';
      }
      if (
        bytes.length > MAX_PAGE_BYTES ||
        totalBytes + bytes.length > Math.min(byteLimit, MAX_TOTAL_BYTES)
      )
        omitted++;
      else {
        totalBytes += bytes.length;
        images.push({ bytes, mime, description: `第 ${pageNumber} 页扫描图`, pageNumber });
      }
      page.cleanup();
    }
    return {
      images,
      omitted,
      unexamined: document.numPages - inspected,
      totalPages: document.numPages,
    };
  } finally {
    await loading.destroy();
  }
}

export function renderScannedPdfPagesInWorker(path, imageLimit, byteLimit) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./assistant-pdf-page-worker.mjs', import.meta.url), {
      workerData: { path, imageLimit, byteLimit },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      worker.terminate().catch(() => {});
      callback(value);
    };
    const timeout = setTimeout(() => finish(reject, Error('PDF 页面渲染超时')), 60000);
    worker.once('message', (message) => {
      if (!message?.ok) return finish(reject, Error(message?.error || 'PDF 页面无法渲染'));
      finish(resolve, {
        ...message,
        images: (message.images || []).map((image) => ({
          ...image,
          bytes: Buffer.from(image.bytes),
        })),
      });
    });
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      if (!settled) finish(reject, Error(`PDF 页面渲染中断 (${code})`));
    });
  });
}
