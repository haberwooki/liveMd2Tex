// A JPEG decoder (ITU-T T.81): baseline and extended sequential and progressive Huffman-coded frames with 8-bit
// samples, any sampling factors, restart intervals, 1, 3 or 4 components (gray, YCbCr or RGB, CMYK or YCCK as the
// Adobe APP14 marker says). Lossless, hierarchical, arithmetic-coded and 12-bit files are refused with a message.
// The display list's Image holds raw samples, so the file is decoded here rather than passed through as DCT data.
// EXIF orientation is not applied. Shared by the figure converters (JPEG images in SVG files; DCT images in EPS files).

import type { Image } from '../displayList';
import { InputError, MAX_PIXELS, type CodecBudget } from './errors';

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50,
  43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

/** IDCT basis: COS[u * 8 + x] = C(u) cos((2x + 1) u pi / 16) / 2. */
const COS = new Float64Array(64);
for (let u = 0; u < 8; u++) {
  for (let x = 0; x < 8; x++) COS[u * 8 + x] = ((u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
}

export function isJpeg(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

interface Huffman {
  maxcode: Int32Array; // by length 1..16; -1 when no code of that length
  valptr: Int32Array;
  mincode: Int32Array;
  values: Uint8Array;
}

interface Component {
  id: number;
  h: number;
  v: number;
  tq: number;
  /** Blocks per line and column that hold image data. */
  bw: number;
  bh: number;
  /** Blocks per line and column allocated (whole MCUs). */
  aw: number;
  ah: number;
  coeffs: Int16Array;
  pred: number;
  dc?: Huffman;
  ac?: Huffman;
}

function buildHuffman(counts: Uint8Array, values: Uint8Array): Huffman {
  const maxcode = new Int32Array(18).fill(-1);
  const mincode = new Int32Array(17);
  const valptr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    const n = counts[len - 1];
    if (n) {
      valptr[len] = k;
      mincode[len] = code;
      code += n;
      k += n;
      maxcode[len] = code - 1;
    }
    code <<= 1;
  }
  return { maxcode, mincode, valptr, values };
}

class BitReader {
  private buf = 0;
  private cnt = 0;
  constructor(
    private readonly d: Uint8Array,
    public pos: number,
  ) {}

  bit(): number {
    if (this.cnt === 0) {
      let b = 0;
      if (this.pos < this.d.length) {
        b = this.d[this.pos];
        if (b === 0xff) {
          const n = this.d[this.pos + 1];
          if (n === 0) this.pos += 2;
          else b = 0; // a marker: feed zero bits and stay before it
        } else this.pos++;
      }
      this.buf = b;
      this.cnt = 8;
    }
    this.cnt--;
    return (this.buf >> this.cnt) & 1;
  }

  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.bit();
    return v;
  }

  /** Decodes one Huffman symbol. */
  decode(h: Huffman): number {
    let code = this.bit();
    let len = 1;
    while (len <= 16 && code > h.maxcode[len]) {
      code = (code << 1) | this.bit();
      len++;
    }
    if (len > 16) throw new InputError('the JPEG image has a bad Huffman code');
    const i = h.valptr[len] + code - h.mincode[len];
    return h.values[i] ?? 0;
  }

  /** A received value of s bits, sign-extended (T.81 F.2.2.1). */
  receiveExtend(s: number): number {
    if (s === 0) return 0;
    if (s > 16) throw new InputError('the JPEG image has a bad coefficient size');
    const v = this.bits(s);
    return v < 1 << (s - 1) ? v - (1 << s) + 1 : v;
  }

  /** Drops the buffered bits and steps over a restart marker if one is next. */
  restart(): void {
    this.cnt = 0;
    while (this.pos + 1 < this.d.length && !(this.d[this.pos] === 0xff && this.d[this.pos + 1] >= 0xd0 && this.d[this.pos + 1] <= 0xd7)) {
      if (this.d[this.pos] === 0xff && this.d[this.pos + 1] !== 0 && this.d[this.pos + 1] !== 0xff) return; // another marker
      this.pos++;
    }
    if (this.pos + 1 < this.d.length) this.pos += 2;
  }
}

/**
 * Where a JPEG stream ends: the byte after its EOI marker, found by walking its marker segments and skipping entropy-
 * coded data (a 0xFF there is followed by 0x00 or a restart marker). Null when there is no EOI (cut short). A
 * PostScript DCTDecode filter on the program file uses it to leave the program right after the image's data.
 */
export function jpegEnd(bytes: Uint8Array): number | null {
  if (!isJpeg(bytes)) return null;
  let p = 2;
  while (p + 1 < bytes.length) {
    if (bytes[p] !== 0xff) {
      p++;
      continue;
    }
    const m = bytes[p + 1];
    if (m === 0xff) {
      p++; // fill byte
      continue;
    }
    if (m === 0xd9) return p + 2;
    if (m === 0x00 || (m >= 0xd0 && m <= 0xd8) || m === 0x01) {
      p += 2; // stuffed byte, restart marker, a stray SOI or TEM: no length
      continue;
    }
    if (p + 3 >= bytes.length) return null;
    const len = (bytes[p + 2] << 8) | bytes[p + 3];
    if (len < 2) return null;
    p += 2 + len;
    if (m === 0xda) {
      // Entropy-coded data: up to the next marker that is not a stuffed byte or a restart.
      while (p + 1 < bytes.length && !(bytes[p] === 0xff && bytes[p + 1] !== 0x00 && !(bytes[p + 1] >= 0xd0 && bytes[p + 1] <= 0xd7))) p++;
    }
  }
  return null;
}

/** How the samples come out. */
export interface JpegOptions {
  /**
   * Leave Adobe's inverted CMYK (and YCCK's K) as stored, as PostScript's DCTDecode filter delivers them (the
   * program's Decode array undoes it). Without it the samples are un-inverted, for an image that is shown as it is.
   */
  adobeAsStored?: boolean;
}

export function decodeJpeg(bytes: Uint8Array, budget: CodecBudget, options: JpegOptions = {}): Image {
  if (!isJpeg(bytes)) throw new InputError('the image is not a JPEG file');
  const qt: Uint16Array[] = [];
  const dcTables: Huffman[] = [];
  const acTables: Huffman[] = [];
  let comps: Component[] = [];
  let width = 0;
  let height = 0;
  let progressive = false;
  let hmax = 1;
  let vmax = 1;
  let mcusX = 0;
  let mcusY = 0;
  let restartInterval = 0;
  let adobe: number | undefined;
  let jfif = false;
  let frameSeen = false;
  let pos = 2;
  const u16 = (i: number): number => (bytes[i] << 8) | bytes[i + 1];
  for (;;) {
    budget.tick();
    // Find the next marker.
    while (pos < bytes.length && bytes[pos] !== 0xff) pos++;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xd9) break; // EOI
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (pos + 2 > bytes.length) throw new InputError('the JPEG image is cut short');
    const len = u16(pos);
    const seg = bytes.subarray(pos + 2, pos + len);
    if (len < 2 || pos + len > bytes.length) throw new InputError('the JPEG image is cut short');
    const next = pos + len;
    switch (marker) {
      case 0xdb: {
        // DQT
        let i = 0;
        while (i < seg.length) {
          const pq = seg[i] >> 4;
          const tq = seg[i] & 15;
          i++;
          const t = new Uint16Array(64);
          for (let k = 0; k < 64; k++) {
            t[k] = pq ? (seg[i] << 8) | seg[i + 1] : seg[i];
            i += pq ? 2 : 1;
          }
          if (tq > 3) throw new InputError('the JPEG image has a bad quantization table');
          qt[tq] = t;
        }
        break;
      }
      case 0xc4: {
        // DHT
        let i = 0;
        while (i + 17 <= seg.length) {
          const tc = seg[i] >> 4;
          const th = seg[i] & 15;
          const counts = seg.subarray(i + 1, i + 17);
          let total = 0;
          for (const c of counts) total += c;
          const values = seg.slice(i + 17, i + 17 + total);
          if (th > 3 || values.length < total) throw new InputError('the JPEG image has a bad Huffman table');
          (tc === 0 ? dcTables : acTables)[th] = buildHuffman(counts, values);
          i += 17 + total;
        }
        break;
      }
      case 0xdd:
        restartInterval = u16(pos + 2);
        break;
      case 0xe0:
        if (seg.length >= 5 && String.fromCharCode(...seg.subarray(0, 4)) === 'JFIF') jfif = true;
        break;
      case 0xee:
        if (seg.length >= 12 && String.fromCharCode(...seg.subarray(0, 5)) === 'Adobe') adobe = seg[11];
        break;
      case 0xc0:
      case 0xc1:
      case 0xc2: {
        if (frameSeen) throw new InputError('the JPEG image has more than one frame');
        frameSeen = true;
        progressive = marker === 0xc2;
        if (seg[0] !== 8) throw new InputError(`the JPEG image has ${seg[0]}-bit samples; only 8-bit JPEG images are supported`);
        height = u16(pos + 3);
        width = u16(pos + 5);
        const n = seg[5];
        if (!width || !height) throw new InputError('the JPEG image has no size (a DNL marker is not supported)');
        if (width * height > MAX_PIXELS) throw new InputError(`the JPEG image has ${width} x ${height} pixels, more than the limit of 100 megapixels`);
        if (n !== 1 && n !== 3 && n !== 4) throw new InputError(`the JPEG image has ${n} components; 1, 3 or 4 are supported`);
        comps = [];
        for (let c = 0; c < n; c++) {
          const h = seg[6 + c * 3 + 1] >> 4;
          const v = seg[6 + c * 3 + 1] & 15;
          if (h < 1 || h > 4 || v < 1 || v > 4) throw new InputError('the JPEG image has bad sampling factors');
          comps.push({ id: seg[6 + c * 3], h, v, tq: seg[6 + c * 3 + 2], bw: 0, bh: 0, aw: 0, ah: 0, coeffs: new Int16Array(0), pred: 0 });
        }
        hmax = Math.max(...comps.map((c) => c.h));
        vmax = Math.max(...comps.map((c) => c.v));
        mcusX = Math.ceil(width / (8 * hmax));
        mcusY = Math.ceil(height / (8 * vmax));
        let total = 0;
        for (const c of comps) {
          c.bw = Math.ceil(Math.ceil((width * c.h) / hmax) / 8);
          c.bh = Math.ceil(Math.ceil((height * c.v) / vmax) / 8);
          c.aw = mcusX * c.h;
          c.ah = mcusY * c.v;
          total += c.aw * c.ah * 64;
        }
        // Coefficients, sample planes and the output.
        budget.charge(total * 3 + width * height * n);
        for (const c of comps) c.coeffs = new Int16Array(c.aw * c.ah * 64);
        break;
      }
      case 0xda: {
        if (!frameSeen) throw new InputError('the JPEG image has a scan before its frame header');
        const ns = seg[0];
        const scomps: Component[] = [];
        for (let i = 0; i < ns; i++) {
          const c = comps.find((x) => x.id === seg[1 + i * 2]);
          if (!c) throw new InputError('the JPEG image has a scan of an unknown component');
          c.dc = dcTables[seg[2 + i * 2] >> 4];
          c.ac = acTables[seg[2 + i * 2] & 15];
          scomps.push(c);
        }
        const p = 1 + ns * 2;
        const ss = seg[p];
        const se = seg[p + 1];
        const ah = seg[p + 2] >> 4;
        const al = seg[p + 2] & 15;
        if (progressive && (ss > se || se > 63 || al > 13 || ah > 13 || (ss === 0 && se !== 0))) {
          throw new InputError('the JPEG image has a scan with a bad spectral band or bit position');
        }
        pos = decodeScan(bytes, next, scomps, progressive, ss, se, ah, al, restartInterval, mcusX, mcusY, budget);
        continue;
      }
      default:
        if (marker === 0xc3 || (marker >= 0xc5 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc)) {
          throw new InputError('the JPEG image is lossless, hierarchical or arithmetic-coded, which is not supported');
        }
    }
    pos = next;
  }
  if (!frameSeen) throw new InputError('the JPEG image has no frame header');

  // Dequantize and inverse-transform each block into a sample plane per component.
  const planes = comps.map((c) => {
    const q = qt[c.tq];
    if (!q) throw new InputError('the JPEG image lacks a quantization table');
    const pw = c.aw * 8;
    const plane = new Uint8Array(pw * c.ah * 8);
    const f = new Float64Array(64);
    const tmp = new Float64Array(64);
    for (let by = 0; by < c.ah; by++) {
      budget.tick(c.aw);
      for (let bx = 0; bx < c.aw; bx++) {
        const base = (by * c.aw + bx) * 64;
        for (let k = 0; k < 64; k++) f[ZIGZAG[k]] = c.coeffs[base + k] * q[k];
        idct(f, tmp);
        for (let y = 0; y < 8; y++) {
          const row = (by * 8 + y) * pw + bx * 8;
          for (let x = 0; x < 8; x++) {
            const v = Math.round(f[y * 8 + x] + 128);
            plane[row + x] = v < 0 ? 0 : v > 255 ? 255 : v;
          }
        }
      }
    }
    return { plane, pw };
  });

  const n = comps.length;
  const out = new Uint8Array(width * height * n);
  for (let i = 0; i < n; i++) {
    // Each component is sampled at its own resolution: the nearest sample, by a column table.
    const c = comps[i];
    const { plane, pw } = planes[i];
    const cols = new Int32Array(width);
    for (let x = 0; x < width; x++) cols[x] = Math.floor((x * c.h) / hmax);
    for (let y = 0; y < height; y++) {
      budget.tick(1 + (width >> 9));
      const row = Math.floor((y * c.v) / vmax) * pw;
      let at = y * width * n + i;
      for (let x = 0; x < width; x++, at += n) out[at] = plane[row + cols[x]];
    }
  }
  // Colour transform.
  // Three components are YCbCr unless the Adobe marker says otherwise or they are named R, G, B (and no JFIF
  // marker says YCbCr).
  const named = n === 3 && comps[0].id === 82 && comps[1].id === 71 && comps[2].id === 66;
  const transform = adobe !== undefined ? adobe !== 0 : jfif || !named;
  if (n === 3 && transform) {
    for (let i = 0; i < out.length; i += 3) ycc(out, i);
  } else if (n === 4) {
    if (adobe === 2) for (let i = 0; i < out.length; i += 4) ycc(out, i, true);
    // Adobe writes CMYK (and YCCK's K) inverted.
    if (adobe !== undefined && !options.adobeAsStored) for (let i = 0; i < out.length; i++) out[i] = 255 - out[i];
  }
  return { width, height, bitsPerComponent: 8, space: n === 1 ? 'gray' : n === 3 ? 'rgb' : 'cmyk', data: out };
}

