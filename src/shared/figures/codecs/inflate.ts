// Our own inflate (DEFLATE, RFC 1951, inside the zlib wrapper of RFC 1950) and base64 decoder, so the converters
// run wherever JavaScript does (Node, a web worker) with no Node module. Shared by the figure converters (the SVG
// converter's PNG images and data: URLs; Flate streams in EPS files; gzipped PostScript figures, through gzip.ts,
// which reads gzip's own framing). The output is capped: a stream that
// would inflate past `maxOutput` bytes stops with an error, so a small file cannot become a large one.

import { InputError } from './errors';

export { InputError };

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A Huffman table: entry = symbol << 4 | code length, indexed by the next `bits` input bits (LSB first). */
interface Huffman {
  table: Int32Array;
  bits: number;
}

function build(lengths: ArrayLike<number>, n: number): Huffman {
  let max = 0;
  const count = new Int32Array(16);
  for (let i = 0; i < n; i++) {
    count[lengths[i]]++;
    if (lengths[i] > max) max = lengths[i];
  }
  count[0] = 0;
  // Over-subscribed code sets are not valid DEFLATE. Incomplete ones are let through (zlib refuses some of them); a
  // code that is not in the set still fails when it is read.
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left = (left << 1) - count[len];
    if (left < 0) throw new InputError('the compressed data has a bad Huffman code');
  }
  const next = new Int32Array(16);
  let code = 0;
  for (let len = 1; len <= 15; len++) {
    code = (code + count[len - 1]) << 1;
    next[len] = code;
  }
  const bits = Math.max(1, max);
  const table = new Int32Array(1 << bits);
  for (let sym = 0; sym < n; sym++) {
    const len = lengths[sym];
    if (!len) continue;
    let c = next[len]++;
    let rev = 0;
    for (let k = 0; k < len; k++) {
      rev = (rev << 1) | (c & 1);
      c >>= 1;
    }
    for (let i = rev; i < table.length; i += 1 << len) table[i] = (sym << 4) | len;
  }
  return { table, bits };
}

/** Thrown inside inflateUsed when a `cut` stream reaches its most bytes; never leaves it. */
const CUT = new Error('cut');

/**
 * Thrown by a caller's `tick` to end a `cut` stream where it is: inflateUsed then gives the output so far, as when it
 * reaches its most bytes. Any other stream lets it through.
 */
export class InflateStop extends Error {}

let FIXED_LIT: Huffman | undefined;
let FIXED_DIST: Huffman | undefined;

function fixedTables(): [Huffman, Huffman] {
  if (!FIXED_LIT || !FIXED_DIST) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144);
    l.fill(9, 144, 256);
    l.fill(7, 256, 280);
    l.fill(8, 280, 288);
    FIXED_LIT = build(l, 288);
    FIXED_DIST = build(new Uint8Array(30).fill(5), 30);
  }
  return [FIXED_LIT, FIXED_DIST];
}

/**
 * Inflates a zlib stream (or a raw DEFLATE stream with `raw`). `tick` is called once a block and once every 64 KB
 * of output, so the caller's time limit holds on streams of many tiny blocks.
 */
export function inflate(data: Uint8Array, maxOutput: number, raw = false, tick?: () => void, charge?: (bytes: number) => void): Uint8Array {
  return inflateUsed(data, maxOutput, raw, tick, charge).out;
}

/**
 * As `inflate`, also giving the number of input bytes the stream used (the zlib checksum included): a FlateDecode
 * filter reading a PostScript file must leave the program right after its data.
 */
