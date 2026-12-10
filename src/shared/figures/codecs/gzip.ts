// Our own gzip reader (RFC 1952) for gzipped PostScript figures (.eps.gz, .ps.gz), with no Node module, so it runs
// wherever the converters do. It reads each member's header (the optional extra field, file name, comment and header
// checksum), inflates the data with our own inflate (inflate.ts), and checks the member's CRC-32 and length. Members
// that follow one another are joined, as gzip does. The output is capped: a small file that would inflate past
// `maxOutput` bytes stops as soon as it passes the cap, with an error, and the caller's time and memory budget is
// counted throughout.

import { InputError } from './errors';
import { InflateStop, inflateUsed } from './inflate';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3, as gzip and zip use it) of `bytes`, continuing from `crc`. `tick` is called every 1 MB. */
export function crc32(bytes: Uint8Array, crc = 0, tick?: () => void): number {
  let c = ~crc;
  for (let i = 0; i < bytes.length; i++) {
    if ((i & 0xfffff) === 0 && i > 0) tick?.();
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return ~c >>> 0;
}

/** Whether `bytes` start as a gzip file does (its two magic bytes). */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

const FHCRC = 2;
const FEXTRA = 4;
const FNAME = 8;
const FCOMMENT = 16;

/** The longest file name or comment a gzip header may hold here (gzip writes a few dozen bytes). */
const HEADER_TEXT_BYTES = 64 * 1024;

/** Where a member's compressed data starts, after its header; throws on a broken header. */
function headerEnd(data: Uint8Array, start: number): number {
  if (start + 10 > data.length) throw new InputError('the gzip file is cut short');
  if (data[start] !== 0x1f || data[start + 1] !== 0x8b) throw new InputError('the file is not a gzip file');
  if (data[start + 2] !== 8) throw new InputError('the gzip file uses a compression method other than deflate');
  const flags = data[start + 3];
  if (flags & 0xe0) throw new InputError('the gzip file has header flags that are not defined');
  let pos = start + 10;
  if (flags & FEXTRA) {
    if (pos + 2 > data.length) throw new InputError('the gzip file is cut short');
    pos += 2 + (data[pos] | (data[pos + 1] << 8));
  }
  for (const flag of [FNAME, FCOMMENT]) {
    if (flags & flag) {
      // A file name or comment ends within HEADER_TEXT_BYTES, so reading the header stays quick.
      const limit = Math.min(data.length, pos + HEADER_TEXT_BYTES);
      while (pos < limit && data[pos] !== 0) pos++;
      if (pos === limit && limit < data.length) throw new InputError('the gzip file has a file name or comment longer than 64 KB');
      pos++; // the zero byte
    }
  }
  if (flags & FHCRC) {
    if (pos + 2 > data.length) throw new InputError('the gzip file is cut short');
    const want = data[pos] | (data[pos + 1] << 8);
    if ((crc32(data.subarray(start, pos)) & 0xffff) !== want) throw new InputError('the gzip file has a bad header checksum');
    pos += 2;
  }
  if (pos > data.length) throw new InputError('the gzip file is cut short');
  return pos;
}

/** The first output buffer of each member: small, so a file of many tiny or empty members costs little. */
const MEMBER_FIRST_BYTES = 256;

/** The most deflate blocks gunzipHead reads: far more than the start of any real file needs. */
export const HEAD_BLOCKS = 256;

const u32 = (d: Uint8Array, o: number): number => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

export interface GunzipOptions {
  /** The most bytes the whole output may have; past it the read stops with an error. */
  maxOutput: number;
  /** Counts work; throws when the caller's time is spent. */
  tick?: () => void;
  /**
   * Counts bytes of output buffers before they are made; throws when the caller's memory is spent. A file of several
   * members is counted twice: each member's buffers, then the joined output.
   */
  charge?: (bytes: number) => void;
}

/**
 * The bytes a gzip file holds, every member joined, with notes for the user (bytes after the last member that are not
 * a member, which gzip also leaves out with a warning). Throws an InputError on a broken file, a bad CRC-32 or
 * length, or an output past `maxOutput`.
 */
export function gunzip(data: Uint8Array, options: GunzipOptions): { out: Uint8Array; notes: string[] } {
  const parts: Uint8Array[] = [];
  const notes: string[] = [];
  let total = 0;
  let pos = 0;
  do {
    const start = headerEnd(data, pos);
    const left = options.maxOutput - total;
    let r: { out: Uint8Array; used: number };
    try {
      // Each member starts with a small buffer that doubles as it fills, so a file of many small members (as bgzip
      // writes) is charged about its output, not a buffer sized by the rest of the file for each member.
      r = inflateUsed(data.subarray(start), Math.max(0, left), true, options.tick, options.charge, false, Math.min(Math.max(0, left), MEMBER_FIRST_BYTES));
    } catch (e) {
      if (e instanceof InputError && /more than its expected size/.test(e.message)) {
        throw new InputError(`the gzip file inflates to more than ${Math.floor(options.maxOutput / 1048576)} MB, the most this extension reads`);
      }
      throw e;
    }
    const end = start + r.used;
    if (end + 8 > data.length) throw new InputError('the gzip file is cut short: its CRC-32 and length are missing');
    if (crc32(r.out, 0, options.tick) !== u32(data, end)) throw new InputError('the gzip file is damaged: its CRC-32 does not match its data');
    if (r.out.length % 0x100000000 !== u32(data, end + 4)) throw new InputError('the gzip file is damaged: its length does not match its data');
    parts.push(r.out);
    total += r.out.length;
    pos = end + 8;
  } while (pos + 1 < data.length && data[pos] === 0x1f && data[pos + 1] === 0x8b);
  if (pos < data.length && data.subarray(pos).some((b) => b !== 0)) {
    notes.push(`the gzip file has ${data.length - pos} bytes after its compressed data, which were left out`);
  }
  if (parts.length === 1) return { out: parts[0], notes };
  options.charge?.(total);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return { out, notes };
}

/**
 * At most the first `maxBytes` bytes a gzip file holds (its first member only), with no checksum check: for reading
 * a figure's header comments without inflating the whole file. The read stops after `maxBlocks` deflate blocks (or
 * 64 KB stretches of output), giving what it has: a file of blocks that hold no output would otherwise make the read
 * build a table per block for its whole length, with no output to stop it. Null when the file is broken before any
 * byte, or gives none.
 */
export function gunzipHead(data: Uint8Array, maxBytes: number, maxBlocks = HEAD_BLOCKS): Uint8Array | null {
  let blocks = 0;
  const tick = (): void => {
    if (++blocks > maxBlocks) throw new InflateStop('the gzip file takes too many blocks to reach its start');
  };
  try {
    const out = inflateUsed(data.subarray(headerEnd(data, 0)), maxBytes, true, tick, undefined, true).out;
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}
