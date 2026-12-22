import * as photon from '@silvia-odwyer/photon/photon_rs.js';
import { nativeAsset } from './assets.mjs';
import { nativeContext } from './context.mjs';
import { readFile } from './fs.mjs';
import { imageDimensions } from '../../server/image-dimensions.mjs';

let initialized;
export async function loadImage(path) {
  initialized ??= nativeAsset('photon').then((module) => photon.initSync({ module }));
  await initialized;
  const bytes = typeof path === 'string' ? await readFile(path) : path;
  const dimensions = imageDimensions(bytes);
  if (!dimensions || dimensions[0] * dimensions[1] > 40000000)
    throw Error('Invalid image dimensions');
  const handle = photon.PhotonImage.new_from_byteslice(bytes);
  nativeContext().imageHandles ??= new Set();
  nativeContext().imageHandles.add(handle);
  return { width: handle.get_width(), height: handle.get_height(), handle };
}
export function createCanvas(width, height) {
  let image;
  return {
    width,
    height,
    getContext() {
      return {
        fillStyle: '#fff',
        fillRect() {},
        drawImage(source, x, y, targetWidth, targetHeight) {
          if (x !== 0 || y !== 0 || targetWidth !== width || targetHeight !== height)
            throw Error('Unsupported thumbnail drawing');
          image = source;
        },
      };
    },
    async encode(type, quality) {
      if (type !== 'jpeg' || !image) throw Error('Unsupported thumbnail output');
      let resized;
      try {
        resized = photon.resize(image.handle, width, height, photon.SamplingFilter.Lanczos3);
        const pixels = resized.get_raw_pixels();
        for (let index = 0; index < pixels.length; index += 4) {
          const alpha = pixels[index + 3] / 255;
          for (let channel = 0; channel < 3; channel++)
            pixels[index + channel] = Math.round(
              pixels[index + channel] * alpha + 255 * (1 - alpha),
            );
          pixels[index + 3] = 255;
        }
        resized.free();
        resized = new photon.PhotonImage(pixels, width, height);
        return Buffer.from(resized.get_bytes_jpeg(quality));
      } finally {
        resized?.free();
        image.handle.free();
        nativeContext().imageHandles.delete(image.handle);
      }
    },
  };
}
