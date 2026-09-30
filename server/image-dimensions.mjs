// Inspect bounded file headers before native decoders allocate image bitmaps.
export function imageDimensions(bytes, mime) {
  const header = bytes.subarray(0, 1024 * 1024);
  mime ||= header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : header[0] === 255 && header[1] === 216
      ? 'image/jpeg'
      : /^GIF8[79]a/.test(header.toString('ascii', 0, 6))
        ? 'image/gif'
        : header.toString('ascii', 0, 4) === 'RIFF'
          ? 'image/webp'
          : '';
  if (mime === 'image/png' && header.length >= 24 && header.toString('ascii', 12, 16) === 'IHDR')
    return [header.readUInt32BE(16), header.readUInt32BE(20)];
  if (mime === 'image/webp' && header.length >= 30 && header.toString('ascii', 8, 12) === 'WEBP') {
    const kind = header.toString('ascii', 12, 16);
    if (kind === 'VP8X') return [1 + header.readUIntLE(24, 3), 1 + header.readUIntLE(27, 3)];
    if (kind === 'VP8L' && header[20] === 0x2f)
      return [
        1 + (header[21] | ((header[22] & 0x3f) << 8)),
        1 + ((header[22] >> 6) | (header[23] << 2) | ((header[24] & 0x0f) << 10)),
      ];
    if (kind === 'VP8 ' && header[23] === 0x9d && header[24] === 0x01 && header[25] === 0x2a)
      return [header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff];
  }
  if (mime === 'image/gif' && header.length >= 10)
    return [header.readUInt16LE(6), header.readUInt16LE(8)];
  if (mime === 'image/jpeg' && header[0] === 0xff && header[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < header.length) {
      if (header[offset++] !== 0xff) continue;
      while (header[offset] === 0xff) offset++;
      const marker = header[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > header.length) break;
      const length = header.readUInt16BE(offset);
      if (length < 2 || offset + length > header.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        )
      ) {
        if (length < 8) return null;
        return [header.readUInt16BE(offset + 5), header.readUInt16BE(offset + 3)];
      }
      offset += length;
    }
  }
  return null;
}