function clamp(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** YCbCr to RGB in place; for YCCK the result is CMY (the inverse of RGB) before Adobe's inversion. */
function ycc(d: Uint8Array, i: number, ycck = false): void {
  const y = d[i];
  const cb = d[i + 1] - 128;
  const cr = d[i + 2] - 128;
  const r = clamp(y + 1.402 * cr);
  const g = clamp(y - 0.344136 * cb - 0.714136 * cr);
  const b = clamp(y + 1.772 * cb);
  if (ycck) {
    d[i] = 255 - r;
    d[i + 1] = 255 - g;
    d[i + 2] = 255 - b;
  } else {
    d[i] = r;
    d[i + 1] = g;
    d[i + 2] = b;
  }
}

/** The separable 8x8 inverse DCT, in place on f. Rows of zero coefficients (most of them) are skipped. */
function idct(f: Float64Array, tmp: Float64Array): void {
  let nonzeroRows = 0;
  for (let v = 0; v < 8; v++) {
    const r = v * 8;
    let any = false;
    for (let u = 1; u < 8; u++) {
      if (f[r + u] !== 0) {
        any = true;
        break;
      }
    }
    if (!any) {
      // Only the row's first coefficient: a constant row.
      const c = f[r] * COS[0];
      for (let x = 0; x < 8; x++) tmp[r + x] = c;
      if (f[r] !== 0) nonzeroRows |= 1 << v;
      continue;
    }
    nonzeroRows |= 1 << v;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += COS[u * 8 + x] * f[r + u];
      tmp[r + x] = s;
    }
  }
  if (nonzeroRows === 0) {
    f.fill(0);
    return;
  }
  if (nonzeroRows === 1) {
    // Only the first row: every output row is the same times C(0)/2.
    for (let x = 0; x < 8; x++) {
      const c = tmp[x] * COS[0];
      for (let y = 0; y < 8; y++) f[y * 8 + x] = c;
    }
    return;
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) if (nonzeroRows & (1 << v)) s += COS[v * 8 + y] * tmp[v * 8 + x];
      f[y * 8 + x] = s;
    }
  }
}

