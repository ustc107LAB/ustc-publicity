import { parentPort, workerData } from 'node:worker_threads';
import { extractDocxImages } from './assistant-docx-images.mjs';

try {
  parentPort.postMessage({ ok: true, ...(await extractDocxImages(workerData.path)) });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error?.message || 'DOCX 图片无法提取' });
}
