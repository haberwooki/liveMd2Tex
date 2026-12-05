// A PNG decoder (PNG specification, ISO/IEC 15948): all colour types and bit depths, palettes, tRNS
// transparency, Adam7 interlacing and the five row filters. Inflate is our own (inflate.ts), with its output capped
// at the size the header promises, so a small file cannot inflate into a large one. The result is 8-bit gray or RGB samples
// with an optional 8-bit alpha, the form the display list's Image takes. Ancillary chunks (gamma, colour profiles,
// text) are ignored.

import type { Image } from '../displayList';
import { MAX_PIXELS } from '../codecs/errors';
import { inflate } from '../codecs/inflate';
import { Budget, InputError } from './budget';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function isPng(b: Uint8Array): boolean {
  return b.length >= 8 && SIGNATURE.every((v, i) => b[i] === v);
}

function u32(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

export function decodePng(bytes: Uint8Array, budget: Budget): Image {
  if (!isPng(bytes)) throw new InputError('the image is not a PNG file');
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let idatLength = 0;
  let seenHeader = false;
  while (pos + 8 <= bytes.length) {
    const len = u32(bytes, pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const start = pos + 8;
    if (start + len > bytes.length) throw new InputError(`the PNG image is cut short (in its ${type} chunk)`);
    const data = bytes.subarray(start, start + len);
    pos = start + len + 4; // skip the CRC
    if (type === 'IHDR') {
      if (len < 13) throw new InputError('the PNG image has a bad header');
      width = u32(data, 0);
      height = u32(data, 4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
      seenHeader = true;
      if (data[10] !== 0 || data[11] !== 0 || interlace > 1) throw new InputError('the PNG image uses an unknown compression, filter or interlace method');
      const okDepth: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!okDepth[colorType]?.includes(depth)) throw new InputError(`the PNG image has colour type ${colorType} with bit depth ${depth}, which PNG does not allow`);
      if (!width || !height) throw new InputError('the PNG image has no pixels');
      if (width * height > MAX_PIXELS) throw new InputError(`the PNG image has ${width} x ${height} pixels, more than the limit of 100 megapixels`);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLength += len;
    } else if (type === 'IEND') {
      break;
    }
    budget.tick();
  }
  if (!seenHeader) throw new InputError('the PNG image has no header');
  if (!idat.length) throw new InputError('the PNG image has no image data');
  if (colorType === 3 && !palette) throw new InputError('the PNG image has no palette');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] as number;
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  // The size of the filtered data, pass by pass.
  const passes: { x0: number; y0: number; dx: number; dy: number; w: number; h: number }[] = [];
  if (interlace) {
    for (const [x0, y0, dx, dy] of ADAM7) {
      const w = Math.ceil((width - x0) / dx);
      const h = Math.ceil((height - y0) / dy);
      if (w > 0 && h > 0) passes.push({ x0, y0, dx, dy, w, h });
    }
  } else passes.push({ x0: 0, y0: 0, dx: 1, dy: 1, w: width, h: height });
  let expected = 0;
  for (const p of passes) expected += p.h * (1 + Math.ceil((p.w * bitsPerPixel) / 8));
  const outChannels = colorType === 3 ? 3 : colorType === 4 || colorType === 0 ? 1 : 3;
  budget.charge(expected + idatLength + width * height * (outChannels + 1));
  const compressed = idat.length === 1 ? idat[0] : concat(idat, idatLength);
  let raw: Uint8Array;
  try {
    raw = inflate(compressed, Math.max(expected, 1), false, () => budget.tick(64));
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    if (/more than its expected size/.test(e.message)) throw new InputError('the PNG image data is larger than its header says');
    throw new InputError(`the PNG image data cannot be decompressed (${e.message.replace(/^the compressed data /, '')})`);
  }
  if (raw.length < expected) throw new InputError('the PNG image data is cut short');

  const data = new Uint8Array(width * height * outChannels);
  let alpha: Uint8Array | undefined = colorType === 4 || colorType === 6 || trns ? new Uint8Array(width * height).fill(255) : undefined;
  let rp = 0;
  for (const p of passes) {
    const rowBytes = Math.ceil((p.w * bitsPerPixel) / 8);
    let prev = new Uint8Array(rowBytes);
    for (let y = 0; y < p.h; y++) {
      budget.tick(1 + (rowBytes >> 10));
      const filter = raw[rp++];
      const row = raw.slice(rp, rp + rowBytes);
      rp += rowBytes;
      unfilter(filter, row, prev, bpp);
      const yy = p.y0 + y * p.dy;
      if (depth === 8 && !interlace && !trns && colorType !== 3) {
        // The common case, without a call per pixel.
        const base = yy * width;
        if (colorType === 0) data.set(row, base);
        else if (colorType === 2) data.set(row, base * 3);
        else if (colorType === 4) {
          for (let x = 0, r = 0; x < width; x++, r += 2) {
            data[base + x] = row[r];
            (alpha as Uint8Array)[base + x] = row[r + 1];
          }
        } else {
          for (let x = 0, r = 0, d = base * 3; x < width; x++, r += 4, d += 3) {
            data[d] = row[r];
            data[d + 1] = row[r + 1];
            data[d + 2] = row[r + 2];
            (alpha as Uint8Array)[base + x] = row[r + 3];
          }
        }
      } else {
        for (let x = 0; x < p.w; x++) {
          const xx = p.x0 + x * p.dx;
          writePixel(row, x, yy * width + xx);
        }
      }
      prev = row;
    }
  }
  if (alpha && alpha.every((v) => v === 255)) alpha = undefined;
  const image: Image = { width, height, bitsPerComponent: 8, space: outChannels === 1 ? 'gray' : 'rgb', data };
  if (alpha) image.alpha = alpha;
  return image;

  function sample(row: Uint8Array, index: number): number {
    // The index-th sample of the row at the image's bit depth, as read (not scaled).
    if (depth === 8) return row[index];
    if (depth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
    const perByte = 8 / depth;
    const byte = row[Math.floor(index / perByte)];
    const shift = 8 - depth * ((index % perByte) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  }

  function to8(v: number): number {
    if (depth === 8) return v;
    if (depth === 16) return v >> 8;
    return Math.round((v * 255) / ((1 << depth) - 1));
  }

  function writePixel(row: Uint8Array, x: number, at: number): void {
    switch (colorType) {
      case 0: {
        const v = sample(row, x);
        data[at] = to8(v);
        if (trns && trns.length >= 2 && v === ((trns[0] << 8) | trns[1]) && alpha) alpha[at] = 0;
        break;
      }
      case 2: {
        const r = sample(row, x * 3);
        const g = sample(row, x * 3 + 1);
        const b = sample(row, x * 3 + 2);
        data[at * 3] = to8(r);
        data[at * 3 + 1] = to8(g);
        data[at * 3 + 2] = to8(b);
        if (trns && trns.length >= 6 && alpha && r === ((trns[0] << 8) | trns[1]) && g === ((trns[2] << 8) | trns[3]) && b === ((trns[4] << 8) | trns[5])) {
          alpha[at] = 0;
        }
        break;
      }
      case 3: {
        const i = sample(row, x);
        const pal = palette as Uint8Array;
        if (i * 3 + 2 < pal.length) {
          data[at * 3] = pal[i * 3];
          data[at * 3 + 1] = pal[i * 3 + 1];
          data[at * 3 + 2] = pal[i * 3 + 2];
        }
        if (trns && alpha) alpha[at] = i < trns.length ? trns[i] : 255;
        break;
      }
      case 4:
        data[at] = to8(sample(row, x * 2));
        if (alpha) alpha[at] = to8(sample(row, x * 2 + 1));
        break;
      default:
        data[at * 3] = to8(sample(row, x * 4));
        data[at * 3 + 1] = to8(sample(row, x * 4 + 1));
        data[at * 3 + 2] = to8(sample(row, x * 4 + 2));
        if (alpha) alpha[at] = to8(sample(row, x * 4 + 3));
    }
  }
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function unfilter(filter: number, row: Uint8Array, prev: Uint8Array, bpp: number): void {
  const n = row.length;
  switch (filter) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 255;
      return;
    case 2:
      for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 255;
      return;
    case 3:
      for (let i = 0; i < n; i++) row[i] = (row[i] + (((i >= bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 255;
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      return;
    default:
      throw new InputError(`the PNG image uses an unknown row filter (${filter})`);
  }
}
