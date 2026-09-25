import { parentPort, workerData } from 'node:worker_threads';
import { renderScannedPdfPages } from './assistant-pdf-pages.mjs';

try {
  parentPort.postMessage({
    ok: true,
    ...(await renderScannedPdfPages(workerData.path, workerData.imageLimit, workerData.byteLimit)),
  });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error?.message || 'PDF 页面无法渲染' });
}
