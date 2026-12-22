import { Unzip, UnzipInflate } from 'fflate';
import { posix } from 'node:path';
import { pdfTextChunks } from './pdf-reader.mjs';
import { readFile } from './fs.mjs';

const decode = (text) =>
  String(text).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, value) => {
    if (value[0] === '#') {
      const point =
        value[1].toLowerCase() === 'x'
          ? parseInt(value.slice(2), 16)
          : parseInt(value.slice(1), 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[value];
  });
const attribute = (xml, name) =>
  decode(xml.match(new RegExp(`(?:^|\\s)${name}=["']([^"']*)["']`))?.[1] || '');
const texts = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'g'))]
    .map((match) => decode(match[1].replace(/<[^>]*>/g, '')))
    .join('');
function unzipXml(bytes) {
  const files = new Map();
  let total = 0,
    count = 0,
    failure;
  const unzip = new Unzip((file) => {
    if (++count > 2000) throw Error('文档压缩项过多');
    if (!/\.xml$|\.rels$/i.test(file.name)) return;
    const buffers = [];
    file.ondata = (error, data, final) => {
      if (error) {
        failure = error;
        return;
      }
      total += data.length;
      if (total > 32 * 1024 * 1024) {
        failure = Error('文档展开内容超过安全限制');
        file.terminate();
        return;
      }
      buffers.push(data);
      if (final) {
        const value = Buffer.concat(buffers).toString('utf8');
        if (/<!DOCTYPE|<!ENTITY/i.test(value)) {
          failure = Error('不支持文档中的外部实体');
          return;
        }
        files.set(file.name, value);
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  unzip.push(bytes, true);
  if (failure) throw failure;
  return files;
}
function split(text, location) {
  const content = text.replace(/\s+/g, ' ').trim(),
    result = [];
  for (let offset = 0; offset < content.length; offset += 1080)
    result.push({ content: content.slice(offset, offset + 1200), location });
  return result;
}
export async function parseDocumentText(bytes, extension) {
  if (extension === '.pdf') return pdfTextChunks(bytes);
  const files = unzipXml(bytes);
  let chunks = [];
  if (extension === '.docx') {
    const xml = files.get('word/document.xml');
    if (!xml) throw Error('Word 正文不存在');
    let location = '正文',
      paragraph = '';
    for (const match of xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)) {
      const text = texts(
        match[0]
          .replace(/<w:br\b[^>]*\/?\s*>/g, '<w:t>\n</w:t>')
          .replace(/<w:tab\b[^>]*\/?\s*>/g, '<w:t>\t</w:t>'),
        'w:t',
      );
      if (/<w:pStyle[^>]+w:val=["'](?:Heading|标题)/i.test(match[0])) {
        chunks.push(...split(paragraph, location));
        paragraph = '';
        location = `“${text}”章节`;
      }
      paragraph += text + '\n';
    }
    chunks.push(...split(paragraph, location));
  } else if (extension === '.pptx') {
    const slides = [...files.keys()]
      .filter((file) => /^ppt\/slides\/slide\d+\.xml$/.test(file))
      .sort(
        (left, right) => Number(left.match(/slide(\d+)/)[1]) - Number(right.match(/slide(\d+)/)[1]),
      );
    if (!slides.length) throw Error('演示文稿页面不存在');
    for (const name of slides)
      chunks.push(
        ...split(
          [...files.get(name).matchAll(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g)]
            .map((paragraph) => texts(paragraph[0], 'a:t'))
            .join('\n'),
          `第 ${name.match(/slide(\d+)/)[1]} 页幻灯片`,
        ),
      );
  } else if (extension === '.xlsx') {
    const workbook = files.get('xl/workbook.xml');
    if (!workbook) throw Error('工作簿不存在');
    const shared = [
      ...(files.get('xl/sharedStrings.xml') || '').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g),
    ].map((match) => texts(match[1], 't'));
    const relations = new Map(
      [
        ...(files.get('xl/_rels/workbook.xml.rels') || '').matchAll(
          /<Relationship\b([^>]*)\/?\s*>/g,
        ),
      ].map((match) => [attribute(match[1], 'Id'), attribute(match[1], 'Target')]),
    );
    for (const sheet of workbook.matchAll(/<sheet\b([^>]*)\/?\s*>/g)) {
      const name = attribute(sheet[1], 'name'),
        target = relations.get(attribute(sheet[1], 'r:id'));
      const xml = files.get(
        target?.startsWith('/') ? target.slice(1) : posix.normalize('xl/' + target),
      );
      if (!xml) continue;
      const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)]
        .map((row) =>
          [...row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)]
            .map((cell) => {
              const type = attribute(cell[1], 't'),
                raw = cell[2].match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1] || '';
              if (type === 's') return shared[Number(raw)] || '';
              if (type === 'inlineStr') return texts(cell[2], 't');
              // Match the original officeparser contract: preserve stored values
              // for numeric, date-formatted and boolean cells. Guessing dates
              // from display formats corrupts literals such as 0 "items".
              return decode(raw);
            })
            .join('\t'),
        )
        .join('\n');
      chunks.push(...split(rows, `工作表“${name}”`));
    }
  } else throw Error('不支持的文档类型');
  let characters = 0;
  return chunks
    .filter((chunk) => {
      if (characters >= 250000) return false;
      characters += chunk.content.length;
      return true;
    })
    .slice(0, 300);
}
export async function parseInWorker(path, extension, { signal } = {}) {
  signal?.throwIfAborted();
  const result = await parseDocumentText(await readFile(path), extension);
  signal?.throwIfAborted();
  return result;
}
