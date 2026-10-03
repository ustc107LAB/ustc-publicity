import { parentPort, workerData } from 'node:worker_threads';
import { exportWorkDocument } from './assistant-document-export.mjs';
try {
  const files = await exportWorkDocument(
    workerData.document,
    workerData.images.map((image) => ({ ...image, bytes: Buffer.from(image.bytes) })),
  );
  parentPort.postMessage({
    ok: true,
    files: files.map(({ data, ...metadata }) => ({
      ...metadata,
      bytes: Buffer.from(data, 'base64'),
    })),
    warnings: files.warnings || [],
  });
} catch (error) {
  parentPort.postMessage({ ok: false, error: { message: error.message, status: error.status } });
}
