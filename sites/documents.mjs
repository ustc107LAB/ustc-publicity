import { Unzip, UnzipInflate } from 'fflate';
import { readFile } from './io.mjs';
import { getDocumentProxy } from 'unpdf';

export async function unzipBounded(bytes, include) {
  const parts = new Map();
  let entries = 0,
    size = 0;
  const unzip = new Unzip((file) => {
    if (++entries > 2000) throw Error('文档条目过多');
    if (!include(file.name)) return;
    const chunks = [];
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      size += chunk.length;
      if (size > 24 * 1024 * 1024) throw Error('文档解压超过大小限制');
      chunks.push(chunk);
      if (final) parts.set(file.name, Buffer.concat(chunks));
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 65536)
    unzip.push(bytes.subarray(offset, offset + 65536), offset + 65536 >= bytes.length);
  return parts;
}
function xmlText(bytes) {
  return String(bytes)
    .replace(/<\/(?:w:p|a:p|row)>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(
      /&(?:amp|lt|gt|quot|apos);/g,
      (value) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[value],
    )
    .replace(/\s+/g, ' ')
    .trim();
}
export async function parseDocument(path, extension) {
  const bytes = new Uint8Array(await readFile(path));
  const chunks = [];
  const add = (text, location) => {
    for (let offset = 0; offset < Math.min(text.length, 250000); offset += 1200)
      chunks.push({ content: text.slice(offset, offset + 1200), location });
  };
  if (extension === '.pdf') {
    const pdf = await getDocumentProxy(bytes);
    try {
      if (pdf.numPages > 40)
        add(`此 PDF 共 ${pdf.numPages} 页；本次仅提取前 40 页文字，后续页面未读取。`, '阅读范围');
      for (let index = 1; index <= Math.min(pdf.numPages, 40); index++) {
        const page = await pdf.getPage(index),
          content = await page.getTextContent();
        add(
          content.items.map((item) => String(item.str || '') + (item.hasEOL ? '\n' : '')).join(''),
          `第 ${index} 页`,
        );
        page.cleanup();
        if (chunks.length >= 300) break;
      }
    } finally {
      await pdf.loadingTask.destroy();
    }
  } else {
    const parts = await unzipBounded(bytes, (name) =>
      extension === '.docx'
        ? name === 'word/document.xml'
        : extension === '.pptx'
          ? /^ppt\/slides\/slide\d+\.xml$/.test(name)
          : /^xl\/(?:sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name),
    );
    const shared =
      parts
        .get('xl/sharedStrings.xml')
        ?.toString()
        .match(/<si>[\s\S]*?<\/si>/g)
        ?.map(xmlText) || [];
    for (const [name, content] of [...parts].sort(([a], [b]) =>
      a.localeCompare(b, undefined, { numeric: true }),
    )) {
      if (name.includes('sharedStrings')) continue;
      let text = content.toString();
      if (extension === '.xlsx')
        text = text.replace(
          /<c\b[^>]*t="s"[^>]*>[\s\S]*?<v>(\d+)<\/v>[\s\S]*?<\/c>/g,
          (_match, index) => shared[Number(index)] || '',
        );
      add(
        xmlText(text),
        extension === '.docx'
          ? '正文'
          : extension === '.pptx'
            ? `第 ${/slide(\d+)/.exec(name)[1]} 页幻灯片`
            : `工作表 ${/sheet(\d+)/.exec(name)[1]}`,
      );
    }
  }
  return chunks.slice(0, 300);
}
