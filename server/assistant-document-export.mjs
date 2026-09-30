import { PDFDocument, GlobalFonts, createCanvas, loadImage } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import { fail } from './validation.mjs';
import { imageDimensions } from './image-dimensions.mjs';

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const PAGE_MARGIN = 66;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_IMAGE_EDGE = 1400;

function documentText(value) {
  return String(value)
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
}

function xml(value) {
  return documentText(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function fileName(title, kind) {
  const stem =
    title
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 60) || '文稿';
  return `${stem}-${kind === 'news' ? '新闻稿' : '推文'}`;
}

async function normalizeImages(images, sectionCount) {
  const result = [];
  for (const [index, image] of images.entries()) {
    const dimensions = imageDimensions(image.bytes);
    if (!dimensions || dimensions.some((value) => !value))
      fail(400, `图片「${image.name}」无法解码，请更换文件`);
    if (dimensions[0] * dimensions[1] > MAX_IMAGE_PIXELS)
      fail(413, `图片「${image.name}」尺寸过大`);
    let source;
    try {
      source = await loadImage(image.bytes);
    } catch {
      fail(400, `图片「${image.name}」无法解码，请更换文件`);
    }
    if (!source.width || !source.height || source.width * source.height > MAX_IMAGE_PIXELS)
      fail(413, `图片「${image.name}」尺寸过大`);
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(source.width, source.height));
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.drawImage(source, 0, 0, width, height);
    const bytes = await canvas.encode('jpeg', 82);
    result.push({
      caption: documentText(image.caption || ''),
      afterSection: image.afterSection ?? Math.min(index, sectionCount - 1),
      width,
      height,
      bytes,
      bitmap: await loadImage(bytes),
    });
  }
  return result;
}

function paragraph(text, style = 'Normal') {
  if (!text) return '';
  const runs = text
    .split(/\r\n?|\n/)
    .map((line) => `<w:r><w:t xml:space="preserve">${xml(line)}</w:t></w:r>`)
    .join('<w:r><w:br/></w:r>');
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${runs}</w:p>`;
}

function imageParagraph(image, index) {
  const maxWidth = 5_400_000;
  const desiredWidth = Math.min(maxWidth, Math.max(2_700_000, Math.round(image.width * 8000)));
  const height = Math.min(6_000_000, Math.round((desiredWidth * image.height) / image.width));
  const width = Math.round((height * image.width) / image.height);
  return `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="160" w:after="80"/></w:pPr><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/word" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${width}" cy="${height}"/><wp:docPr id="${index + 1}" name="配图 ${index + 1}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${index + 1}" name="image${index + 1}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImage${index + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function style(id, name, size, font, extra = '') {
  return `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}<w:pPr>${extra}</w:pPr><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
}

function docx(document, images) {
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="SimSun" w:hAnsi="SimSun" w:eastAsia="SimSun"/><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>${style('Normal', '正文', 24, 'SimSun', '<w:spacing w:line="360" w:lineRule="auto"/><w:ind w:firstLine="480"/>')}${style('Title', '标题', 40, 'Microsoft YaHei', `<w:jc w:val="center"/><w:spacing w:after="240"/><w:keepNext/>`)}${style('Subtitle', '副标题', 27, 'Microsoft YaHei', '<w:jc w:val="center"/><w:spacing w:after="220"/>')}${style('Byline', '署名', 20, 'SimSun', '<w:jc w:val="center"/><w:spacing w:after="240"/>')}${style('Lead', '导语', 25, 'SimSun', '<w:spacing w:after="160"/><w:ind w:firstLine="480"/>')}${style('Heading1', '小标题', 29, 'Microsoft YaHei', '<w:spacing w:before="280" w:after="160"/><w:keepNext/>')}${style('Caption', '图片说明', 19, 'SimSun', '<w:jc w:val="center"/><w:spacing w:after="200"/>')}</w:styles>`;
  const content = [
    paragraph(document.title, 'Title'),
    paragraph(document.subtitle, 'Subtitle'),
    paragraph(document.byline, 'Byline'),
    paragraph(document.lead, 'Lead'),
    ...document.sections.flatMap((section, sectionIndex) => [
      paragraph(section.heading, 'Heading1'),
      ...section.paragraphs.map((text) => paragraph(text)),
      ...images.flatMap((image, imageIndex) =>
        image.afterSection === sectionIndex
          ? [imageParagraph(image, imageIndex), paragraph(image.caption, 'Caption')]
          : [],
      ),
    ]),
  ].join('');
  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${content}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${images.map((_, index) => `<Relationship Id="rIdImage${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${index + 1}.jpeg"/>`).join('')}</Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const files = {
    '[Content_Types].xml': strToU8(types),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(body),
    'word/styles.xml': strToU8(styles),
    'word/_rels/document.xml.rels': strToU8(rels),
  };
  images.forEach((image, index) => {
    files[`word/media/image${index + 1}.jpeg`] = image.bytes;
  });
  return Buffer.from(zipSync(files, { level: 6 }));
}

function chineseFont() {
  const families = new Set(GlobalFonts.families.map((item) => item.family));
  // Windows Server can embed the entire YaHei collection, exceeding the upload
  // limit even for a short document. SimHei has a smaller single-face font.
  for (const name of [
    'Noto Sans SC',
    'Noto Sans CJK SC',
    'WenQuanYi Zen Hei',
    'SimHei',
    'Microsoft YaHei',
    'Microsoft JhengHei',
  ])
    if (families.has(name)) return name;
  fail(500, '服务器缺少中文字体，暂时无法生成 PDF');
}

