// Decoding filters (PLRM 3.8.4 and 3.13): ASCIIHexDecode, ASCII85Decode, RunLengthDecode, LZWDecode, FlateDecode
// (our own inflate), SubFileDecode, ReusableStreamDecode and the eexec decryption (Adobe Type 1 Font Format, chapter 7).
// Each reads only as much of its source as it needs, so a filter on the current file leaves the program right after
// the data's end marker. Every filter counts the bytes it produces against a cap.

import { ProgramFile } from './files';
import { InputError, inflateUsed } from '../codecs/inflate';
import { PSError, type PSFile } from './objects';

/** Base for a filter that produces bytes in chunks. */
export abstract class Decoder implements PSFile {
  private buf: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private done = false;
  private produced = 0;
  closed = false;

  constructor(
    readonly name: string,
    private readonly cap: number,
  ) {}

  /** The file this filter reads from, when it is a file. */
  upstream: PSFile | null = null;
  /** The interpreter's clock check, called as the filter works (a long stream inside one operator). */
  tick: (() => void) | null = null;

  /** The next chunk of output, or null at the end of the data. */
  protected abstract fill(): Uint8Array | null;

  /** Whether the end-of-data marker comes next in the source (consuming it if so). */
  protected atEnd(): boolean {
    return false;
  }

  /**
   * A consumer (an image) took all the data it wanted: consume the end-of-data marker if it comes next, here and
   * in the filters below, so the program goes on after the data.
   */
  finish(): void {
    if (this.pos >= this.buf.length && !this.done && !this.closed && this.atEnd()) this.done = true;
    if (this.upstream instanceof Decoder) this.upstream.finish();
  }

  read(): number {
    if (this.closed) return -1;
    while (this.pos >= this.buf.length) {
      if (this.done || this.closed) return -1;
      const c = this.fill();
      if (c === null) {
        this.done = true;
        return -1;
      }
      this.produced += c.length;
      if (this.produced > this.cap) throw new PSError('limitcheck', `${this.name}: more than ${this.cap} bytes of decoded data`);
      this.buf = c;
      this.pos = 0;
    }
    return this.buf[this.pos++];
  }

  unread(): void {
    if (this.pos > 0) this.pos--;
  }

  line(): number {
    return 0;
  }

  close(): void {
    this.closed = true;
  }
}

const isWhite = (c: number): boolean => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

export class AsciiHexDecode extends Decoder {
  private ended = false;
  constructor(
    private readonly src: PSFile,
    cap: number,
  ) {
    super('ASCIIHexDecode', cap);
    this.upstream = src;
  }
  protected override atEnd(): boolean {
    let c = this.src.read();
    while (c >= 0 && isWhite(c)) c = this.src.read();
    if (c === 62) return (this.ended = true);
    if (c >= 0) this.src.unread();
    return false;
  }
  protected fill(): Uint8Array | null {
    if (this.ended) return null;
    const out: number[] = [];
    let hi = -1;
    while (out.length < 4096) {
      const c = this.src.read();
      if (c < 0 || c === 62) {
        this.ended = true;
        if (hi >= 0) out.push(hi << 4);
        return out.length ? Uint8Array.from(out) : null;
      }
      const v = hexValue(c);
      if (v < 0) {
        if (isWhite(c)) continue;
        throw new PSError('ioerror', 'ASCIIHexDecode: a character that is not hex');
      }
      if (hi < 0) hi = v;
      else {
        out.push((hi << 4) | v);
        hi = -1;
      }
    }
    if (hi >= 0) this.src.unread();
    return Uint8Array.from(out);
  }
}

