// Where a JPEG stream ends (src/shared/figures/codecs/jpeg.ts, jpegEnd): what a DCTDecode filter on a PostScript
// program uses to go on after binary JPEG data. Built from the JPEG fixtures, so each case is exact.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { jpegEnd } from '../../../../src/shared/figures/codecs/jpeg';

const FIX = path.resolve(__dirname, '../../../../../test/fixtures/figures');
const read = (rel: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(FIX, rel)));
const cat = (...parts: (Uint8Array | number[])[]): Uint8Array => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));
/** A marker segment: FF, the marker, a two-byte length (counting itself) and the payload. */
const segment = (marker: number, payload: Uint8Array | number[]): Uint8Array => {
  const n = payload.length + 2;
  return cat([0xff, marker, n >> 8, n & 255], payload);
};

describe('jpegEnd: where a JPEG stream ends', () => {
  const gray = read('eps/gray.jpg');

  it('is the byte after EOI for a plain file, and for one with restart markers', () => {
    assert.equal(jpegEnd(gray), gray.length);
    const restart = read('svg/jpeg/restart.jpg');
    assert.ok(Buffer.from(restart).includes(Buffer.from([0xff, 0xd0])), 'the fixture has restart markers');
    assert.equal(jpegEnd(restart), restart.length);
  });

  it('skips a whole JPEG inside an APP1 segment and an FF D9 inside a comment', () => {
    const withApp = cat(gray.subarray(0, 2), segment(0xe1, gray), gray.subarray(2));
    assert.equal(jpegEnd(withApp), withApp.length);
    const withCom = cat(gray.subarray(0, 2), segment(0xfe, [0x41, 0xff, 0xd9, 0x42]), gray.subarray(2));
    assert.equal(jpegEnd(withCom), withCom.length);
  });

  it('takes fill bytes before EOI, and stops at the first EOI though later bytes hold another', () => {
    const body = gray.subarray(0, gray.length - 2);
    const filled = cat(body, [0xff, 0xff, 0xff, 0xd9]);
    assert.equal(jpegEnd(filled), filled.length);
    const after = cat(gray, [0x0a, 0x25, 0xff, 0xd9, 0x0a]);
    assert.equal(jpegEnd(after), gray.length);
  });

  it('is null for a file with no EOI, and for bytes that are not a JPEG', () => {
    assert.equal(jpegEnd(gray.subarray(0, gray.length - 2)), null);
    assert.equal(jpegEnd(new Uint8Array([1, 2, 3])), null);
  });
});
