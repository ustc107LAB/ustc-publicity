import * as photon from '@silvia-odwyer/photon/photon_rs.js';
import { nativeAsset } from './assets.mjs';
import { imageDimensions } from '../../server/image-dimensions.mjs';
import { fail } from '../../server/validation.mjs';

let ready;
export async function normalizeDocumentImages(images, sectionCount) {
  if (!images.length) return [];
  ready ??= nativeAsset('photon').then((module) => photon.initSync({ module }));
  await ready;
  const output = [];
  for (const [index, image] of images.entries()) {
    const dimensions = imageDimensions(image.bytes);
    if (!dimensions?.[0] || !dimensions[1]) fail(400, `图片「${image.name}」无法解码，请更换文件`);
    if (dimensions[0] * dimensions[1] > 40000000) fail(413, `图片「${image.name}」尺寸过大`);
    let source, resized;
    try {
      source = photon.PhotonImage.new_from_byteslice(image.bytes);
      const scale = Math.min(1, 1400 / Math.max(source.get_width(), source.get_height()));
      const width = Math.max(1, Math.round(source.get_width() * scale));
      const height = Math.max(1, Math.round(source.get_height() * scale));
      resized = photon.resize(source, width, height, photon.SamplingFilter.Lanczos3);
      source.free();
      source = null;
      const pixels = resized.get_raw_pixels();
      for (let offset = 0; offset < pixels.length; offset += 4) {
        const alpha = pixels[offset + 3] / 255;
        for (let channel = 0; channel < 3; channel++)
          pixels[offset + channel] = Math.round(
            pixels[offset + channel] * alpha + 255 * (1 - alpha),
          );
        pixels[offset + 3] = 255;
      }
      resized.free();
      resized = new photon.PhotonImage(pixels, width, height);
      output.push({
        bytes: Buffer.from(resized.get_bytes_jpeg(82)),
        width,
        height,
        caption: String(image.caption || '')
          .toWellFormed()
          .replace(/\r\n?/g, '\n')
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, ''),
        afterSection: image.afterSection ?? Math.min(index, sectionCount - 1),
      });
    } catch (error) {
      if (error?.status) throw error;
      fail(400, `图片「${image.name}」无法解码，请更换文件`);
    } finally {
      resized?.free();
      source?.free();
    }
  }
  return output;
}
