// Generated from the original OOXML and page-layout implementations.
import { strToU8, zipSync } from 'fflate';
import { PDFDocument, chineseFont, planPdfFonts } from './pdf-canvas.mjs';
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

export { documentText, fileName, docx, pdf };