/**
 * One block of a progressive AC refinement scan (T.81 G.1.2.3), for the band first..last at bit position `shift`.
 * In such a scan every coefficient of the band that is already non-zero receives one correction bit, read in band
 * order as the walk passes it; a 1 adds 2^shift to its magnitude. The scan's symbols say where new coefficients go:
 *   - R/S with S = 1: pass R coefficients that are still zero, then the next still-zero one becomes +-2^shift
 *     (the sign is the bit that follows the symbol, 1 for positive);
 *   - R = 15, S = 0: pass sixteen still-zero coefficients;
 *   - R < 15, S = 0: an end-of-band run of 2^R blocks plus R more bits, this one included, in which no new
 *     coefficient appears and only correction bits are read.
 * Returns the blocks still left in the end-of-band run.
 */
function refineBlock(src: BitReader, table: Huffman, coef: Int16Array, at: number, first: number, last: number, shift: number, runLeft: number): number {
  const step = 1 << shift;
  const sharpen = (i: number): void => {
    if (src.bit()) coef[at + i] += coef[at + i] > 0 ? step : -step;
  };
  let pos = first;
  if (runLeft === 0) {
    while (pos <= last) {
      const symbol = src.decode(table);
      const zeros = symbol >> 4;
      const size = symbol & 15;
      if (size === 0 && zeros < 15) {
        runLeft = (1 << zeros) + src.bits(zeros);
        break;
      }
      const value = size === 0 ? 0 : src.bit() ? step : -step;
      let toPass = zeros;
      // Walk to the still-zero coefficient after `zeros` others, sharpening the non-zero ones on the way.
      for (; pos <= last; pos++) {
        if (coef[at + pos] !== 0) {
          sharpen(pos);
          continue;
        }
        if (toPass > 0) {
          toPass--;
          continue;
        }
        if (value) coef[at + pos] = value;
        pos++;
        break;
      }
    }
  }
  if (runLeft > 0) {
    for (; pos <= last; pos++) if (coef[at + pos] !== 0) sharpen(pos);
    runLeft--;
  }
  return runLeft;
}

