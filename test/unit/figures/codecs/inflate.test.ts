// The figure converters' own inflate and base64 decoder (src/shared/figures/codecs/inflate.ts), checked against Node's
// zlib and Buffer on stored, fixed-Huffman and dynamic-Huffman streams, and on broken and oversized input.

import * as assert from 'node:assert/strict';
import { constants, deflateRawSync, deflateSync } from 'node:zlib';
import { InputError } from '../../../../src/shared/figures/codecs/errors';
import { decodeBase64, inflate, inflateUsed } from '../../../../src/shared/figures/codecs/inflate';

function sample(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    // Mostly text-like runs with some noise, so every block kind and long matches occur.
    out[i] = i % 97 < 60 ? 97 + ((i / 7) | 0) % 26 : s & 255;
  }
  return out;
}

describe('figure converters: inflate and base64', () => {
  it('inflates what zlib deflates, at every level and strategy', () => {
    for (const n of [0, 1, 100, 70_000, 300_000]) {
      const data = sample(n, n + 1);
      for (const level of [0, 1, 6, 9]) {
        for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FIXED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE]) {
          const z = deflateSync(data, { level, strategy });
          assert.deepEqual(inflate(new Uint8Array(z), n + 10), data, `n=${n} level=${level} strategy=${strategy}`);
        }
      }
      assert.deepEqual(inflate(new Uint8Array(deflateRawSync(data)), n + 10, true), data, `raw n=${n}`);
    }
  });

  it('stops at the output cap, so a small stream cannot inflate into a large one', () => {
    const bomb = deflateSync(new Uint8Array(10_000_000));
    assert.ok(bomb.length < 20_000);
    assert.throws(() => inflate(new Uint8Array(bomb), 1_000_000), (e: unknown) => e instanceof InputError && /more than its expected size/.test(e.message));
  });

  it('calls the time check once a block, so streams of many tiny blocks stay under the time limit', () => {
    // 5000 stored blocks of one byte each, built by hand (raw DEFLATE).
    const parts: number[] = [];
    for (let i = 0; i < 5000; i++) parts.push(i === 4999 ? 1 : 0, 1, 0, 0xfe, 0xff, i & 255);
    let ticks = 0;
    const out = inflate(new Uint8Array(parts), 10_000, true, () => ticks++);
    assert.equal(out.length, 5000);
    assert.ok(ticks >= 5000, `${ticks}`);
  });

  it('refuses broken streams with a message, never an exception of another kind', () => {
    const good = new Uint8Array(deflateSync(sample(5000, 3)));
    const cases: Uint8Array[] = [new Uint8Array([0x78]), new Uint8Array([0x79, 0x9c, 0, 0]), good.slice(0, good.length >> 1), new Uint8Array([0x78, 0x9c, 0xff, 0xff, 0xff])];
    let seed = 7;
    for (let k = 0; k < 200; k++) {
      const b = good.slice();
      for (let e = 0; e < 3; e++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        b[2 + (seed % (b.length - 2))] ^= 1 << (seed % 8);
      }
      cases.push(b);
    }
    for (const c of cases) {
      try {
        inflate(c, 1_000_000);
      } catch (e) {
        assert.ok(e instanceof InputError, String(e));
      }
    }
    assert.throws(() => inflate(new Uint8Array([0x78, 0xbb, 0, 0, 0, 0]), 10), /preset dictionary|not a zlib stream/);
  });

  it('decodes base64 as Buffer does, with white space, without padding and in the URL-safe alphabet', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100, 1001]) {
      const data = sample(n, n);
      const b64 = Buffer.from(data).toString('base64');
      assert.deepEqual(decodeBase64(b64), data);
      assert.deepEqual(decodeBase64(b64.replace(/=+$/, '')), data);
      assert.deepEqual(decodeBase64(b64.replace(/(.{10})/g, '$1\n ')), data);
      assert.deepEqual(decodeBase64(Buffer.from(data).toString('base64url')), data);
    }
    assert.equal(decodeBase64('ab$c'), undefined);
  });

  it('says how many input bytes a stream used, its checksum included, so data after it stays unread', () => {
    const body = sample(5000, 3);
    const z = new Uint8Array(deflateSync(body));
    const tail = new Uint8Array([37, 37, 69, 79, 70]); // "%%EOF" after the stream
    const both = new Uint8Array(z.length + tail.length);
    both.set(z);
    both.set(tail, z.length);
    const r = inflateUsed(both, 1 << 20);
    assert.ok(Buffer.from(r.out).equals(Buffer.from(body)));
    assert.equal(r.used, z.length);
    const raw = new Uint8Array(deflateRawSync(body));
    assert.equal(inflateUsed(raw, 1 << 20, true).used, raw.length);
  });
});