export class Ascii85Decode extends Decoder {
  private ended = false;
  constructor(
    private readonly src: PSFile,
    cap: number,
  ) {
    super('ASCII85Decode', cap);
    this.upstream = src;
  }
  protected override atEnd(): boolean {
    let c = this.src.read();
    while (c >= 0 && isWhite(c)) c = this.src.read();
    if (c === 126) {
      this.src.read();
      return (this.ended = true);
    }
    if (c >= 0) this.src.unread();
    return false;
  }
  protected fill(): Uint8Array | null {
    if (this.ended) return null;
    const out: number[] = [];
    const group: number[] = [];
    while (out.length < 4096 || group.length > 0) {
      const c = this.src.read();
      if (c < 0 || c === 126) {
        if (c === 126) this.src.read(); // the '>' of '~>'
        this.ended = true;
        if (group.length === 1) throw new PSError('ioerror', 'ASCII85Decode: a final group of one character');
        if (group.length > 1) {
          const n = group.length - 1;
          while (group.length < 5) group.push(84);
          pushGroup(out, group, n);
        }
        break;
      }
      if (isWhite(c)) continue;
      if (c === 122 && group.length === 0) {
        out.push(0, 0, 0, 0);
        continue;
      }
      if (c < 33 || c > 117) throw new PSError('ioerror', 'ASCII85Decode: a character outside the alphabet');
      group.push(c - 33);
      if (group.length === 5) {
        pushGroup(out, group, 4);
        group.length = 0;
      }
    }
    return out.length ? Uint8Array.from(out) : this.ended ? null : new Uint8Array(0);
  }
}

function pushGroup(out: number[], g: number[], n: number): void {
  let v = 0;
  for (let i = 0; i < 5; i++) v = v * 85 + g[i];
  if (v > 0xffffffff) throw new PSError('ioerror', 'ASCII85Decode: a group over 2^32');
  for (let i = 0; i < n; i++) out.push((v >>> (24 - 8 * i)) & 0xff);
}

export class RunLengthDecode extends Decoder {
  constructor(
    private readonly src: PSFile,
    cap: number,
  ) {
    super('RunLengthDecode', cap);
    this.upstream = src;
  }
  protected override atEnd(): boolean {
    const c = this.src.read();
    if (c === 128) return true;
    if (c >= 0) this.src.unread();
    return false;
  }
  protected fill(): Uint8Array | null {
    const n = this.src.read();
    if (n < 0 || n === 128) return null;
    if (n < 128) {
      const out = new Uint8Array(n + 1);
      for (let i = 0; i <= n; i++) {
        const c = this.src.read();
        if (c < 0) return out.subarray(0, i);
        out[i] = c;
      }
      return out;
    }
    const c = this.src.read();
    if (c < 0) return null;
    return new Uint8Array(257 - n).fill(c);
  }
}

/** LZW (PLRM 3.13.3): codes of 9 to 12 bits, 256 clears the table, 257 ends the data; EarlyChange 1 by default. */
export class LzwDecode extends Decoder {
  private bits = 0;
  private nbits = 0;
  private width = 9;
  private table: Uint8Array[] = [];
  private prev: Uint8Array | null = null;
  private ended = false;

  constructor(
    private readonly src: PSFile,
    cap: number,
    private readonly early: number,
  ) {
    super('LZWDecode', cap);
    this.upstream = src;
    this.reset();
  }

  private reset(): void {
    // Codes 0-255 stand for themselves; 256 and 257 are clear and end. Reset by cutting the table back.
    if (this.table.length === 0) {
      for (let i = 0; i < 256; i++) this.table.push(Uint8Array.of(i));
      this.table.push(new Uint8Array(0), new Uint8Array(0));
    } else this.table.length = 258;
    this.width = 9;
    this.prev = null;
  }

  private code(): number {
    while (this.nbits < this.width) {
      const c = this.src.read();
      if (c < 0) return 257;
      this.bits = ((this.bits << 8) | c) & 0xffffff;
      this.nbits += 8;
    }
    this.nbits -= this.width;
    return (this.bits >>> this.nbits) & ((1 << this.width) - 1);
  }

