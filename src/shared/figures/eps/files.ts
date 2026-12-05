// Byte sources the interpreter reads from: the program itself (the "current file"), strings read as files, and
// procedures read as files (a filter's data source). Decoding filters (filters.ts) build on these.

import type { PSFile } from './objects';

const NL = 10;
const CR = 13;

/** The program text, with line numbers for messages. */
export class ProgramFile implements PSFile {
  pos: number;
  private lineNo = 1;
  private linePos: number;
  closed = false;
  readonly name = '%currentfile';

  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    readonly end = bytes.length,
  ) {
    this.pos = start;
    this.linePos = start;
  }

  read(): number {
    if (this.closed || this.pos >= this.end) return -1;
    return this.bytes[this.pos++];
  }

  unread(): void {
    if (this.pos > 0) this.pos--;
  }

  /** The line of the next byte (lines end at LF, CR or CR LF). */
  line(): number {
    const b = this.bytes;
    if (this.pos < this.linePos) {
      // Rare: after an unread over a line end. Count again from the start.
      this.lineNo = 1;
      this.linePos = 0;
    }
    let n = this.lineNo;
    for (let i = this.linePos; i < this.pos; i++) {
      const c = b[i];
      if (c === NL || (c === CR && b[i + 1] !== NL)) n++;
    }
    this.lineNo = n;
    this.linePos = this.pos;
    return n;
  }

  close(): void {
    this.closed = true;
  }

  /** Read up to `n` raw bytes at once (readstring, binary image data). */
  readBlock(n: number): Uint8Array {
    if (this.closed) return new Uint8Array(0);
    const end = Math.min(this.end, this.pos + n);
    const out = this.bytes.subarray(this.pos, end);
    this.pos = end;
    return out;
  }

  remaining(): Uint8Array {
    return this.bytes.subarray(this.pos, this.end);
  }
}

/** A string read as a file (`token` on a string, an executable string, a filter over a string). */
export class BytesFile implements PSFile {
  pos = 0;
  closed = false;
  constructor(
    readonly bytes: Uint8Array,
    readonly name = '%string',
  ) {}

  read(): number {
    if (this.closed || this.pos >= this.bytes.length) return -1;
    return this.bytes[this.pos++];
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

/**
 * Bytes pulled from a callback in chunks: a procedure data source (each call of the procedure gives a string; an
 * empty string is the end), or a decoder that produces output as it goes.
 */
export class ChunkFile implements PSFile {
  private chunk: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private ended = false;
  private last = -1;
  private backed = false;
  closed = false;

  constructor(
    private readonly next: () => Uint8Array | null,
    readonly name = '%procedure',
  ) {}

  read(): number {
    if (this.closed) return -1;
    if (this.backed) {
      this.backed = false;
      return this.last;
    }
    while (this.pos >= this.chunk.length) {
      if (this.ended || this.closed) return -1;
      const c = this.next();
      if (c === null || c.length === 0) {
        this.ended = true;
        return -1;
      }
      this.chunk = c;
      this.pos = 0;
    }
    this.last = this.chunk[this.pos++];
    return this.last;
  }
  unread(): void {
    this.backed = true;
  }
  line(): number {
    return 0;
  }
  close(): void {
    this.closed = true;
  }
}

/** Read up to `n` bytes from any file into a new array (shorter at the end of the file). */
export function readBytes(f: PSFile, n: number): Uint8Array {
  if (f instanceof ProgramFile) return f.readBlock(n).slice();
  const out = new Uint8Array(n);
  let i = 0;
  while (i < n) {
    const c = f.read();
    if (c < 0) break;
    out[i++] = c;
  }
  return i === n ? out : out.subarray(0, i);
}

/** Read everything left in a file, refusing more than `cap` bytes. */
export function readAll(f: PSFile, cap: number, onCap: () => never): Uint8Array {
  if (f instanceof ProgramFile) {
    const r = f.remaining();
    if (r.length > cap) onCap();
    f.pos = f.end;
    return r.slice();
  }
  let buf: Uint8Array = new Uint8Array(4096);
  let n = 0;
  for (;;) {
    const c = f.read();
    if (c < 0) break;
    if (n >= buf.length) {
      if (buf.length >= cap) onCap();
      const nb = new Uint8Array(Math.min(cap, buf.length * 2));
      nb.set(buf);
      buf = nb;
    }
    buf[n++] = c;
  }
  return buf.subarray(0, n);
}
