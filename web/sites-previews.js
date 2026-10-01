const pending = new WeakMap();
async function sha(file) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}
async function save(blob, digest, page, signal) {
  const response = await fetch(`/api/sites/previews?sha=${digest}&page=${page}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'image/jpeg' },
    body: blob,
    signal,
  });
  if (!response.ok) throw Error((await response.json()).error || '文件预览准备失败');
}
async function jpeg(image, width, height) {
  const scale = Math.min(
    1,
    1400 / Math.max(width, height),
    Math.sqrt(3_000_000 / (width * height)),
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(Error('图片预览失败'))),
      'image/jpeg',
      0.85,
    ),
  );
}
async function prepare(file, scanPdf, signal) {
  const digest = await sha(file);
  if (/\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
    const bitmap = await createImageBitmap(file);
    try {
      if (bitmap.width * bitmap.height > 40_000_000) throw Error('图片尺寸过大');
      await save(await jpeg(bitmap, bitmap.width, bitmap.height), digest, 0, signal);
    } finally {
      bitmap.close();
    }
  } else if (scanPdf && /\.pdf$/i.test(file.name)) {
    const pdfjs = await import('/vendor/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
    const loading = pdfjs.getDocument({
      data: await file.arrayBuffer(),
      isEvalSupported: false,
      enableXfa: false,
      maxImageSize: 12_000_000,
      useSystemFonts: true,
    });
    try {
      const pdf = await loading.promise;
      let rendered = 0,
        inspected = 0,
        scanned = 0;
      for (let number = 1; number <= Math.min(pdf.numPages, 40); number++) {
        signal?.throwIfAborted();
        const page = await pdf.getPage(number);
        const text = await page.getTextContent();
        inspected++;
        if (
          text.items.reduce(
            (total, item) => total + String(item.str || '').replace(/\s/g, '').length,
            0,
          ) >= 40
        ) {
          page.cleanup();
          continue;
        }
        scanned++;
        if (rendered >= 8) {
          page.cleanup();
          continue;
        }
        const base = page.getViewport({ scale: 1 }),
          scale = Math.min(2, 1400 / base.width, Math.sqrt(3_000_000 / (base.width * base.height))),
          viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        if (!blob) throw Error('PDF 页面预览失败');
        await save(blob, digest, number, signal);
        rendered++;
        page.cleanup();
      }
      const response = await fetch('/api/sites/pdf-packet', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: digest, totalPages: pdf.numPages, inspected, scanned }),
        signal,
      });
      if (!response.ok) throw Error('PDF 预览记录保存失败');
    } finally {
      await loading.destroy();
    }
  }
}
export async function prepareSitesPreviews(path, data, signal) {
  if (!(data instanceof FormData)) return;
  const scanPdf = ['/api/assistant/chat', '/api/assistant/work/plan'].includes(path);
  for (const file of data.values())
    if (file instanceof File && file.size) {
      let jobs = pending.get(file);
      if (!jobs) {
        jobs = new Map();
        pending.set(file, jobs);
      }
      let job = jobs.get(scanPdf);
      if (!job) {
        job = prepare(file, scanPdf, signal);
        jobs.set(scanPdf, job);
      }
      try {
        await job;
      } catch (error) {
        jobs.delete(scanPdf);
        throw error;
      }
    }
}