  protected fill(): Uint8Array | null {
    if (this.ended) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    // At most 4096 codes a call, with a clock check each, so a stream of clear codes cannot hold the loop.
    for (let n = 0; size < 4096 && n < 4096; n++) {
      this.tick?.();
      const code = this.code();
      if (code === 257) {
        this.ended = true;
        break;
      }
      if (code === 256) {
        this.reset();
        continue;
      }
      let entry: Uint8Array;
      if (code < this.table.length) entry = this.table[code];
      else if (code === this.table.length && this.prev) {
        entry = new Uint8Array(this.prev.length + 1);
        entry.set(this.prev);
        entry[this.prev.length] = this.prev[0];
      } else throw new PSError('ioerror', 'LZWDecode: a bad code');
      if (this.prev && this.table.length < 4096) {
        const add = new Uint8Array(this.prev.length + 1);
        add.set(this.prev);
        add[this.prev.length] = entry[0];
        this.table.push(add);
      }
      this.prev = entry;
      const next = this.table.length + this.early;
      if (next >= 2048) this.width = 12;
      else if (next >= 1024) this.width = 11;
      else if (next >= 512) this.width = 10;
      chunks.push(entry);
      size += entry.length;
    }
    if (chunks.length === 0) return this.ended ? null : new Uint8Array(0);
    const out = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

/** A filter made when it is first read (data on the current file starts where the program is then). */
export class LazyFile implements PSFile {
  private inner: PSFile | null = null;
  closed = false;
  constructor(
    private readonly make: () => PSFile,
    readonly name: string,
  ) {}
  private get f(): PSFile {
    if (!this.inner) this.inner = this.make();
    return this.inner;
  }
  read(): number {
    return this.closed ? -1 : this.f.read();
  }
  unread(): void {
    this.f.unread();
  }
  line(): number {
    return 0;
  }
  close(): void {
    this.closed = true;
  }
  /** The data, made now (an image's JPEG bytes). */
  get target(): PSFile {
    return this.f;
  }
}

/** A filter whose whole output is made at once (Flate, ReusableStreamDecode). */
export class BufferFile implements PSFile {
  pos = 0;
  closed = false;
  constructor(
    readonly data: Uint8Array,
    readonly name: string,
    readonly reusable = false,
  ) {}
  read(): number {
    if (this.closed || this.pos >= this.data.length) return -1;
    return this.data[this.pos++];
  }
  unread(): void {
    if (this.pos > 0) this.pos--;
  }
  line(): number {
    return 0;
  }
  close(): void {
    this.closed = true;
  }
  reset(): void {
    this.pos = 0;
    this.closed = false;
  }
}

/** Read a whole source (up to its end marker) into one array, with a cap. */
export function drain(src: PSFile, cap: number, what: string, charge?: (bytes: number) => void): Uint8Array {
  if (src instanceof ProgramFile) {
    const r = src.remaining();
    if (r.length > cap) throw new PSError('limitcheck', `${what}: input over ${cap} bytes`);
    charge?.(r.length);
    src.pos = src.end;
    return r.slice();
  }
  // The buffer is charged as it grows, so a long source meets the budget before it is all in memory.
  let buf: Uint8Array = new Uint8Array(4096);
  charge?.(buf.length);
  let n = 0;
  for (;;) {
    const c = src.read();
    if (c < 0) break;
    if (n >= buf.length) {
      if (buf.length >= cap) throw new PSError('limitcheck', `${what}: input over ${cap} bytes`);
      const size = Math.min(cap, buf.length * 2);
      charge?.(size);
      const nb = new Uint8Array(size);
      nb.set(buf);
      buf = nb;
    }
    buf[n++] = c;
  }
  return buf.subarray(0, n);
}

/** FlateDecode with our inflate. On the program file the stream's own end sets where the program goes on. */
export function flateDecode(
  src: PSFile,
  cap: () => number,
  params: { predictor: number; colors: number; bpc: number; columns: number },
  tick?: () => void,
  charge?: (bytes: number) => void,
): BufferFile {
  let input: Uint8Array;
  let program: ProgramFile | null = null;
  if (src instanceof ProgramFile) {
    program = src;
    input = src.remaining();
  } else input = drain(src, cap(), 'FlateDecode', charge);
  let out: Uint8Array;
  try {
    // Never more output than the budget has room for (the caller charges the result).
    const limit = cap();
    // Each output buffer is charged as it is made, so a bomb meets the budget while it grows.
    const r = inflateUsed(input, limit, false, tick, charge);
    out = r.out;
    if (program) program.pos += r.used;
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    if (/more than its expected size/.test(e.message)) throw new PSError('limitcheck', `FlateDecode: more decoded data than the memory budget or the ${cap()}-byte cap allows`);
    throw new PSError('ioerror', `FlateDecode: ${e.message}`);
  }
  if (params.predictor >= 2) out = unpredict(out, params);
  return new BufferFile(out, 'FlateDecode');
}

/** PNG (10-15) and TIFF (2) predictors (PDF Reference 3.3.3, shared by PostScript's FlateDecode and LZWDecode). */
export function unpredict(data: Uint8Array, p: { predictor: number; colors: number; bpc: number; columns: number }): Uint8Array {
  const bpp = Math.max(1, Math.ceil((p.colors * p.bpc) / 8));
  const rowBytes = Math.ceil((p.colors * p.bpc * p.columns) / 8);
  if (p.predictor === 2) {
    if (p.bpc !== 8) return data;
    const out = data.slice();
    for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
      for (let i = bpp; i < rowBytes; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 0xff;
    }
    return out;
  }
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = new Uint8Array(rows * rowBytes);
  let prev = new Uint8Array(rowBytes);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowBytes + 1)];
    const row = data.subarray(r * (rowBytes + 1) + 1, (r + 1) * (rowBytes + 1));
    const cur = out.subarray(r * rowBytes, (r + 1) * rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      switch (type) {
        case 1:
          v += a;
          break;
        case 2:
          v += b;
          break;
        case 3:
          v += (a + b) >> 1;
          break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a);
          const pb = Math.abs(pp - b);
          const pc = Math.abs(pp - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
      }
      cur[i] = v & 0xff;
    }
    prev = cur;
  }
  return out;
}

