// Hostile input that once got past the limits: hangs inside one operator, composite glyph fan-out, memory the
// budget did not count, and numbers out of range reaching the display list.

import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import type { ConvertFailure, ConvertLimits, Figure } from '../../../../src/shared/figures/displayList';
import { makeTrueType, makeType1 } from './fontkit';
import { clockMessage, withinClock } from '../../../support/clock';
import { eps, figure } from './helpers';

const fast = (memoryMb = 64): ConvertLimits => ({ timeMs: 1000, memoryBytes: memoryMb << 20 });

function timed(body: string, limits: ConvertLimits): { r: Figure | ConvertFailure; ms: number } {
  const t0 = performance.now();
  const r = eps(body, '0 0 100 100', limits);
  return { r, ms: performance.now() - t0 };
}

/** Every number anywhere in the figure is finite. */
function assertFinite(f: Figure): void {
  const walk = (v: unknown, where: string): void => {
    if (typeof v === 'number') assert.ok(Number.isFinite(v), `${where} is ${v}`);
    else if (v instanceof Uint8Array) return;
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  };
  walk(f.ops, 'ops');
}

describe('EPS limits: no hang inside one operator', () => {
  it('arc and arcn with huge angles finish at once', () => {
    for (const body of ['0 0 moveto 50 50 10 1e20 0 arc stroke', '0 0 moveto 50 50 10 -1e20 0 arcn stroke']) {
      const { r, ms } = timed(body, fast());
      assert.ok(!('failed' in r), JSON.stringify(r));
      assert.ok(ms < 900, `${ms} ms`);
    }
  });

  it('an arc of very many turns is refused', () => {
    const { r, ms } = timed('0 0 moveto 50 50 10 0 1e20 arc stroke', fast());
    assert.ok('failed' in r);
    assert.match(r.message, /limitcheck/);
    assert.ok(ms < 900);
  });

  it('an LZW stream of 200,000 clear codes stays inside the time limit', () => {
    let bits = '';
    for (let i = 0; i < 200_000; i++) bits += '100000000';
    bits += '100000001';
    while (bits.length % 8) bits += '0';
    const bytes = Buffer.alloc(bits.length / 8);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(8 * i, 8 * i + 8), 2);
    const { r, ms } = timed(`<${bytes.toString('hex')}> /LZWDecode filter 10 string readstring pop pop`, fast());
    assert.ok(ms < 1500, `${ms} ms`);
    void r;
  });

  it('an Indexed image expanded pixel by pixel checks the clock', () => {
    const image = (n: number) =>
      `[/Indexed /DeviceRGB 1 <ff000000ff00>] setcolorspace << /ImageType 1 /Width ${n} /Height ${n} /BitsPerComponent 8 /Decode [0 255] /ImageMatrix [${n} 0 0 -${n} 0 ${n}] /DataSource <0001> >> image`;
    // The reference: a whole 2000 x 2000 image, a twelfth of the pixels, under the same load. Expanding all
    // 49 million pixels takes about 18 times as long; stopped by its 500 ms clock it takes about 5 times.
    const small = timed(image(2000), { timeMs: 60_000, memoryBytes: 512 << 20 });
    assert.ok(!('failed' in small.r), 'the reference image is drawn');
    const { r, ms } = timed(image(7000), { timeMs: 500, memoryBytes: 512 << 20 });
    assert.ok('failed' in r);
    assert.ok(withinClock(ms, 2500, small.ms, 10), clockMessage('a 7000 x 7000 Indexed image with a 500 ms limit', ms, 2500, small.ms, 10));
  });
});

