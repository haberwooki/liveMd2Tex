// The EPS header: page box from %%BoundingBox / %%HiResBoundingBox, "(atend)", and the DOS binary header.

import * as assert from 'node:assert/strict';
import { pageBox, readHeader, stripBinaryHeader } from '../../../../src/shared/figures/eps/dsc';
import { convertEps, epsConverter } from '../../../../src/shared/figures/eps/index';
import { writeFigurePdf } from '../../../../src/shared/figures/pdfWriter';
import { pageOf, readPdf } from '../../../support/pdfStructure';

const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const LIMITS = { timeMs: 5000, memoryBytes: 64 * 1024 * 1024 };

function dosWrap(ps: Uint8Array, preview: Uint8Array): Uint8Array {
  const out = new Uint8Array(30 + ps.length + preview.length);
  const dv = new DataView(out.buffer);
  out.set([0xc5, 0xd0, 0xd3, 0xc6]);
  dv.setUint32(4, 30, true);
  dv.setUint32(8, ps.length, true);
  dv.setUint32(12, 0, true);
  dv.setUint32(16, 0, true);
  dv.setUint32(20, 30 + ps.length, true);
  dv.setUint32(24, preview.length, true);
  dv.setUint16(28, 0xffff, true);
  out.set(ps, 30);
  out.set(preview, 30 + ps.length);
  return out;
}

describe('EPS header (DSC)', () => {
  it('reads %%BoundingBox and %%HiResBoundingBox', () => {
    const h = readHeader(enc('%!PS-Adobe-3.0 EPSF-3.0\n%%Creator: test\n%%BoundingBox: 10 20 110 220\n%%HiResBoundingBox: 10.5 20.25 109.75 219.5\n%%EndComments\n'));
    assert.ok(!('error' in h));
    assert.deepEqual(h.box, [10, 20, 110, 220]);
    assert.deepEqual(h.hiResBox, [10.5, 20.25, 109.75, 219.5]);
    assert.equal(h.creator, 'test');
    assert.deepEqual(pageBox(h), [10, 20, 110, 220]);
    assert.deepEqual(pageBox(h, true), [10.5, 20.25, 109.75, 219.5]);
  });

  it('follows (atend) to the trailer, last comment wins', () => {
    const h = readHeader(enc('%!PS-Adobe-3.0 EPSF-3.0\r%%BoundingBox: (atend)\r%%EndComments\r0 0 moveto\r%%Trailer\r%%BoundingBox: 1 2 3 4\r%%BoundingBox: 5 6 70 80\r%%EOF\r'));
    assert.ok(!('error' in h));
    assert.deepEqual(h.box, [5, 6, 70, 80]);
  });

  it('stops at the first non-comment line, so a box in the body is not the header box', () => {
    const h = readHeader(enc('%!PS-Adobe-3.0 EPSF-3.0\nnewpath\n%%BoundingBox: 0 0 5 5\n'));
    assert.ok(!('error' in h));
    assert.equal(h.box, undefined);
  });

  it('refuses an empty or inverted box', () => {
    const h = readHeader(enc('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 10 10 10 50\n'));
    assert.ok(!('error' in h));
    assert.equal(pageBox(h), undefined);
  });

  it('strips the DOS binary header and its preview', () => {
    const ps = enc('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 50 40\n%%EndComments\n');
    const wrapped = dosWrap(ps, new Uint8Array([0x49, 0x49, 42, 0, 1, 2, 3]));
    const s = stripBinaryHeader(wrapped);
    assert.ok(s);
    assert.deepEqual([...s.ps], [...ps]);
    assert.equal(s.preview, true);
    const fig = convertEps(wrapped, LIMITS);
    assert.ok(!('failed' in fig));
    assert.deepEqual(fig.box, [0, 0, 50, 40]);
    assert.deepEqual(fig.warnings, []);
  });

  it('fails on a broken binary header', () => {
    const bad = new Uint8Array(40);
    bad.set([0xc5, 0xd0, 0xd3, 0xc6]);
    new DataView(bad.buffer).setUint32(4, 1000, true);
    const r = epsConverter.convert(bad, LIMITS);
    assert.ok('failed' in r);
  });

  it('falls back to a Letter page with a warning when there is no box', () => {
    const fig = convertEps(enc('%!PS-Adobe-3.0 EPSF-3.0\n'), LIMITS);
    assert.ok(!('failed' in fig));
    assert.deepEqual(fig.box, [0, 0, 612, 792]);
    assert.equal(fig.warnings.length, 1);
  });

  it('is the eps converter', () => {
    assert.equal(epsConverter.kind, 'eps');
  });

  it('the page starts at 0 0, as epstopdf writes it: a box at 100 200 gives a 200 x 50 media box and the drawing moved with it', () => {
    const fig = convertEps(enc('%!PS-Adobe-3.0 EPSF-3.0 %%BoundingBox: 100 200 300 250'.replace(' %%', String.fromCharCode(10) + '%%') + String.fromCharCode(10) + '100 200 200 50 rectfill' + String.fromCharCode(10)), LIMITS);
    assert.ok(!('failed' in fig), JSON.stringify(fig));
    assert.deepEqual(fig.box, [0, 0, 200, 50]);
    const page = pageOf(readPdf(writeFigurePdf(fig)));
    assert.deepEqual(page.mediaBox, [0, 0, 200, 50]);
    // The fill at 100 200 under a move of -100 -200: drawn at 0 0.
    assert.match(page.content, /1 0 0 1 -100 -200 cm[\s\S]*100 200 m/);
    // A box at 0 0 is left as it is, with no extra move.
    const zero = convertEps(enc('%!PS-Adobe-3.0 EPSF-3.0' + String.fromCharCode(10) + '%%BoundingBox: 0 0 200 50' + String.fromCharCode(10) + '0 0 200 50 rectfill' + String.fromCharCode(10)), LIMITS);
    assert.ok(!('failed' in zero));
    assert.equal(zero.ops.filter((o) => o.op === 'transform').length, 0);
  });
});
