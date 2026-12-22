import { PDFDocument as PdfDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { nativeAsset } from './assets.mjs';
import { nativeContext } from './context.mjs';

export const chineseFont = () => 'WenQuanYi Zen Hei';
export function planPdfFonts(document, _images, _compact, warnings) {
  const roles = Object.keys(document.layout.styles);
  for (const role of roles) {
    const requested = document.layout.styles[role].font;
    if (requested && requested !== chineseFont()) {
      const message = `PDF 未提供「${requested}」，使用「${chineseFont()}」替代；Word 保留指定字体，PDF 字体尚不符合原要求。`;
      if (!warnings.includes(message)) warnings.push(message);
    }
  }
  return Object.fromEntries(roles.map((role) => [role, chineseFont()]));
}
export async function preparePdf(images) {
  const document = await PdfDocument.create();
  document.registerFontkit({
    ...fontkit,
    create(bytes) {
      const font = fontkit.create(bytes);
      return font.fonts ? font.fonts[0] : font;
    },
  });
  const font = await document.embedFont(await nativeAsset('font'), { subset: true });
  // pdf-lib creates its JPEG DataView from the backing ArrayBuffer. A small
  // pooled Node/Deno Buffer may start at a nonzero offset in that buffer.
  for (const image of images) image.bitmap = await document.embedJpg(new Uint8Array(image.bytes));
  nativeContext().pdf = { document, font };
}
export class PDFDocument {
  constructor({ title, creator }) {
    const prepared = nativeContext().pdf;
    this.document = prepared.document;
    this.font = prepared.font;
    this.document.setTitle(title);
    this.document.setCreator(creator);
  }
  beginPage(width, height) {
    const page = this.document.addPage([width, height]);
    const font = this.font;
    const widths = new Map();
    const sizeOf = (context) => Number(context.font.match(/([\d.]+)px/)?.[1] || 12);
    return {
      font: '12px sans-serif',
      fillStyle: '#000000',
      measureText(text) {
        const key = `${sizeOf(this)}:${text}`;
        let width = widths.get(key);
        if (width === undefined) {
          width = font.widthOfTextAtSize(text, sizeOf(this));
          if (widths.size < 12000) widths.set(key, width);
        }
        return { width };
      },
      fillText(text, x, y) {
        const color = this.fillStyle.replace('#', '').padEnd(6, '0');
        const options = {
          x,
          y: height - y,
          font,
          size: sizeOf(this),
          color: rgb(
            ...[0, 2, 4].map((start) => parseInt(color.slice(start, start + 2), 16) / 255),
          ),
        };
        page.drawText(text, options);
        if (this.font.startsWith('bold ')) page.drawText(text, { ...options, x: x + 0.15 });
      },
      drawImage(image, x, y, targetWidth, targetHeight) {
        page.drawImage(image, {
          x,
          y: height - y - targetHeight,
          width: targetWidth,
          height: targetHeight,
        });
      },
    };
  }
  endPage() {}
  close() {
    return this.document.save({ useObjectStreams: true });
  }
}
