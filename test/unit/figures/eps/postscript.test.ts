// PostScript pages (.ps) and gzipped programs (.eps.gz, .ps.gz) through the EPS converter: the first page only, a
// note for a file of many pages, the same drawing from a gzipped file as from the plain one, and gzipped hostile
// input held to the source cap and the figure's time and memory.

import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { SOURCE_CAP_BYTES } from '../../../../src/shared/figureFiles';
import type { ConvertLimits } from '../../../../src/shared/figures/displayList';
import { convertEps } from '../../../../src/shared/figures/eps';
import { LIMITS, enc, opsOf } from './helpers';

const MB = 1 << 20;

/** A two-page PostScript file: page one a small blue box, page two a red box over everything. */
const TWO_PAGES = [
  '%!PS-Adobe-3.0',
  '%%BoundingBox: 0 0 150 90',
  '%%Pages: 2',
  '%%EndComments',
  '%%Page: 1 1',
  '0 0 1 setrgbcolor 10 10 130 70 rectfill',
  'showpage',
  '%%Page: 2 2',
  '1 0 0 setrgbcolor -500 -500 2000 2000 rectfill',
  'showpage',
  '%%EOF',
  '',
].join('\n');

const gz = (s: string | Buffer): Uint8Array => new Uint8Array(zlib.gzipSync(typeof s === 'string' ? Buffer.from(s, 'latin1') : s));

function ok(r: ReturnType<typeof convertEps>): Exclude<ReturnType<typeof convertEps>, { failed: true }> {
  if ('failed' in r) assert.fail(`conversion failed: ${r.message}`);
  return r;
}

describe('PostScript pages and gzipped programs', () => {
  it('a .ps file of two pages gives its first page, at its %%BoundingBox, with a note', () => {
    const f = ok(convertEps(enc(TWO_PAGES), LIMITS));
    assert.deepEqual(f.box, [0, 0, 150, 90]);
    const fills = opsOf(f, 'fill');
    assert.equal(fills.length, 1, JSON.stringify(fills));
    assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 1] } }, 'the blue box of page one');
    assert.ok(f.warnings.some((w) => /the file has 2 pages; the figure is the first/.test(w.message)), JSON.stringify(f.warnings));
  });

  it('%%Pages: (atend), as dvips writes it, is read from the trailer for the note', () => {
    const atend = TWO_PAGES.replace('%%Pages: 2', '%%Pages: (atend)').replace('%%EOF', '%%Trailer\n%%Pages: 2\n%%EOF');
    const f = ok(convertEps(enc(atend), LIMITS));
    assert.ok(f.warnings.some((w) => /the file has 2 pages; the figure is the first/.test(w.message)), JSON.stringify(f.warnings));
    const one = ok(convertEps(enc(atend.replace('%%Trailer\n%%Pages: 2', '%%Trailer\n%%Pages: 1')), LIMITS));
    assert.ok(!one.warnings.some((w) => /pages/.test(w.message)));
  });

  it('showpage ends the figure even inside a procedure, a save or a stopped context', () => {
    const body = '%!PS\n%%BoundingBox: 0 0 50 50\n/p { 0 0 10 10 rectfill showpage } def\nsave { p } stopped pop restore\n0 0 50 50 rectfill\n';
    const f = ok(convertEps(enc(body), LIMITS));
    assert.equal(opsOf(f, 'fill').length, 1);
  });

  it('a program redefining showpage keeps drawing, as its own definition says', () => {
    const body = '%!PS\n%%BoundingBox: 0 0 50 50\n/showpage {} def\n0 0 10 10 rectfill showpage 20 20 10 10 rectfill showpage\n';
    assert.equal(opsOf(ok(convertEps(enc(body), LIMITS)), 'fill').length, 2);
  });

  it('a .ps without %%BoundingBox gets a US Letter page with a note, as epstopdf leaves it to the default page', () => {
    const f = ok(convertEps(enc('%!PS\n0 0 10 10 rectfill showpage\n'), LIMITS));
    assert.deepEqual(f.box, [0, 0, 612, 792]);
    assert.ok(f.warnings.some((w) => /no usable %%BoundingBox/.test(w.message)));
  });

  it('a gzipped program gives the same figure as the plain one', () => {
    const eps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 20 30 220 130\n%%EndComments\n0 0.5 0 setrgbcolor 20 30 200 100 rectfill\n/Helvetica findfont 10 scalefont setfont 30 40 moveto (gz) show\nshowpage\n';
    const plain = ok(convertEps(enc(eps), LIMITS));
    const zipped = ok(convertEps(gz(eps), LIMITS));
    assert.deepEqual(zipped, plain);
    assert.deepEqual(ok(convertEps(gz(TWO_PAGES), LIMITS)), ok(convertEps(enc(TWO_PAGES), LIMITS)));
  });

  it('a gzipped file with bytes after its data notes them; a damaged one fails plainly', () => {
    const eps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 10 10\n0 0 10 10 rectfill\n';
    const tail = ok(convertEps(new Uint8Array([...gz(eps), 0x41]), LIMITS));
    assert.ok(tail.warnings.some((w) => /1 bytes after its compressed data/.test(w.message)));
    const bad = gz(eps);
    bad[bad.length - 6] ^= 0xff;
    const r = convertEps(bad, LIMITS);
    assert.ok('failed' in r && /CRC-32 does not match/.test(r.message), JSON.stringify(r));
  });
});

describe('gzipped programs: limits', () => {
  it('a file that inflates past the EPS source cap stops at the cap, early', () => {
    // A comment line of zeros far longer than the cap, in a few hundred KB.
    const head = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 10 10\n%');
    const bomb = gz(Buffer.concat([head, Buffer.alloc(SOURCE_CAP_BYTES.eps + MB, 0x30)]));
    assert.ok(bomb.length < 400_000, `${bomb.length}`);
    const t0 = performance.now();
    const r = convertEps(bomb, LIMITS);
    const ms = performance.now() - t0;
    assert.ok('failed' in r, 'it failed');
    assert.match(r.message, /inflates to more than 50 MB, the most this extension reads/);
    assert.ok(ms < 3000, `${ms} ms`);
  });

  it("inflating counts against the figure's memory and time", () => {
    const big = gz(Buffer.concat([Buffer.from('%!PS\n%%BoundingBox: 0 0 10 10\n%'), Buffer.alloc(20 * MB, 0x30)]));
    const small: ConvertLimits = { timeMs: 10_000, memoryBytes: 4 * MB };
    const m = convertEps(big, small);
    assert.ok('failed' in m && /more memory than the converter's limit/.test(m.message), JSON.stringify(m));
    const hurried: ConvertLimits = { timeMs: 0.001, memoryBytes: 256 * MB };
    const t = convertEps(big, hurried);
    assert.ok('failed' in t && /took longer than the converter allows/.test(t.message), JSON.stringify(t));
  });
});
