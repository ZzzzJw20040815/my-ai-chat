import { deflateRawSync, crc32 } from 'node:zlib';

const text = value => new TextEncoder().encode(value);
/** A JPEG header with a real size in it, padded to a chosen length. Enough for everything that reads bytes, not pixels. */
export function sampleJpeg(width, height, { size = 2000, exif = false } = {}) {
  const meta = exif ? [0xFF, 0xE1, 0, 12, ...text('Exif\0\0'), 0, 0, 0, 0] : [];
  const head = [0xFF, 0xD8, ...meta, 0xFF, 0xC0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0];
  const bytes = new Uint8Array(Math.max(size, head.length + 2)).fill(0x55);
  bytes.set(head); bytes.set([0xFF, 0xD9], bytes.length - 2);
  return bytes;
}
export const sampleHeic = (size = 400) => {
  const bytes = new Uint8Array(size).fill(1);
  bytes.set([0, 0, 0, 24, ...text('ftypheic'), 0, 0, 0, 0, ...text('mif1heic')]);
  return bytes;
};
export function samplePdf(size = 600) {
  const bytes = new Uint8Array(size).fill(0xE2);
  bytes.set(text('%PDF-1.7\n'));
  return bytes;
}
/** A ZIP archive, the container of .docx, .xlsx and .pptx files. */
export function sampleZip(files, { stored = false } = {}) {
  const parts = [], directory = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = text(content), packed = stored ? raw : deflateRawSync(raw), label = text(name);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0); shared.writeUInt16LE(stored ? 0 : 8, 4);
    shared.writeUInt32LE(crc32(raw), 10); shared.writeUInt32LE(packed.length, 14); shared.writeUInt32LE(raw.length, 18);
    shared.writeUInt16LE(label.length, 22);
    parts.push(Buffer.from('PK\x03\x04'), shared, label, packed);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), shared, tail, label);
    offset += 30 + label.length + packed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, central, end]));
}
