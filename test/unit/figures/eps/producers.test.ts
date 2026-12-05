// Whole EPS files in the style of the common producers (test/fixtures/figures/eps): each converts, draws what it
// should, and gives the same figure every time.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ConvertLimits, Figure } from '../../../../src/shared/figures/displayList';
import { convertEps } from '../../../../src/shared/figures/eps/index';
import { box, makeType1, toPfb } from './fontkit';
import { opsOf } from './helpers';

const FIX = path.resolve(__dirname, '../../../../../test/fixtures/figures/eps');

// A stand-in for TeX Gyre Heros with the glyphs the fixtures use.
const HEROS = toPfb(
  makeType1('TeXGyreHeros-Regular', {
    A: box(667, 20, 600),
    B: box(667, 60, 600),
    Eacute: box(667, 60, 500),
    space: [0, 278, 'hsbw', 'endchar'],
  }),
);
const LIMITS: ConvertLimits = { timeMs: 10_000, memoryBytes: 256 << 20, fonts: new Map([['qhvr.pfb', HEROS]]) };

function convert(name: string): Figure {
  const r = convertEps(new Uint8Array(fs.readFileSync(path.join(FIX, name))), LIMITS);
  if ('failed' in r) throw new Error(`${name}: ${r.message} (line ${r.line})`);
  return r;
}

const balanced = (f: Figure): void => {
  let depth = 0;
  for (const o of f.ops) {
    if (o.op === 'save') depth++;
    if (o.op === 'restore') depth--;
    assert.ok(depth >= 0, 'restore without save');
  }
  assert.equal(depth, 0, 'every save is restored');
};

describe('EPS files in the style of common producers', () => {
  it('matplotlib style: clip box, line plot, hex colour image read by a procedure, Type 3 text', () => {
    const f = convert('matplotlib-style.eps');
    assert.deepEqual(f.box, [0, 0, 216, 144]);
    assert.ok(opsOf(f, 'clip').length >= 2);
    const strokes = opsOf(f, 'stroke');
    assert.ok(strokes.some((s) => s.path.length === 6 && s.style.width === 1.5 && s.style.cap === 2));
    const img = opsOf(f, 'image')[0].image;
    assert.equal(img.space, 'rgb');
    assert.deepEqual([...img.data.subarray(0, 6)], [255, 0, 0, 255, 255, 0]);
    // "01" in the Type 3 font: two glyph fills.
    assert.ok(opsOf(f, 'fill').length >= 3);
    assert.deepEqual(f.warnings, []);
    balanced(f);
  });

  it('gnuplot style: short procedures, computed dashes, point symbols, a reencoded font, text placed by its width', () => {
    const f = convert('gnuplot-style.eps');
    assert.deepEqual(f.box, [0, 0, 360, 252], "the page starts at 0 0, as epstopdf writes it");
    const strokes = opsOf(f, 'stroke');
    assert.ok(strokes.some((s) => s.style.dash.length === 2), 'T1 is dashed');
    assert.ok(strokes.some((s) => s.paint.kind === 'color' && s.paint.color.space === 'rgb' && s.paint.color.v[0] === 1));
    // Text: "AB" right-aligned, "B" centred, Eacute + A from the reencoded font.
    const text = opsOf(f, 'fill').filter((o) => o.path.length >= 5);
    assert.ok(text.length >= 3, `${text.length} text fills`);
    // rpieces right-aligns: the "AB" ends at x = 50 + 602 * 0.05.
    const ab = text[0].path.flatMap((s) => (s.op === 'Z' ? [] : [s.x]));
    assert.ok(Math.abs(Math.max(...ab) - (50 + 602 * 0.05 - (667 - 660) * 0.007)) < 0.2, String(Math.max(...ab)));
    assert.deepEqual(f.warnings, []);
    balanced(f);
  });

  it('R style: one-letter procedures, a CIE colour space, clip regions, rotated text in ISO Latin-1 fonts', () => {
    const f = convert('r-style.eps');
    assert.ok(opsOf(f, 'fill').some((o) => o.rule === 'evenodd'));
    assert.ok(opsOf(f, 'fill').some((o) => o.paint.kind === 'color' && o.paint.color.space === 'rgb' && o.paint.color.v[0] === 1 && o.paint.color.v[1] === 0));
    assert.ok(f.warnings.some((w) => /CIE/.test(w.message)));
    assert.ok(f.warnings.some((w) => /Helvetica-Bold/.test(w.message)), 'bold drawn with the regular face');
    assert.ok(f.warnings.every((w) => w.line === undefined || w.line < 120), JSON.stringify(f.warnings));
    balanced(f);
  });

  it('Cairo style: PDF-like operator names, eofill, a masked image from ASCII85+Flate, Type 42 text, dashes', () => {
    const f = convert('cairo-style.eps');
    assert.ok(opsOf(f, 'fill').some((o) => o.rule === 'evenodd'));
    const img = opsOf(f, 'image')[0].image;
    assert.deepEqual([...img.data], [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    assert.deepEqual([...(img.alpha as Uint8Array)], [255, 0, 255, 255]);
    const glyph = opsOf(f, 'fill').find((o) => o.path.length === 9);
    assert.ok(glyph, 'the Type 42 glyph');
    assert.ok(opsOf(f, 'stroke').some((s) => s.style.dash.join() === '4,2' && s.style.cap === 1));
    assert.deepEqual(f.warnings, []);
    balanced(f);
  });

  it('dvips style: a 600 dpi coordinate system, bitmap Type 3 glyphs by imagemask, a rule, save/restore around the page', () => {
    const f = convert('dvips-style.eps');
    const imgs = opsOf(f, 'image');
    assert.equal(imgs.length, 3, 'three glyphs');
    assert.ok(imgs.every((o) => o.image.stencil && o.image.bitsPerComponent === 1));
    // The page starts at 0 0: the first transform moves the box (148 659 196 672) there.
    assert.deepEqual(f.box, [0, 0, 48, 13]);
    const [first, ...t] = opsOf(f, 'transform');
    assert.deepEqual(first.m, [1, 0, 0, 1, -148, -659]);
    // Every glyph lands inside the bounding box (in the program's own space, under that move).
    for (const m of t) {
      assert.ok(m.m[4] >= 147 && m.m[4] <= 197 && m.m[5] >= 658 && m.m[5] <= 673, JSON.stringify(m.m));
    }
    assert.equal(opsOf(f, 'fill').length, 1, 'the fraction rule');
    assert.deepEqual(f.warnings, []);
    balanced(f);
  });

  it('each file converts the same way twice', () => {
    for (const name of ['matplotlib-style.eps', 'gnuplot-style.eps', 'r-style.eps', 'cairo-style.eps', 'dvips-style.eps']) {
      assert.deepEqual(convert(name), convert(name), name);
    }
  });
});