function decodeScan(
  data: Uint8Array,
  start: number,
  comps: Component[],
  progressive: boolean,
  ss: number,
  se: number,
  ah: number,
  al: number,
  restartInterval: number,
  mcusX: number,
  mcusY: number,
  budget: CodecBudget,
): number {
  const r = new BitReader(data, start);
  let eobrun = 0;
  for (const c of comps) c.pred = 0;
  const need = (h: Huffman | undefined, what: string): Huffman => {
    if (!h) throw new InputError(`the JPEG image lacks a ${what} Huffman table`);
    return h;
  };

  const decodeBlock = (c: Component, off: number): void => {
    const blk = c.coeffs;
    if (!progressive) {
      const t = r.decode(need(c.dc, 'DC'));
      c.pred += r.receiveExtend(t);
      blk[off] = c.pred;
      const ac = need(c.ac, 'AC');
      for (let k = 1; k < 64; ) {
        const rs = r.decode(ac);
        const s = rs & 15;
        const run = rs >> 4;
        if (!s) {
          if (run < 15) break;
          k += 16;
          continue;
        }
        k += run;
        if (k > 63) break;
        blk[off + k] = r.receiveExtend(s);
        k++;
      }
      return;
    }
    if (ss === 0) {
      // DC scans.
      if (ah === 0) {
        const t = r.decode(need(c.dc, 'DC'));
        c.pred += r.receiveExtend(t);
        blk[off] = c.pred * (1 << al);
      } else if (r.bit()) blk[off] |= 1 << al;
      return;
    }
    const ac = need(c.ac, 'AC');
    if (ah === 0) {
      if (eobrun > 0) {
        eobrun--;
        return;
      }
      for (let k = ss; k <= se; ) {
        const rs = r.decode(ac);
        const s = rs & 15;
        const run = rs >> 4;
        if (!s) {
          if (run < 15) {
            eobrun = (1 << run) - 1;
            if (run) eobrun += r.bits(run);
            break;
          }
          k += 16;
          continue;
        }
        k += run;
        if (k > 63) break;
        blk[off + k] = r.receiveExtend(s) * (1 << al);
        k++;
      }
      return;
    }
    eobrun = refineBlock(r, ac, blk, off, ss, se, al, eobrun);
  };

  let mcu = 0;
  const single = comps.length === 1;
  const total = single ? comps[0].bw * comps[0].bh : mcusX * mcusY;
  for (let m = 0; m < total; m++) {
    if (restartInterval && mcu === restartInterval) {
      r.restart();
      mcu = 0;
      eobrun = 0;
      for (const c of comps) c.pred = 0;
    }
    budget.tick();
    if (single) {
      const c = comps[0];
      const bx = m % c.bw;
      const by = Math.floor(m / c.bw);
      decodeBlock(c, (by * c.aw + bx) * 64);
    } else {
      const mx = m % mcusX;
      const my = Math.floor(m / mcusX);
      for (const c of comps) {
        for (let v = 0; v < c.v; v++) {
          for (let h = 0; h < c.h; h++) decodeBlock(c, ((my * c.v + v) * c.aw + mx * c.h + h) * 64);
        }
      }
    }
    mcu++;
  }
  // Continue after the scan's data: at the next marker that is not a restart marker.
  let p = r.pos;
  while (p + 1 < data.length) {
    if (data[p] === 0xff && data[p + 1] !== 0 && !(data[p + 1] >= 0xd0 && data[p + 1] <= 0xd7) && data[p + 1] !== 0xff) break;
    p++;
  }
  return p;
}