export function inflateUsed(
  data: Uint8Array,
  maxOutput: number,
  raw = false,
  tick?: () => void,
  /** Called with each output buffer's size before it is made (the first, and each one the output grows into). */
  charge?: (bytes: number) => void,
  /**
   * With `cut`, output past `maxOutput` ends the stream there instead of failing: `out` holds the first `maxOutput`
   * bytes, `cut` is true and `used` is not known (0). For reading only the start of a large stream.
   */
  cut = false,
  /** The first output buffer's size (default: four times the input, at least 1 KB); it grows by doubling. */
  firstSize?: number,
): { out: Uint8Array; used: number; cut?: boolean } {
  let pos = 0;
  if (!raw) {
    if (data.length < 2) throw new InputError('the compressed data is cut short');
    const cmf = data[0];
    const flg = data[1];
    if ((cmf & 15) !== 8 || ((cmf << 8) | flg) % 31 !== 0) throw new InputError('the compressed data is not a zlib stream');
    if (flg & 32) throw new InputError('the compressed data needs a preset dictionary');
    pos = 2;
  }
  let bitBuf = 0;
  let bitCnt = 0;
  const first = Math.min(maxOutput, firstSize !== undefined ? Math.max(1, firstSize) : Math.max(1024, data.length * 4));
  charge?.(first);
  let out = new Uint8Array(first);
  let op = 0;
  const need = (n: number): void => {
    while (bitCnt < n) {
      if (pos >= data.length) {
        // Past the end: zeros, allowed only for a peek that a short final code does not use.
        if (pos > data.length + 4) throw new InputError('the compressed data is cut short');
        pos++;
      } else bitBuf |= data[pos++] << bitCnt;
      bitCnt += 8;
    }
  };
  const bits = (n: number): number => {
    if (!n) return 0;
    need(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  };
  const decode = (h: Huffman): number => {
    need(h.bits);
    const e = h.table[bitBuf & ((1 << h.bits) - 1)];
    const len = e & 15;
    if (!len) throw new InputError('the compressed data has a bad code');
    bitBuf >>>= len;
    bitCnt -= len;
    return e >> 4;
  };
  const room = (n: number): void => {
    if (op + n <= out.length) return;
    if (op + n > maxOutput) {
      if (cut) throw CUT;
      throw new InputError('the compressed data inflates to more than its expected size');
    }
    let size = out.length * 2;
    while (size < op + n) size *= 2;
    charge?.(Math.min(maxOutput, size));
    const grown = new Uint8Array(Math.min(maxOutput, size));
    grown.set(out.subarray(0, op));
    out = grown;
  };
  let nextTick = 65536;
  try {
    for (;;) {
      tick?.();
      const final = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitBuf = 0;
        bitCnt = 0;
        if (pos + 4 > data.length) throw new InputError('the compressed data is cut short');
        const len = data[pos] | (data[pos + 1] << 8);
        const nlen = data[pos + 2] | (data[pos + 3] << 8);
        if ((len ^ 0xffff) !== nlen) throw new InputError('the compressed data has a bad stored block');
        pos += 4;
        if (pos + len > data.length) throw new InputError('the compressed data is cut short');
        room(len);
        out.set(data.subarray(pos, pos + len), op);
        op += len;
        pos += len;
      } else if (type === 1 || type === 2) {
        let lit: Huffman;
        let dist: Huffman;
        if (type === 1) [lit, dist] = fixedTables();
        else {
          const hlit = bits(5) + 257;
          const hdist = bits(5) + 1;
          const hclen = bits(4) + 4;
          const cl = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = bits(3);
          const clh = build(cl, 19);
          const lens = new Uint8Array(hlit + hdist);
          for (let i = 0; i < hlit + hdist; ) {
            const sym = decode(clh);
            if (sym < 16) lens[i++] = sym;
            else {
              let rep: number;
              let val = 0;
              if (sym === 16) {
                if (!i) throw new InputError('the compressed data repeats a length before the first');
                val = lens[i - 1];
                rep = 3 + bits(2);
              } else if (sym === 17) rep = 3 + bits(3);
              else rep = 11 + bits(7);
              if (i + rep > hlit + hdist) throw new InputError('the compressed data has too many code lengths');
              lens.fill(val, i, i + rep);
              i += rep;
            }
          }
          if (!lens[256]) throw new InputError('the compressed data has no end-of-block code');
          lit = build(lens.subarray(0, hlit), hlit);
          dist = build(lens.subarray(hlit), hdist);
        }
        for (;;) {
          if (op >= nextTick) {
            nextTick = op + 65536;
            tick?.();
          }
          const sym = decode(lit);
          if (sym < 256) {
            room(1);
            out[op++] = sym;
          } else if (sym === 256) break;
          else {
            const li = sym - 257;
            if (li >= 29) throw new InputError('the compressed data has a bad length code');
            const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
            const di = decode(dist);
            if (di >= 30) throw new InputError('the compressed data has a bad distance code');
            const d = DIST_BASE[di] + bits(DIST_EXTRA[di]);
            if (d > op) throw new InputError('the compressed data refers back before its start');
            room(len);
            for (let k = 0; k < len; k++, op++) out[op] = out[op - d];
          }
        }
      } else throw new InputError('the compressed data has a bad block type');
      if (final) break;
    }
  } catch (e) {
    if (e !== CUT && !(cut && e instanceof InflateStop)) throw e;
    return { out: out.subarray(0, op), used: 0, cut: true };
  }
  // Input bytes taken: what was read, less whole bytes still unused in the bit buffer, plus the Adler-32 checksum.
  const consumed = Math.min(data.length, pos - (bitCnt >> 3));
  return { out: out.subarray(0, op), used: Math.min(data.length, consumed + (raw ? 0 : 4)) };
}

const B64 = new Int16Array(256).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => (B64[c.charCodeAt(0)] = i));
B64['-'.charCodeAt(0)] = 62; // the URL-safe alphabet too
B64['_'.charCodeAt(0)] = 63;

/** Decodes base64 (white space ignored, padding optional); undefined on a character outside the alphabet. */
export function decodeBase64(s: string): Uint8Array | undefined {
  const out = new Uint8Array(Math.floor((s.length * 3) / 4) + 3);
  let o = 0;
  let acc = 0;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61 /* = */) break;
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    const v = c < 256 ? B64[c] : -1;
    if (v < 0) return undefined;
    acc = (acc << 6) | v;
    n++;
    if (n === 4) {
      out[o++] = (acc >> 16) & 255;
      out[o++] = (acc >> 8) & 255;
      out[o++] = acc & 255;
      acc = 0;
      n = 0;
    }
  }
  if (n === 2) out[o++] = (acc >> 4) & 255;
  else if (n === 3) {
    out[o++] = (acc >> 10) & 255;
    out[o++] = (acc >> 2) & 255;
  }
  return out.slice(0, o);
}