describe('EPS limits: Type 42 composite fan-out', () => {
  it('nested composite glyphs stop at the segment cap with a warning, not a crash', () => {
    const glyphs: Parameters<typeof makeTrueType>[0] = [
      { advance: 500, contours: [] },
      {
        advance: 500,
        contours: [
          [
            [0, 0, true],
            [10, 0, true],
            [10, 10, true],
          ],
        ],
      },
    ];
    for (let level = 2; level <= 6; level++) {
      glyphs.push({ advance: 500, parts: Array.from({ length: 300 }, (_, i) => ({ glyph: level - 1, dx: i, dy: 0 })) });
    }
    const hex = Buffer.from(makeTrueType(glyphs, ['.notdef', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6'])).toString('hex');
    const body = `10 dict begin /FontName /Fan def /FontType 42 def /FontMatrix [1 0 0 1 0 0] def /PaintType 0 def /FontBBox [0 0 1 1] def
/Encoding StandardEncoding def /CharStrings 2 dict dup begin /.notdef 0 def /g6 6 def end def /sfnts [<${hex}00>] def
FontName currentdict end definefont 10 scalefont setfont 0 0 moveto /g6 glyphshow 0 0 1 1 rectfill`;
    const { r, ms } = timed(body, { timeMs: 5000, memoryBytes: 256 << 20 });
    assert.ok(!('failed' in r), JSON.stringify(r));
    assert.ok(r.warnings.some((w) => /outline segments/.test(w.message)));
    assert.ok(ms < 5000);
  });
});

describe('EPS limits: the memory budget counts it all', () => {
  it('global VM made inside save/restore stays charged', () => {
    const r = eps('true setglobal 1 1 200 { /i exch def save globaldict i 1000000 string put restore } for', '0 0 10 10', fast(64));
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });

  it('clip copies of a long path are charged', () => {
    const r = eps('0 0 moveto 1 1 400000 { dup 1000 mod lineto } for 300 { clip } repeat', '0 0 10 10', { timeMs: 20000, memoryBytes: 64 << 20 });
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });

  it('a JPEG is charged from its own size before it is decoded', () => {
    // SOI, then a frame header for 8000 x 8000 gray: the budget refuses it before any pixel is made.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x1f, 0x40, 0x1f, 0x40, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
    const r = eps(`/DeviceGray setcolorspace << /ImageType 1 /Width 1 /Height 1 /BitsPerComponent 8 /ImageMatrix [1 0 0 -1 0 1] /DataSource <${jpeg.toString('hex')}> /DCTDecode filter >> image`, '0 0 10 10', fast(32));
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });

  it('a decompression bomb is cut at the budget, not inflated first', () => {
    const z = zlib.deflateSync(Buffer.alloc(128 << 20)).toString('hex');
    const before = process.memoryUsage().arrayBuffers;
    const r = eps(`currentfile /ASCIIHexDecode filter /FlateDecode filter 10 string readstring\n${z}>\npop pop`, '0 0 10 10', { timeMs: 20000, memoryBytes: 16 << 20 });
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.ok('failed' in r);
    assert.match(r.message, /memory|limitcheck/);
    // The old order inflated all 128 MB before checking; now the output stops at what the budget has left.
    assert.ok(grown < 64 << 20, `array buffers grew by ${Math.round(grown / 1048576)} MB`);
  });

  it('a procedure of very many items is charged as it is scanned', () => {
    const r = eps(`{ ${'a '.repeat(600_000)}} pop`, '0 0 10 10', fast(16));
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });
});

describe('EPS limits: no Infinity or NaN in the display list', () => {
  it('an integer literal too large for a number is refused', () => {
    const r = eps(`0 0 moveto ${'9'.repeat(400)} 0 lineto stroke`);
    assert.ok('failed' in r);
    assert.match(r.message, /out of range/);
  });

  it('a quotient out of range is an error', () => {
    const r = eps('0 0 moveto 1e300 1e-300 div 0 lineto stroke');
    assert.ok('failed' in r);
    assert.match(r.message, /undefinedresult/);
  });

  it('a CTM out of range is an error', () => {
    const r = eps('1e200 1e200 scale 1e200 1e200 scale 0 0 1 1 rectfill');
    assert.ok('failed' in r);
    assert.match(r.message, /undefinedresult/);
  });

  it('a stroke whose width overflows is left out with a warning', () => {
    const f = figure('1e300 1e300 scale 1e300 setlinewidth 0 0 moveto 1e-300 0 lineto stroke 0 0 1e-300 1e-300 rectfill');
    assertFinite(f);
    assert.ok(f.warnings.some((w) => /out of range/.test(w.message)));
  });

  it('a Type 1 curve on a short stack gives finite numbers', () => {
    const font = makeType1('Short', { A: [0, 500, 'hsbw', 0, 0, 'rmoveto', 10, 20, 'rrcurveto', 5, 'vhcurveto', 7, 'hvcurveto', 'closepath', 'endchar'] });
    const f = figure(`${font}\n/Short findfont 10 scalefont setfont 0 0 moveto (A) show`);
    assertFinite(f);
    assert.equal(f.ops.length, 1);
  });

  it('the figures of the other tests are finite', () => {
    assertFinite(figure('0 0 moveto 50 50 10 0 270 arc closepath gsave 0.5 setgray fill grestore stroke'));
  });
});

describe('EPS limits: smaller fixes', () => {
  it('SubFileDecode finds an end string whose start repeats', () => {
    const f = figure('currentfile 0 (aab) /SubFileDecode filter 20 string readstring\nxaaab\npop length 2 eq { 0 0 1 1 rectfill } if');
    assert.equal(f.ops.length, 1);
  });

  it('a long Separation name is fine', () => {
    const r = eps(`[/Separation (${'x'.repeat(2_000_000)}) /DeviceGray {}] setcolorspace 1 setcolor 0 0 1 1 rectfill`);
    assert.ok(!('failed' in r), JSON.stringify('failed' in r ? r.message : ''));
  });

  it('a tiling cell with a long path is not copied many times', () => {
    const f = figure(
      '/pat << /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 1 1] /XStep 1 /YStep 1 /PaintProc { pop 0 0 moveto 1 1 20000 { 1000 div dup lineto } for fill } >> matrix makepattern def pat setpattern 0 0 100 100 rectfill',
    );
    assert.ok(f.warnings.some((w) => /too many tiles/.test(w.message)));
  });
});
