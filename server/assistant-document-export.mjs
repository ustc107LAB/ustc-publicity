import { PDFDocument, GlobalFonts, createCanvas, loadImage } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import { fail } from './validation.mjs';
import { imageDimensions } from './image-dimensions.mjs';
import { documentLayout } from './assistant-document-layout.mjs';
import { MAX_ATTACHMENT_BYTES } from './attachments.mjs';
import { runDocumentWorker } from './document-worker.mjs';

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

function imageParagraph(image, index, layout) {
  const desiredWidth = Math.round(layout.imageWidthMm * 36000);
  const maximumHeight =
    Math.max(30, layout.heightMm - layout.page.topMm - layout.page.bottomMm - 50) * 36000;
  const height = Math.min(maximumHeight, Math.round((desiredWidth * image.height) / image.width));
  const width = Math.round((height * image.width) / image.height);
  return `<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:spacing w:before="160" w:after="80" w:line="240" w:lineRule="auto"/>${image.caption ? '<w:keepNext/>' : ''}</w:pPr><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${width}" cy="${height}"/><wp:docPr id="${index + 1}" name="配图 ${index + 1}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${index + 1}" name="image${index + 1}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImage${index + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function style(id, name, value, keepNext = false) {
  const line =
    value.lineSpacing.mode === 'exact'
      ? value.lineSpacing.value * 20
      : value.lineSpacing.value * 240;
  const rule = value.lineSpacing.mode === 'exact' ? 'exact' : 'auto';
  const halfPoints = Math.round(value.sizePt * 2);
  return `<w:style w:type="paragraph" w:styleId="${id}"${id === 'Normal' ? ' w:default="1"' : ''}><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}<w:pPr><w:jc w:val="${value.align === 'justify' ? 'both' : value.align}"/><w:spacing w:before="${Math.round(value.spaceBeforePt * 20)}" w:after="${Math.round(value.spaceAfterPt * 20)}" w:line="${Math.round(line)}" w:lineRule="${rule}"/><w:ind w:firstLine="${Math.round(value.firstLineChars * value.sizePt * 20)}" w:firstLineChars="${Math.round(value.firstLineChars * 100)}"/><w:widowControl/>${keepNext ? '<w:keepNext/>' : ''}</w:pPr><w:rPr><w:rFonts w:ascii="${xml(value.font)}" w:hAnsi="${xml(value.font)}" w:eastAsia="${xml(value.font)}"/><w:sz w:val="${halfPoints}"/><w:szCs w:val="${halfPoints}"/><w:b w:val="${value.bold ? 1 : 0}"/><w:color w:val="${value.color}"/></w:rPr></w:style>`;
}

function docx(document, images) {
  const layout = document.layout;
  const roles = {
    Normal: 'body',
    Title: 'title',
    Subtitle: 'subtitle',
    Byline: 'byline',
    Lead: 'lead',
    Heading1: 'heading',
    Caption: 'caption',
  };
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${Object.entries(
    roles,
  )
    .map(([id, role]) => style(id, role, layout.styles[role], ['Title', 'Heading1'].includes(id)))
    .join('')}</w:styles>`;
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
          ? [
              imageParagraph(image, imageIndex, document.layout),
              paragraph(image.caption, 'Caption'),
            ]
          : [],
      ),
    ]),
  ].join('');
  const twips = (mm) => Math.round((mm * 1440) / 25.4);
  const footerReference = layout.pageNumbers
    ? '<w:footerReference w:type="default" r:id="rIdFooter"/>'
    : '';
  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${content}<w:sectPr>${footerReference}<w:pgSz w:w="${twips(layout.widthMm)}" w:h="${twips(layout.heightMm)}"${layout.page.orientation === 'landscape' ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${twips(layout.page.topMm)}" w:right="${twips(layout.page.rightMm)}" w:bottom="${twips(layout.page.bottomMm)}" w:left="${twips(layout.page.leftMm)}" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${layout.pageNumbers ? '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' : ''}${images.map((_, index) => `<Relationship Id="rIdImage${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${index + 1}.jpeg"/>`).join('')}</Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${layout.pageNumbers ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' : ''}</Types>`;
  const files = {
    '[Content_Types].xml': strToU8(types),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(body),
    'word/styles.xml': strToU8(styles),
    'word/_rels/document.xml.rels': strToU8(rels),
  };
  if (layout.pageNumbers)
    files['word/footer1.xml'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>第 </w:t></w:r><w:fldSimple w:instr="PAGE"/><w:r><w:t> 页</w:t></w:r></w:p></w:ftr>',
    );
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

const FONT_ALIASES = {
  宋体: ['SimSun', '宋体'],
  仿宋: ['FangSong', '仿宋'],
  仿宋_GB2312: ['FangSong_GB2312', '仿宋_GB2312', 'FangSong'],
  楷体: ['KaiTi', '楷体'],
  黑体: ['SimHei', '黑体'],
  微软雅黑: ['Microsoft YaHei', '微软雅黑'],
};
// Resolves the font used for each layout role. Exposed separately so the caller can ask
// what the exact-font render would embed before paying for a render. Only an
// identical compact font plan can be skipped; one different family can be larger.
function planPdfFonts(document, images, compactFonts, warnings = null) {
  const fallback = chineseFont();
  const families = new Set(GlobalFonts.families.map((item) => item.family));
  const usedRoles = new Set([
    'body',
    'title',
    ...(document.subtitle ? ['subtitle'] : []),
    ...(document.byline ? ['byline'] : []),
    ...(document.lead ? ['lead'] : []),
    ...(document.sections.some((section) => section.heading) ? ['heading'] : []),
    ...(images.some((image) => image.caption) ? ['caption'] : []),
  ]);
  return Object.fromEntries(
    Object.entries(document.layout.styles).map(([role, value]) => {
      const alternatives = FONT_ALIASES[value.font] || [value.font];
      const font = compactFonts
        ? fallback
        : alternatives.find((name) => families.has(name)) || fallback;
      if (warnings && !compactFonts && !alternatives.includes(font) && usedRoles.has(role)) {
        const note = `PDF 服务器未安装「${value.font}」，使用「${fallback}」替代；Word 保留指定字体，PDF 字体尚不符合原要求。`;
        if (!warnings.includes(note)) warnings.push(note);
      }
      return [role, font];
    }),
  );
}

function pdf(document, images, warnings, compactFonts = false) {
  const fallback = chineseFont();
  const layout = document.layout;
  const points = (mm) => (mm * 72) / 25.4;
  const width = points(layout.widthMm),
    height = points(layout.heightMm);
  const left = points(layout.page.leftMm),
    right = width - points(layout.page.rightMm);
  const top = points(layout.page.topMm),
    bottom = height - points(layout.page.bottomMm);
  const fonts = planPdfFonts(document, images, compactFonts, warnings);
  const output = new PDFDocument({
    title: document.title,
    creator: '小宣',
    compressionLevel: 9,
    encodingQuality: 82,
  });
  let context,
    y,
    page = 0;
  const footer = () => {
    if (!layout.pageNumbers) return;
    context.fillStyle = '#000000';
    context.font = `10px "${fallback}"`;
    const text = `第 ${page} 页`;
    context.fillText(
      text,
      (width - context.measureText(text).width) / 2,
      height - Math.min(20, points(layout.page.bottomMm) / 2),
    );
  };
  const openPage = () => {
    if (context) {
      footer();
      output.endPage();
    }
    context = output.beginPage(width, height);
    page++;
    y = top;
  };
  const ensure = (value) => {
    if (y + value > bottom) openPage();
  };
  const lineHeight = (value) =>
    value.lineSpacing.mode === 'exact'
      ? value.lineSpacing.value
      : value.sizePt * value.lineSpacing.value;
  const paragraphText = (text, role) => {
    const value = layout.styles[role];
    const font = `${value.bold ? 'bold' : 'normal'} ${value.sizePt}px "${fonts[role]}"`;
    const step = lineHeight(value);
    const indent = value.firstLineChars * value.sizePt;
    const setFont = () => {
      context.font = font;
      context.fillStyle = '#' + value.color;
    };
    setFont();
    const wraps = text.includes('\n') || context.measureText(text).width > right - left - indent;
    ensure(value.spaceBeforePt + step * (wraps ? 2 : 1));
    y += value.spaceBeforePt;
    let first = true,
      segment = '';
    const flush = (last = false) => {
      if (!segment) return;
      ensure(step);
      setFont();
      const available = right - left - (first ? indent : 0);
      const measured = context.measureText(segment).width;
      const x =
        value.align === 'center'
          ? left + (right - left - measured) / 2
          : value.align === 'right'
            ? right - measured
            : left + (first ? indent : 0);
      const baseline = y + value.sizePt + Math.max(0, (step - value.sizePt) / 2);
      const characters = [...segment];
      if (value.align === 'justify' && !last && characters.length > 1) {
        const natural = characters.map((c) => context.measureText(c).width);
        const gap = Math.max(
          0,
          (available - natural.reduce((a, b) => a + b, 0)) / (characters.length - 1),
        );
        let position = x;
        characters.forEach((c, index) => {
          context.fillText(c, position, baseline);
          position += natural[index] + gap;
        });
      } else context.fillText(segment, x, baseline);
      y += step;
      segment = '';
      first = false;
    };
    for (const character of text) {
      if (character === '\n') {
        if (segment) flush(true);
        else {
          ensure(step);
          y += step;
          first = false;
        }
        continue;
      }
      setFont();
      if (
        segment &&
        context.measureText(segment + character).width > right - left - (first ? indent : 0)
      )
        flush();
      segment += character;
    }
    flush(true);
    y += value.spaceAfterPt;
  };
  const drawImage = (image) => {
    const caption = layout.styles.caption;
    const reserved = image.caption
      ? lineHeight(caption) * 3 + caption.spaceBeforePt + caption.spaceAfterPt + 8
      : 8;
    const requestedWidth = points(layout.imageWidthMm);
    const scale = Math.min(
      1,
      Math.max(30, bottom - top - reserved) / ((requestedWidth * image.height) / image.width),
    );
    const fittedWidth = requestedWidth * scale,
      fittedHeight = (fittedWidth * image.height) / image.width;
    ensure(fittedHeight + reserved);
    context.drawImage(
      image.bitmap,
      left + (right - left - fittedWidth) / 2,
      y,
      fittedWidth,
      fittedHeight,
    );
    y += fittedHeight + 8;
    if (image.caption) paragraphText(image.caption, 'caption');
  };
  openPage();
  paragraphText(document.title, 'title');
  if (document.subtitle) paragraphText(document.subtitle, 'subtitle');
  if (document.byline) paragraphText(document.byline, 'byline');
  if (document.lead) paragraphText(document.lead, 'lead');
  for (const [index, section] of document.sections.entries()) {
    if (section.heading) {
      ensure(
        lineHeight(layout.styles.heading) +
          lineHeight(layout.styles.body) * 2 +
          layout.styles.heading.spaceBeforePt +
          layout.styles.heading.spaceAfterPt,
      );
      paragraphText(section.heading, 'heading');
    }
    for (const text of section.paragraphs) paragraphText(text, 'body');
    for (const image of images) if (image.afterSection === index) drawImage(image);
  }
  footer();
  output.endPage();
  return output.close();
}

export async function exportWorkDocument(input, sourceImages = []) {
  const { widthMm, heightMm, ...requestedLayout } = input.layout || {};
  const document = {
    ...input,
    layout: documentLayout(requestedLayout),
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
  if (word.length > MAX_ATTACHMENT_BYTES)
    fail(413, '生成的 Word 超过 10 MiB，请减少内容或配图后重试');
  const warnings = [];
  // Rendering the PDF is the most expensive step here (per-character measureText/fillText
  // plus font subsetting), so a second full render must be provably useful. compactFonts
  // collapses every role onto the fallback family; skip it only if that plan is
  // identical, including when one large requested family differs from the fallback.
  const exactFonts = planPdfFonts(document, images, false);
  const compactFonts = planPdfFonts(document, images, true);
  const sameFonts = Object.keys(exactFonts).every(
    (role) => exactFonts[role] === compactFonts[role],
  );
  let printable = pdf(document, images, warnings);
  if (printable.length > MAX_ATTACHMENT_BYTES && !sameFonts) {
    printable = pdf(document, images, warnings, true);
    warnings.push(
      '为满足附件大小限制，PDF 使用较小的中文字体；Word 保留指定字体，PDF 字体可能与格式要求不同。',
    );
  }
  if (printable.length > MAX_ATTACHMENT_BYTES)
    fail(413, '生成的 PDF 超过 10 MiB，请减少内容或配图后重试');
  const files = [
    {
      name: `${stem}.docx`,
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: word.toString('base64'),
    },
    { name: `${stem}.pdf`, type: 'application/pdf', data: printable.toString('base64') },
  ];
  files.warnings = warnings;
  return files;
}

export async function exportWorkDocumentInWorker(document, images = [], options = {}) {
  const result = await runDocumentWorker(
    new URL('./assistant-export-worker.mjs', import.meta.url),
    { document, images },
    options,
  );
  const files = result.files.map((file) => ({ ...file, bytes: Buffer.from(file.bytes) }));
  files.warnings = result.warnings;
  return files;
}