function pdf(document, images) {
  const family = chineseFont();
  const output = new PDFDocument({
    title: document.title,
    creator: '小宣',
    compressionLevel: 9,
    encodingQuality: 82,
  });
  let context;
  let y;
  let page = 0;
  const openPage = () => {
    if (context) {
      context.fillStyle = '#6b7280';
      context.font = `10px "${family}"`;
      context.fillText(`第 ${page} 页`, A4_WIDTH - PAGE_MARGIN - 42, A4_HEIGHT - 38);
      output.endPage();
    }
    context = output.beginPage(A4_WIDTH, A4_HEIGHT);
    page++;
    y = PAGE_MARGIN;
  };
  const ensure = (height) => {
    if (y + height > A4_HEIGHT - PAGE_MARGIN) openPage();
  };
  const paragraphText = (
    text,
    {
      size = 12,
      weight = 'normal',
      color = '#111827',
      indent = 24,
      after = 8,
      align = 'left',
    } = {},
  ) => {
    const font = `${weight} ${size}px "${family}"`;
    context.font = font;
    context.fillStyle = color;
    const wraps =
      text.includes('\n') || context.measureText(text).width > A4_WIDTH - 2 * PAGE_MARGIN - indent;
    // Keep the first two lines together instead of leaving a lone line at a page end.
    ensure(size * 1.8 * (wraps ? 2 : 1));
    let first = true;
    let segment = '';
    const flush = () => {
      if (!segment) return;
      ensure(size * 1.8);
      context.font = font;
      context.fillStyle = color;
      const x =
        align === 'center'
          ? (A4_WIDTH - context.measureText(segment).width) / 2
          : PAGE_MARGIN + (first ? indent : 0);
      context.fillText(segment, x, y + size);
      y += size * 1.8;
      segment = '';
      first = false;
    };
    for (const character of text) {
      if (character === '\n') {
        if (segment) flush();
        else {
          ensure(size * 1.8);
          y += size * 1.8;
          first = false;
        }
        continue;
      }
      context.font = font;
      const max = A4_WIDTH - 2 * PAGE_MARGIN - (first ? indent : 0);
      if (segment && context.measureText(segment + character).width > max) flush();
      segment += character;
    }
    flush();
    y += after;
  };
  openPage();
  paragraphText(document.title, {
    size: 20,
    weight: 'bold',
    color: document.kind === 'news' ? '#111827' : '#1d4ed8',
    indent: 0,
    after: 12,
    align: 'center',
  });
  if (document.subtitle)
    paragraphText(document.subtitle, {
      size: 14,
      weight: 'bold',
      indent: 0,
      after: 10,
      align: 'center',
    });
  if (document.byline)
    paragraphText(document.byline, { size: 10, color: '#64748b', indent: 0, align: 'center' });
  if (document.lead) paragraphText(document.lead, { size: 12, weight: 'bold' });
  const drawImage = (image) => {
    const displayWidth = Math.min(440, Math.max(280, image.width));
    const scale = Math.min(1, 520 / ((displayWidth * image.height) / image.width));
    const fittedWidth = displayWidth * scale;
    const displayHeight = (fittedWidth * image.height) / image.width;
    ensure(displayHeight + 48);
    context.drawImage(image.bitmap, (A4_WIDTH - fittedWidth) / 2, y, fittedWidth, displayHeight);
    y += displayHeight + 8;
    if (image.caption)
      paragraphText(image.caption, { size: 10, color: '#64748b', indent: 0, align: 'center' });
  };
  for (const [sectionIndex, section] of document.sections.entries()) {
    if (section.heading) {
      ensure(70);
      y += 8;
      paragraphText(section.heading, {
        size: 15,
        weight: 'bold',
        color: document.kind === 'news' ? '#111827' : '#1d4ed8',
        indent: 0,
      });
    }
    for (const text of section.paragraphs) paragraphText(text);
    for (const image of images) if (image.afterSection === sectionIndex) drawImage(image);
  }
  context.fillStyle = '#6b7280';
  context.font = `10px "${family}"`;
  context.fillText(`第 ${page} 页`, A4_WIDTH - PAGE_MARGIN - 42, A4_HEIGHT - 38);
  output.endPage();
  return output.close();
}

export async function exportWorkDocument(input, sourceImages = []) {
  const document = {
    ...input,
    ...Object.fromEntries(
      ['title', 'subtitle', 'byline', 'lead'].map((field) => [
        field,
        documentText(input[field] || ''),
      ]),
    ),
    sections: input.sections.map((section) => ({
      heading: documentText(section.heading || ''),
      paragraphs: section.paragraphs.map(documentText),
    })),
  };
  const images = await normalizeImages(sourceImages, document.sections.length);
  const stem = fileName(document.title, document.kind);
  const word = docx(document, images);
  const printable = pdf(document, images);
  return [
    {
      name: `${stem}.docx`,
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: word.toString('base64'),
    },
    { name: `${stem}.pdf`, type: 'application/pdf', data: printable.toString('base64') },
  ];
}
