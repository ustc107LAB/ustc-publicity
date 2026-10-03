import { deflateRawSync, inflateRawSync, crc32 as nativeCrc32 } from 'node:zlib';

function crc32(buffer) {
  return nativeCrc32(buffer) >>> 0;
}

function safeEntryName(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 240 ||
    name.includes('\\') ||
    name.startsWith('/') ||
    name.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw Error('备份文件路径不合法');
  return name;
}

export function zip(entries) {
  const chunks = [],
    central = [];
  let offset = 0;
  for (const [rawName, content] of entries) {
    const name = safeEntryName(rawName),
      source = Buffer.from(content),
      packed = deflateRawSync(source, { level: 6 }),
      nameBuffer = Buffer.from(name),
      crc = crc32(source);
    const local = Buffer.alloc(30 + nameBuffer.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(source.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuffer.copy(local, 30);
    chunks.push(local, packed);
    const directory = Buffer.alloc(46 + nameBuffer.length);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt16LE(0, 12);
    directory.writeUInt16LE(0, 14);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(packed.length, 20);
    directory.writeUInt32LE(source.length, 24);
    directory.writeUInt16LE(nameBuffer.length, 28);
    directory.writeUInt16LE(0, 30);
    directory.writeUInt16LE(0, 32);
    directory.writeUInt16LE(0, 34);
    directory.writeUInt16LE(0, 36);
    directory.writeUInt32LE(0, 38);
    directory.writeUInt32LE(offset, 42);
    nameBuffer.copy(directory, 46);
    central.push(directory);
    offset += local.length + packed.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

export function unzip(raw) {
  const input = Buffer.from(raw),
    endOffset = input.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endOffset < 0 || endOffset + 22 > input.length) throw Error('不是受支持的备份文件');
  const entries = input.readUInt16LE(endOffset + 10),
    directorySize = input.readUInt32LE(endOffset + 12),
    directoryOffset = input.readUInt32LE(endOffset + 16);
  if (entries > 10000 || directoryOffset + directorySize > endOffset)
    throw Error('备份目录损坏或过大');
  const files = new Map();
  let totalSize = 0;
  let offset = directoryOffset;
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > directoryOffset + directorySize || input.readUInt32LE(offset) !== 0x02014b50)
      throw Error('备份目录损坏');
    const method = input.readUInt16LE(offset + 10),
      crc = input.readUInt32LE(offset + 16),
      packedSize = input.readUInt32LE(offset + 20),
      size = input.readUInt32LE(offset + 24),
      nameSize = input.readUInt16LE(offset + 28),
      extraSize = input.readUInt16LE(offset + 30),
      commentSize = input.readUInt16LE(offset + 32),
      localOffset = input.readUInt32LE(offset + 42),
      name = safeEntryName(input.subarray(offset + 46, offset + 46 + nameSize).toString('utf8'));
    if (
      files.has(name) ||
      localOffset + 30 > input.length ||
      input.readUInt32LE(localOffset) !== 0x04034b50
    )
      throw Error('备份条目损坏');
    const localNameSize = input.readUInt16LE(localOffset + 26),
      localExtraSize = input.readUInt16LE(localOffset + 28),
      contentOffset = localOffset + 30 + localNameSize + localExtraSize;
    if (contentOffset + packedSize > input.length || size > 512 * 1024 * 1024)
      throw Error('备份条目过大或不完整');
    totalSize += size;
    if (totalSize > 1024 * 1024 * 1024) throw Error('备份解压后过大');
    const packed = input.subarray(contentOffset, contentOffset + packedSize);
    let content;
    try {
      content =
        method === 8
          ? inflateRawSync(packed, { maxOutputLength: Math.max(1, size) })
          : method === 0
            ? packed
            : null;
    } catch {
      throw Error('备份条目过大或不完整');
    }
    if (!content || content.length !== size || crc32(content) !== crc)
      throw Error('备份条目校验失败');
    files.set(name, content);
    offset += 46 + nameSize + extraSize + commentSize;
  }
  if (offset !== directoryOffset + directorySize) throw Error('备份目录长度不正确');
  return files;
}
