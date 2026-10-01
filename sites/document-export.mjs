import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { createHash } from 'node:crypto';
import { docx, fileName, documentText } from '../.sites-runtime/source/docx-template.mjs';
import { context } from './context.mjs';
import { imageDimensions } from '../server/image-dimensions.mjs';
import { fail } from '../server/validation.mjs';

async function imagesFor(sourceImages, sections) {
  const images = [];
  for (const [index, image] of sourceImages.entries()) {
    let bytes = image.bytes;
    const digest = createHash('sha256').update(bytes).digest('hex');
    let rendition = await context().env.BUCKET.get(`previews/${context().user.id}/${digest}/0`);
    if (!rendition) {
      // bytes come from permission-checked attachment inputs. Reuse the original
      // uploader's private rendition when a colleague reuses that attachment.
      const owners = (
        await context()
          .env.DB.prepare('SELECT DISTINCT created_by FROM attachments WHERE sha256=?')
          .bind(digest)
          .all()
      ).results;
      for (const owner of owners) {
        rendition = await context().env.BUCKET.get(`previews/${owner.created_by}/${digest}/0`);
        if (rendition) break;
      }
    }
    if (rendition) bytes = Buffer.from(await rendition.arrayBuffer());
    const dimensions = imageDimensions(bytes);
    if (!dimensions || dimensions[0] * dimensions[1] > 40_000_000)
      fail(413, '文稿配图尺寸过大或无法解码');
    const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const jpeg = bytes[0] === 255 && bytes[1] === 216;
    if (!png && !jpeg) fail(400, '请重新上传这张配图，以生成可导出的图片副本');
    images.push({
      ...image,
      bytes,
      width: dimensions[0],
      height: dimensions[1],
      extension: png ? 'png' : 'jpeg',
      afterSection: image.afterSection ?? Math.min(index, sections - 1),
      caption: documentText(image.caption || ''),
    });
  }
  return images;
}
async function printable(document, images) {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const response = await context().env.ASSETS.fetch('https://assets.local/fonts/NotoSansSC.ttf');
  if (!response.ok) throw Error('Chinese PDF font missing');
  const font = await pdf.embedFont(await response.arrayBuffer(), { subset: true });
  let page, y;
  const newPage = () => {
    page = pdf.addPage([595.28, 841.89]);
    y = 775;
  };
  const ensure = (height) => {
    if (!page || y - height < 66) newPage();
  };
  function text(value, size = 12, centered = false) {
    for (const paragraph of String(value).split('\n')) {
      let line = '';
      const flush = () => {
        if (!line) return;
        ensure(size * 1.8);
        page.drawText(line, {
          x: centered ? (595.28 - font.widthOfTextAtSize(line, size)) / 2 : 66,
          y: y - size,
          size,
          font,
          color: rgb(0.08, 0.1, 0.14),
        });
        y -= size * 1.8;
        line = '';
      };
      for (const character of paragraph) {
        if (line && font.widthOfTextAtSize(line + character, size) > 463) flush();
        line += character;
      }
      flush();
      y -= 8;
    }
  }
  newPage();
  text(document.title, 20, true);
  if (document.subtitle) text(document.subtitle, 14, true);
  if (document.byline) text(document.byline, 10, true);
  if (document.lead) text(document.lead);
  for (const [index, section] of document.sections.entries()) {
    if (section.heading) text(section.heading, 15);
    section.paragraphs.forEach((paragraph) => text(paragraph));
    for (const image of images)
      if (image.afterSection === index) {
        const bitmap =
          image.extension === 'png'
            ? await pdf.embedPng(image.bytes)
            : await pdf.embedJpg(image.bytes);
        const scale = Math.min(463 / image.width, 500 / image.height, 1);
        const width = image.width * scale,
          height = image.height * scale;
        ensure(height + 40);
        page.drawImage(bitmap, { x: (595.28 - width) / 2, y: y - height, width, height });
        y -= height + 10;
        if (image.caption) text(image.caption, 10, true);
      }
  }
  pdf
    .getPages()
    .forEach((page, index) =>
      page.drawText(`第 ${index + 1} 页`, { x: 485, y: 35, size: 9, font }),
    );
  return Buffer.from(await pdf.save());
}
export async function exportWorkDocument(input, sourceImages = []) {
  const document = {
    ...input,
    ...Object.fromEntries(
      ['title', 'subtitle', 'byline', 'lead'].map((key) => [key, documentText(input[key] || '')]),
    ),
    sections: input.sections.map((section) => ({
      heading: documentText(section.heading || ''),
      paragraphs: section.paragraphs.map(documentText),
    })),
  };
  const images = await imagesFor(sourceImages, document.sections.length);
  const stem = fileName(document.title, document.kind);
  return [
    {
      name: stem + '.docx',
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: docx(document, images).toString('base64'),
    },
    {
      name: stem + '.pdf',
      type: 'application/pdf',
      data: (await printable(document, images)).toString('base64'),
    },
  ];
}
