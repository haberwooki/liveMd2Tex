// Our gzip reader against Node's zlib: the header's optional fields, joined members, the CRC-32 and length checks,
// and hostile files (broken headers, damaged data, a small file that inflates hugely, a file of blocks with no
// output), which stop early with a plain error and never pass the output cap or the caller's budget.

import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { InputError } from '../../../../src/shared/figures/codecs/errors';
import { DEFAULT_SIZE, figureSize } from '../../../../src/engine-host/engine/figurePlaceholder';
import { crc32, gunzip, gunzipHead, HEAD_BLOCKS, isGzip } from '../../../../src/shared/figures/codecs/gzip';
import { inflateUsed } from '../../../../src/shared/figures/codecs/inflate';
import { clockMessage, timeOf, withinClock } from '../../../support/clock';

const u8 = (b: Buffer | Uint8Array | number[]): Uint8Array => new Uint8Array(b);
const MB = 1 << 20;

function sample(n: number): Buffer {
  const b = Buffer.alloc(n);
  let s = n + 7;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    b[i] = i % 89 < 30 ? (s >> 16) & 255 : i % 11;
  }
  return b;
}

const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

/** A gzip member made by hand: the header with the given flag fields, raw deflate data, then CRC-32 and length. */
function member(data: Buffer, fields: { extra?: number[]; name?: string; comment?: string; hcrc?: boolean } = {}): Uint8Array {
  const flags = (fields.hcrc ? 2 : 0) | (fields.extra ? 4 : 0) | (fields.name !== undefined ? 8 : 0) | (fields.comment !== undefined ? 16 : 0);
  const head = [0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3];
  if (fields.extra) head.push(fields.extra.length & 255, fields.extra.length >> 8, ...fields.extra);
  if (fields.name !== undefined) head.push(...Buffer.from(fields.name, 'latin1'), 0);
  if (fields.comment !== undefined) head.push(...Buffer.from(fields.comment, 'latin1'), 0);
  if (fields.hcrc) {
    const c = crc32(u8(head));
    head.push(c & 255, (c >>> 8) & 255);
  }
  return u8([...head, ...zlib.deflateRawSync(data), ...le32(zlib.crc32(data)), ...le32(data.length)]);
}

const LIMIT = { maxOutput: 64 * MB };

/** The InputError message a call throws. */
function errorOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    assert.ok(e instanceof InputError, `not an InputError: ${String(e)}`);
    return e.message;
  }
  assert.fail('no error');
}

describe('gzip: reading files as gzip writes them', () => {
  it('CRC-32 is the standard one', () => {
    assert.equal(crc32(u8(Buffer.from('123456789'))), 0xcbf43926);
    const data = sample(100_000);
    assert.equal(crc32(u8(data)), zlib.crc32(data));
    assert.equal(crc32(u8(data.subarray(50_000)), crc32(u8(data.subarray(0, 50_000)))), zlib.crc32(data), 'continued from a first part');
  });

  it('reads what zlib writes, at every level and size', () => {
    for (const level of [0, 1, 6, 9]) {
      for (const n of [0, 1, 1000, 300_000]) {
        const data = sample(n);
        const r = gunzip(u8(zlib.gzipSync(data, { level })), LIMIT);
        assert.deepEqual(Buffer.from(r.out), data, `level ${level}, ${n} bytes`);
        assert.deepEqual(r.notes, []);
      }
    }
  });

  it('skips the extra field, the file name and the comment, and checks the header checksum', () => {
    const data = sample(5000);
    const all = member(data, { extra: [1, 2, 3, 4, 5], name: 'fig.eps', comment: 'made by hand', hcrc: true });
    assert.deepEqual(Buffer.from(gunzip(all, LIMIT).out), data);
    const bad = all.slice();
    bad[10] ^= 1; // a byte of the extra field: the header checksum no longer matches
    assert.match(errorOf(() => gunzip(bad, LIMIT)), /bad header checksum/);
  });

  it('joins members that follow one another, as gzip does; trailing zeros are ignored, other bytes noted', () => {
    const a = sample(3000);
    const b = Buffer.from('%%EOF\n');
    const two = u8([...member(a), ...member(b, { name: 'b' })]);
    assert.deepEqual(Buffer.from(gunzip(two, LIMIT).out), Buffer.concat([a, b]));
    assert.deepEqual(gunzip(u8([...member(a), 0, 0, 0, 0]), LIMIT).notes, []);
    const tail = gunzip(u8([...member(a), 0x41, 0x42]), LIMIT);
    assert.deepEqual(Buffer.from(tail.out), a);
    assert.deepEqual(tail.notes, ['the gzip file has 2 bytes after its compressed data, which were left out']);
  });

  it('tells a gzip file by its magic bytes', () => {
    assert.equal(isGzip(u8(zlib.gzipSync(Buffer.from('x')))), true);
    assert.equal(isGzip(u8(Buffer.from('%!PS'))), false);
    assert.equal(isGzip(u8([0x1f])), false);
  });
});

