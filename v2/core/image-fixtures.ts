import { deflateSync } from 'node:zlib';

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = ~0;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE(~crc >>> 0, body.length + 4);
  return out;
}

/** A generated PNG of one colour with a lighter diagonal. For tests only. */
export function png(width: number, height: number, [r, g, b] = [79, 70, 229]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const light = (x + y) % 40 < 6 ? 60 : 0;
    rows.set([r, g, b].map(c => Math.min(255, c + light)), y * (width * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const box = (type: string, ...parts: Buffer[]) => {
  const data = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length + 8);
  head.write(type, 4);
  return Buffer.concat([head, data]);
};
const u32 = (...values: number[]) => Buffer.concat(values.map(value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; }));

/** Enough of a HEIF file to identify it. No browser can decode it. */
export const heif = (brand: string, turned = false) => Buffer.concat([
  box('ftyp', Buffer.from(brand), u32(0), Buffer.from('mif1' + brand)),
  box('meta', u32(0), box('iprp', box('ipco', box('ispe', u32(0, 512, 512)), box('ispe', u32(0, 4032, 3024)), ...(turned ? [box('irot', Buffer.from([1]))] : [])))),
]);