/** SubFileDecode (PLRM 3.13.6): data up to the EODCount-th occurrence of EODString (or EODCount bytes). */
export class SubFileDecode extends Decoder {
  private matched = 0;
  private remaining: number;
  private seen = 0;
  private finished = false;
  constructor(
    private readonly src: PSFile,
    cap: number,
    private readonly count: number,
    private readonly eod: Uint8Array,
  ) {
    super('SubFileDecode', cap);
    this.upstream = src;
    this.remaining = count;
  }

  private fails: Int32Array | null = null;

  /** fail[i]: the length of the longest proper prefix of eod[0..i] that is also its suffix. */
  private failTable(): Int32Array {
    if (this.fails) return this.fails;
    const p = this.eod;
    const f = new Int32Array(p.length);
    let k = 0;
    for (let i = 1; i < p.length; i++) {
      while (k > 0 && p[i] !== p[k]) k = f[k - 1];
      if (p[i] === p[k]) k++;
      f[i] = k;
    }
    this.fails = f;
    return f;
  }
  protected fill(): Uint8Array | null {
    if (this.finished) return null;
    const out: number[] = [];
    if (this.eod.length === 0) {
      // A byte count only.
      if (this.count === 0) {
        const c = this.src.read();
        if (c < 0) return null;
        return Uint8Array.of(c);
      }
      while (this.remaining > 0 && out.length < 4096) {
        const c = this.src.read();
        if (c < 0) {
          this.finished = true;
          break;
        }
        out.push(c);
        this.remaining--;
      }
      if (this.remaining === 0) this.finished = true;
      return out.length ? Uint8Array.from(out) : null;
    }
    // An end string: pass bytes through, holding back a partial match. The held bytes are always the first
    // `matched` bytes of the end string; on a mismatch the failure table says how many of them drop out (KMP).
    const eod = this.eod;
    const fail = this.failTable();
    const emitPrefix = (n: number): void => {
      for (let i = 0; i < n; i++) out.push(eod[i]);
    };
    while (out.length < 4096) {
      const c = this.src.read();
      if (c < 0) {
        emitPrefix(this.matched);
        this.matched = 0;
        this.finished = true;
        break;
      }
      while (this.matched > 0 && c !== eod[this.matched]) {
        const keep = fail[this.matched - 1];
        emitPrefix(this.matched - keep);
        // The kept bytes are a prefix of the end string again: shift them to the front of the match.
        this.matched = keep;
      }
      if (c === eod[this.matched]) {
        this.matched++;
        if (this.matched === eod.length) {
          this.seen++;
          this.matched = 0;
          if (this.seen > this.count) {
            // The end string that ends the data is not part of it (PLRM: EODCount occurrences pass, the next ends).
            this.finished = true;
            break;
          }
          emitPrefix(eod.length);
        }
        continue;
      }
      out.push(c);
    }
    return out.length ? Uint8Array.from(out) : this.finished ? null : new Uint8Array(0);
  }
}

