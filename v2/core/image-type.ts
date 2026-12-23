// The type and size of an uploaded image, decided from its bytes. A file name
// or a declared type is never trusted. See LLP 0022.
export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/avif' | 'image/heic' | 'image/svg+xml';
export type ImageInfo = { type: ImageType; width: number | null; height: number | null };
/** Up to `length` bytes at `offset`. Shorter at the end of the file. */
type Read = (offset: number, length: number) => Buffer;

export const unsupportedImage = 'Unsupported image. Use PNG, JPEG, WebP, GIF, AVIF, SVG or HEIC.';

export function inspectImage(read: Read): ImageInfo {
  const head = read(0, 64);
  const text = head.toString('latin1');
  if (text.startsWith('\x89PNG\r\n\x1a\n')) return sized('image/png', head.length < 24 ? [] : [head.readUInt32BE(16), head.readUInt32BE(20)]);
  if (/^GIF8[79]a/.test(text)) return sized('image/gif', head.length < 10 ? [] : [head.readUInt16LE(6), head.readUInt16LE(8)]);
  if (text.startsWith('\xff\xd8\xff')) return sized('image/jpeg', jpegSize(read));
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return sized('image/webp', webpSize(head, text.slice(12, 16)));
  if (text.slice(4, 8) === 'ftyp') {
    const brands = read(8, Math.min(Math.max(head.readUInt32BE(0) - 8, 4), 256)).toString('latin1');
    const type = /avi[fs]/.test(brands) ? 'image/avif' : /hei[cxms]|hev[cxms]|mif1|msf1/.test(brands) ? 'image/heic' : undefined;
    if (type) return sized(type, heifSize(read));
  }
  const root = svgRoot(read(0, 64 * 1024).toString('utf8'));
  if (root !== undefined) return sized('image/svg+xml', svgSize(root));
  throw Error(unsupportedImage);
}

function sized(type: ImageType, [width, height]: number[]): ImageInfo {
  const ok = (n: number | undefined) => Number.isSafeInteger(n) && n! > 0;
  return ok(width) && ok(height) ? { type, width, height } : { type, width: null, height: null };
}

function webpSize(head: Buffer, chunk: string): number[] {
  if (head.length < 30) return [];
  if (chunk === 'VP8X') return [1 + head.readUIntLE(24, 3), 1 + head.readUIntLE(27, 3)];
  if (chunk === 'VP8L') {
    const bits = head.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  return [head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff];
}

// Large colour profiles and previews can precede the frame header, so step
// over whole segments instead of searching a prefix.
function jpegSize(read: Read): number[] {
  let turned = false;
  for (let offset = 2, segments = 0; segments < 10_000; segments++) {
    const mark = read(offset, 9);
    if (mark.length < 9 || mark[0] !== 0xff) return [];
    if (mark[1] === 0xff) { offset++; continue; } // Fill byte.
    const length = mark.readUInt16BE(2);
    if (mark[1] >= 0xc0 && mark[1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark[1])) {
      const size = [mark.readUInt16BE(7), mark.readUInt16BE(5)];
      return turned ? size.reverse() : size;
    }
    if (length < 2 || mark[1] === 0xda || mark[1] === 0xd9) return [];
    if (mark[1] === 0xe1) turned ||= exifOrientation(read(offset + 4, length - 2)) >= 5;
    offset += 2 + length;
  }
  return [];
}

// Browsers apply this tag, so a portrait photo is reported as it is shown.
function exifOrientation(data: Buffer) {
  if (data.toString('latin1', 0, 6) !== 'Exif\0\0') return 1;
  const tiff = data.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number) => at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const start = tiff.length < 8 ? 0 : little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let i = 0, count = u16(start); i < count; i++) {
    const entry = start + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    if (u16(entry) === 0x112) return u16(entry + 8);
  }
  return 1;
}

// A tiled photo lists the size of each tile as well as the whole picture.
function heifSize(read: Read): number[] {
  for (let offset = 0, boxes = 0; boxes < 64; boxes++) {
    const box = read(offset, 8);
    if (box.length < 8) return [];
    const length = box.readUInt32BE(0);
    if (box.toString('latin1', 4, 8) === 'meta') {
      const meta = read(offset, Math.min(length, 1024 * 1024));
      let best: number[] = [];
      for (let at = meta.indexOf('ispe'); at >= 0 && at + 16 <= meta.length; at = meta.indexOf('ispe', at + 4)) {
        const size = [meta.readUInt32BE(at + 8), meta.readUInt32BE(at + 12)];
        if (!best.length || size[0] * size[1] > best[0] * best[1]) best = size;
      }
      const turn = meta.indexOf('irot');
      return turn >= 0 && turn + 4 < meta.length && meta[turn + 4] & 1 ? best.reverse() : best;
    }
    if (length < 8) return [];
    offset += length;
  }
  return [];
}

// The attributes of the root element when the document is SVG.
function svgRoot(text: string) {
  let rest = text.replace(/^\ufeff/, '').trimStart();
  for (let i = 0; i < 100 && /^<[?!]/.test(rest); i++) {
    const close = rest.startsWith('<?') ? '?>' : rest.startsWith('<!--') ? '-->' : '>';
    let end = rest.indexOf(close);
    const subset = close === '>' ? rest.indexOf('[') : -1;
    if (subset >= 0 && subset < end) end = rest.indexOf('>', rest.indexOf(']', subset));
    if (end < 0) return;
    rest = rest.slice(end + close.length).trimStart();
  }
  return /^<(?:[\w-]{1,64}:)?svg(?=[\s/>])([^>]*)/.exec(rest)?.[1];
}

function svgSize(attributes: string): number[] {
  const value = (name: string) => new RegExp('(?:^|\\s)' + name + '\\s*=\\s*["\']([^"\']{1,200})["\']').exec(attributes)?.[1].trim();
  const pixels = ['width', 'height'].map(name => /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value(name) ?? '')?.[1]);
  const box = value('viewBox')?.split(/[\s,]+/).slice(2) ?? [];
  return (pixels.every(Boolean) ? pixels : box).map(n => Math.round(Number(n)));
}
