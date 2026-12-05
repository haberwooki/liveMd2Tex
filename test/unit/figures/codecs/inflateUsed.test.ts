// The inflate against Node's zlib: stored, fixed and dynamic Huffman blocks, the input it uses, caps and errors.

import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { inflate, inflateUsed } from '../../../../src/shared/figures/codecs/inflate';

function sample(n: number, seed: number): Buffer {
  const b = Buffer.alloc(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    // Runs and repeats, so every kind of block and long matches appear.
    b[i] = i % 97 < 40 ? (s >> 16) & 7 : i % 13;
  }
  return b;
}

describe('inflate: the input used, caps and the charge hook (as the EPS converter calls it)', () => {
  for (const [level, strategy] of [
    [0, zlib.constants.Z_DEFAULT_STRATEGY],
    [1, zlib.constants.Z_FIXED],
    [6, zlib.constants.Z_DEFAULT_STRATEGY],
    [9, zlib.constants.Z_HUFFMAN_ONLY],
    [9, zlib.constants.Z_RLE],
  ] as const) {
    it(`matches zlib at level ${level}, strategy ${strategy}`, () => {
      for (const n of [0, 1, 300, 70_000]) {
        const raw = sample(n, n + level);
        const z = zlib.deflateSync(raw, { level, strategy });
        const r = inflateUsed(new Uint8Array(z), 1 << 24);
        assert.deepEqual(Buffer.from(r.out), raw);
        assert.equal(r.used, z.length);
      }
    });
  }

  it('reports the bytes used when data follows the stream', () => {
    const z = zlib.deflateSync(Buffer.from('abcabcabc'));
    const r = inflateUsed(new Uint8Array(Buffer.concat([z, Buffer.from('tail')])), 100);
    assert.equal(Buffer.from(r.out).toString(), 'abcabcabc');
    assert.equal(r.used, z.length);
  });

  it('refuses more output than the cap, bad headers and cut data', () => {
    const z = new Uint8Array(zlib.deflateSync(Buffer.alloc(100_000)));
    assert.throws(() => inflate(z, 1000), /more than its expected size/);
    assert.throws(() => inflate(new Uint8Array([1, 2, 3]), 10), /not a zlib stream/);
    assert.throws(() => inflate(z.subarray(0, 8), 1 << 20), /cut short/);
  });

  it("charges each output buffer before it is made, so a bomb meets the caller's budget while it grows", () => {
    const z = new Uint8Array(zlib.deflateSync(Buffer.alloc(8 << 20)));
    const charged: number[] = [];
    const out = inflate(z, 64 << 20, false, undefined, (n) => charged.push(n));
    assert.equal(out.length, 8 << 20);
    assert.ok(charged.length > 3 && charged.reduce((a, b) => a + b, 0) >= out.length, JSON.stringify(charged));
    let left = 1 << 20;
    const budget = (n: number): void => {
      left -= n;
      if (left < 0) throw new Error('over budget');
    };
    assert.throws(() => inflate(z, 64 << 20, false, undefined, budget), /over budget/);
  });
});