/** eexec decryption (Type 1 Font Format 7.2): key 55665, binary or hex, the first four plain bytes dropped. */
export class EexecDecode extends Decoder {
  private r = 55665;
  private hex: boolean | null = null;
  private started = false;
  constructor(
    private readonly src: PSFile,
    cap: number,
  ) {
    super('eexec', cap);
    this.upstream = src;
  }

  private nextCipher(): number {
    if (!this.hex) return this.src.read();
    let hi = -1;
    for (;;) {
      const c = this.src.read();
      if (c < 0) return -1;
      const v = hexValue(c);
      if (v < 0) {
        if (isWhite(c)) continue;
        this.src.unread(); // not hex: the encrypted part is over
        return -1;
      }
      if (hi < 0) hi = v;
      else return (hi << 4) | v;
    }
  }

  protected fill(): Uint8Array | null {
    if (!this.started) {
      this.started = true;
      // Skip whitespace before the data, then decide hex or binary from the first four bytes (Type 1 spec 7.2).
      let c = this.src.read();
      while (c >= 0 && isWhite(c)) c = this.src.read();
      if (c < 0) return null;
      const first = [c];
      for (let i = 0; i < 3; i++) first.push(this.src.read());
      this.hex = first.every((b) => hexValue(b) >= 0);
      let bytes: number[];
      if (this.hex) {
        const more = [this.src.read(), this.src.read(), this.src.read(), this.src.read()];
        const all = [...first, ...more];
        bytes = [];
        for (let i = 0; i < 8; i += 2) bytes.push((hexValue(all[i]) << 4) | hexValue(all[i + 1]));
      } else bytes = first;
      for (const b of bytes) this.decrypt(b); // the four random bytes
    }
    // Small chunks: after `closefile` the program goes on where the decryption stopped reading (Type 1 fonts
    // put 512 zeros after the encrypted part to absorb an interpreter's read-ahead).
    const out = new Uint8Array(32);
    let n = 0;
    while (n < out.length) {
      const c = this.nextCipher();
      if (c < 0) break;
      out[n++] = this.decrypt(c);
    }
    return n ? out.subarray(0, n) : null;
  }

  private decrypt(c: number): number {
    const p = c ^ (this.r >> 8);
    this.r = ((c + this.r) * 52845 + 22719) & 0xffff;
    return p;
  }
}

/** Decrypt a Type 1 charstring or Subrs entry (key 4330), dropping `lenIV` bytes. */
export function decryptCharstring(data: Uint8Array, lenIV: number): Uint8Array {
  if (lenIV < 0) return data;
  let r = 4330;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    out[i] = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out.subarray(Math.min(lenIV, out.length));
}

/** Decrypt a whole eexec section in memory (fonts given as files). */
export function eexecDecryptBytes(data: Uint8Array): Uint8Array {
  let r = 55665;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    out[i] = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out.subarray(4);
}