describe('gzip: hostile and broken files', () => {
  const good = member(sample(4000), { name: 'x.eps' });

  it('refuses a broken header with a plain message', () => {
    assert.match(errorOf(() => gunzip(u8([0x1f, 0x8b, 8]), LIMIT)), /cut short/);
    assert.match(errorOf(() => gunzip(u8(Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n')), LIMIT)), /not a gzip file/);
    const method = good.slice();
    method[2] = 7;
    assert.match(errorOf(() => gunzip(method, LIMIT)), /other than deflate/);
    const reserved = good.slice();
    reserved[3] |= 0x20;
    assert.match(errorOf(() => gunzip(reserved, LIMIT)), /flags that are not defined/);
    // A name that never ends, and an extra field longer than the file.
    assert.match(errorOf(() => gunzip(u8([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 3, 0x41, 0x41, 0x41]), LIMIT)), /cut short/);
    assert.match(errorOf(() => gunzip(u8([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 3, 0xff, 0xff, 1]), LIMIT)), /cut short/);
  });

  it('refuses damaged data: a cut file, a missing trailer, a wrong CRC-32 or length', () => {
    assert.match(errorOf(() => gunzip(good.subarray(0, good.length - 8), LIMIT)), /cut short/);
    assert.match(errorOf(() => gunzip(good.subarray(0, good.length - 3), LIMIT)), /cut short/);
    assert.ok(errorOf(() => gunzip(good.subarray(0, 40), LIMIT)).length > 0);
    const crc = good.slice();
    crc[crc.length - 8] ^= 0xff;
    assert.match(errorOf(() => gunzip(crc, LIMIT)), /CRC-32 does not match/);
    const len = good.slice();
    len[len.length - 1] ^= 0x01;
    assert.match(errorOf(() => gunzip(len, LIMIT)), /length does not match/);
  });

  it('a small file that inflates hugely stops at the cap, early, having charged little', () => {
    // 200 MB of zeros in about 200 KB.
    const bomb = u8(zlib.gzipSync(Buffer.alloc(200 * MB), { level: 9 }));
    assert.ok(bomb.length < 300_000, `${bomb.length} bytes`);
    let charged = 0;
    let ticks = 0;
    const t0 = performance.now();
    const message = errorOf(() => gunzip(bomb, { maxOutput: 8 * MB, charge: (b) => (charged += b), tick: () => ticks++ }));
    const ms = performance.now() - t0;
    assert.match(message, /inflates to more than 8 MB, the most this extension reads/);
    assert.ok(charged <= 3 * 8 * MB, `charged ${charged} bytes`);
    assert.ok(ticks > 0);
    assert.ok(ms < 2000, `${ms} ms`);
  });

  it('the cap holds for all members together', () => {
    const half = member(Buffer.alloc(5 * MB));
    assert.match(errorOf(() => gunzip(u8([...half, ...half]), { maxOutput: 8 * MB })), /more than 8 MB/);
    assert.equal(gunzip(u8([...half, ...half]), { maxOutput: 10 * MB }).out.length, 10 * MB);
  });

  it("the caller's budget stops it: a throw from tick or charge goes through", () => {
    const big = u8(zlib.gzipSync(sample(2 * MB)));
    assert.throws(() => gunzip(big, { maxOutput: 64 * MB, tick: () => { throw new InputError('out of time'); } }), /out of time/);
    assert.throws(() => gunzip(big, { maxOutput: 64 * MB, charge: (b) => { if (b > MB) throw new InputError('out of memory'); } }), /out of memory/);
  });

  it('the head of a file: at most the bytes asked for, even of a bomb, and null for a broken file', () => {
    const bomb = u8(zlib.gzipSync(Buffer.alloc(100 * MB)));
    const t0 = performance.now();
    const head = gunzipHead(bomb, 64 * 1024);
    assert.ok(head !== null && head.length <= 64 * 1024 && head.length > 60 * 1024, `${head?.length}`);
    assert.ok(performance.now() - t0 < 500);
    const text = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 10 20\n');
    assert.deepEqual(Buffer.from(gunzipHead(u8(zlib.gzipSync(text)), 1024) as Uint8Array), text);
    assert.equal(gunzipHead(u8([0x1f, 0x8b, 9]), 1024), null);
  });

  it('the head of a file of blocks with no output: the read stops after a fixed number of blocks', () => {
    const many = emptyBlocks(20_000);
    const few = emptyBlocks(HEAD_BLOCKS + 10);
    assert.equal(inflateUsed(few.subarray(10), 1024, true).out.length, 0, 'such a file is valid: it holds no bytes');
    assert.equal(gunzipHead(many, 64 * 1024, HEAD_BLOCKS), null);
    // The same work as a file just past the limit, under the same load: the length of the file does not count.
    // Each the least of three runs, so one pause of the machine does not count.
    const least = (f: () => void): number => Math.min(...[0, 1, 2].map(() => timeOf(f)));
    const reference = least(() => gunzipHead(few, 64 * 1024));
    const elapsed = least(() => gunzipHead(many, 64 * 1024));
    assert.ok(withinClock(elapsed, 50, reference, 4), clockMessage('20 000 empty blocks', elapsed, 50, reference, 4));
    // The placeholder then gets the default size.
    assert.deepEqual(figureSize('eps', many), DEFAULT_SIZE);
  });

  it('the head of a file flushed in many small blocks: the bytes read before the block limit are kept', () => {
    // A file written in blocks of 100 bytes, as a program that flushes often writes it: about 1700 blocks, more than
    // the read takes, with the box in the first one.
    const text = Buffer.concat([Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 30 40\n'), Buffer.from('% filler line of the program\n'.repeat(6000))]);
    const flushed = flushedGzip(text, 100);
    const head = gunzipHead(flushed, 64 * 1024);
    assert.ok(head !== null && head.length > 0 && head.length < 64 * 1024, `${head?.length}`);
    assert.deepEqual(Buffer.from(head as Uint8Array), text.subarray(0, (head as Uint8Array).length), 'the start of the file');
    assert.deepEqual(figureSize('eps', flushed), { width: 30, height: 40 });
    assert.deepEqual(Buffer.from(gunzip(flushed, LIMIT).out), text, 'the whole file still reads');
  });

  it('a header file name or comment longer than 64 KB is refused at once', () => {
    const long = (flag: number) => u8([0x1f, 0x8b, 8, flag, 0, 0, 0, 0, 0, 3, ...Buffer.alloc(5 * MB, 0x41), 0, ...zlib.deflateRawSync(Buffer.from('x')), 0, 0, 0, 0, 0, 0, 0, 0]);
    for (const flag of [8, 16]) {
      const file = long(flag);
      const least = Math.min(...[0, 1, 2].map(() => timeOf(() => gunzipHead(file, 1024))));
      const reference = Math.min(...[0, 1, 2].map(() => timeOf(() => gunzipHead(good, 1024))));
      assert.equal(gunzipHead(file, 1024), null);
      assert.match(errorOf(() => gunzip(file, LIMIT)), /file name or comment longer than 64 KB/);
      assert.ok(withinClock(least, 5, reference, 50), clockMessage('a 5 MB header name', least, 5, reference, 50));
    }
    const fine = member(Buffer.from('ok'), { name: 'n'.repeat(60_000), comment: 'c'.repeat(60_000) });
    assert.equal(Buffer.from(gunzip(fine, LIMIT).out).toString(), 'ok', 'names up to 64 KB still read');
  });
});

describe('gzip: many members', () => {
  it('a file of many small members, as bgzip writes, is charged about its output', () => {
    const data = sample(8 * MB);
    const members: Uint8Array[] = [];
    for (let i = 0; i < data.length; i += 64 * 1024) members.push(u8(zlib.gzipSync(data.subarray(i, i + 64 * 1024))));
    const file = u8(Buffer.concat(members));
    assert.equal(members.length, 128);
    let charged = 0;
    const r = gunzip(file, { maxOutput: 50 * MB, charge: (b) => (charged += b) });
    assert.deepEqual(Buffer.from(r.out), data);
    // Each member's buffer, then the joined output: about twice the output, far below the 320 MB budget.
    assert.ok(charged <= 3 * data.length, `charged ${charged} bytes for ${data.length}`);
  });

  it('a hundred thousand empty members are read and charged little', () => {
    const empty = u8(zlib.gzipSync(Buffer.alloc(0)));
    const file = u8(Buffer.concat(Array.from({ length: 100_000 }, () => empty)));
    let charged = 0;
    assert.equal(gunzip(file, { maxOutput: 50 * MB, charge: (b) => (charged += b) }).out.length, 0);
    assert.ok(charged <= 100_000 * 256, `charged ${charged} bytes`);
  });
});

/** Writes bits LSB first, as DEFLATE reads them. */
class Bits {
  private bytes: number[] = [];
  private acc = 0;
  private n = 0;
  put(value: number, count: number): void {
    for (let i = 0; i < count; i++) {
      this.acc |= ((value >> i) & 1) << this.n;
      if (++this.n === 8) {
        this.bytes.push(this.acc);
        this.acc = 0;
        this.n = 0;
      }
    }
  }
  /** A Huffman code: its bits go most significant first. */
  code(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.put((value >> i) & 1, 1);
  }
  done(): number[] {
    return this.n > 0 ? [...this.bytes, this.acc] : this.bytes;
  }
}

/**
 * A gzip file of `count` dynamic blocks that each hold only the end-of-block code, given a 15-bit code (so each block
 * builds a table of 32 768 entries and makes no output), then an empty final stored block.
 */
function emptyBlocks(count: number): Uint8Array {
  const b = new Bits();
  // Code-length codes: 18 (a run of zeros) is "0", 0 is "10", 15 is "11".
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const clLength: Record<number, number> = { 18: 1, 0: 2, 15: 2 };
  for (let k = 0; k < count; k++) {
    b.put(0, 1); // not final
    b.put(2, 2); // dynamic
    b.put(0, 5); // 257 literal/length codes
    b.put(0, 5); // 1 distance code
    b.put(15, 4); // 19 code-length codes
    for (const sym of CL_ORDER) b.put(clLength[sym] ?? 0, 3);
    // 256 zero lengths (138 + 118), the end-of-block code 15 bits long, and one zero distance length.
    b.code(0, 1);
    b.put(127, 7);
    b.code(0, 1);
    b.put(107, 7);
    b.code(3, 2);
    b.code(2, 2);
    b.code(0, 15); // end of block
  }
  b.put(1, 1); // final
  b.put(0, 2); // stored
  const body = [...b.done(), 0, 0, 0xff, 0xff];
  return u8([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, ...body, 0, 0, 0, 0, 0, 0, 0, 0]);
}

/** A gzip file of `data` in stored blocks of `size` bytes each. */
function flushedGzip(data: Buffer, size: number): Uint8Array {
  const body: number[] = [];
  for (let i = 0; i < data.length; i += size) {
    const chunk = data.subarray(i, i + size);
    body.push(0, chunk.length & 255, chunk.length >> 8, ~chunk.length & 255, (~chunk.length >> 8) & 255, ...chunk);
  }
  body.push(1, 0, 0, 0xff, 0xff);
  return u8([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, ...body, ...le32(zlib.crc32(data)), ...le32(data.length)]);
}
