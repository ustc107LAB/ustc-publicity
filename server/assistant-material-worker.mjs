import { parentPort, workerData } from 'node:worker_threads';
import { parseOffice } from 'officeparser';

function locationFor(metadata = {}) {
  if (metadata.pageNumber) return `第 ${metadata.pageNumber} 页`;
  if (metadata.slideNumber) return `第 ${metadata.slideNumber} 页幻灯片`;
  if (metadata.sheetName) return `工作表“${metadata.sheetName}”`;
  if (metadata.closestHeading) return `“${metadata.closestHeading}”章节`;
  return '正文';
}

try {
  const ast = await parseOffice(workerData.path, {
    fileType: workerData.extension.slice(1),
    abortSignal: AbortSignal.timeout(30000),
    ignoreComments: true,
    ignoreHeadersAndFooters: false,
    ignoreSlideMasters: true,
    extractAttachments: false,
  });
  const generated = await ast.to('chunks', {
    chunksConfig: {
      strategy: 'document-structure',
      splitBy:
        workerData.extension === '.pdf'
          ? 'page'
          : workerData.extension === '.pptx'
            ? 'slide'
            : workerData.extension === '.xlsx'
              ? 'sheet'
              : 'heading',
      maxChunkSize: 1200,
      tableSplitStrategy: 'row',
      includeMetadata: true,
    },
  });
  parentPort.postMessage({
    ok: true,
    chunks: (Array.isArray(generated.value) ? generated.value : []).map((chunk) => ({
      content: String(chunk.text || '')
        .replace(/\s+/g, ' ')
        .trim(),
      location: locationFor(chunk.metadata),
    })),
  });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      name: error?.name || 'PARSE_FAILED',
      code: error?.code || '',
      message: error?.message || String(error),
    },
  });
}
