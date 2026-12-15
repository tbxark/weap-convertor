export interface ZipInputFile {
  path: string;
  content: string | Uint8Array;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, true);
}

/**
 * Deterministic, zero-dependency PKZIP (STORE) archive builder for browser downloads.
 */
export function createZipArchive(files: readonly ZipInputFile[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/, '');
    const nameBytes = encoder.encode(cleanPath);
    const dataBytes =
      typeof file.content === 'string' ? encoder.encode(file.content) : file.content;
    const sum = crc32(dataBytes);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lhView = new DataView(localHeader.buffer);
    writeU32(lhView, 0, 0x04034b50); // Local file header signature
    writeU16(lhView, 4, 20); // Version needed
    writeU16(lhView, 6, 0x0800); // UTF-8 filename flag
    writeU16(lhView, 8, 0); // STORE compression
    writeU16(lhView, 10, 0); // Mod time
    writeU16(lhView, 12, 0x5421); // Deterministic DOS date (2022-01-01)
    writeU32(lhView, 14, sum);
    writeU32(lhView, 18, dataBytes.length);
    writeU32(lhView, 22, dataBytes.length);
    writeU16(lhView, 26, nameBytes.length);
    writeU16(lhView, 28, 0);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const chView = new DataView(centralHeader.buffer);
    writeU32(chView, 0, 0x02014b50); // Central directory file header
    writeU16(chView, 4, 20);
    writeU16(chView, 6, 20);
    writeU16(chView, 8, 0x0800);
    writeU16(chView, 10, 0);
    writeU16(chView, 12, 0);
    writeU16(chView, 14, 0x5421);
    writeU32(chView, 16, sum);
    writeU32(chView, 20, dataBytes.length);
    writeU32(chView, 24, dataBytes.length);
    writeU16(chView, 28, nameBytes.length);
    writeU16(chView, 30, 0);
    writeU16(chView, 32, 0);
    writeU16(chView, 34, 0);
    writeU16(chView, 36, 0);
    writeU32(chView, 38, 0);
    writeU32(chView, 42, localOffset);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    localOffset += localHeader.length + dataBytes.length;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  writeU32(eocdView, 0, 0x06054b50);
  writeU16(eocdView, 4, 0);
  writeU16(eocdView, 6, 0);
  writeU16(eocdView, 8, files.length);
  writeU16(eocdView, 10, files.length);
  writeU32(eocdView, 12, centralSize);
  writeU32(eocdView, 16, localOffset);
  writeU16(eocdView, 20, 0);

  const totalSize = localOffset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}
