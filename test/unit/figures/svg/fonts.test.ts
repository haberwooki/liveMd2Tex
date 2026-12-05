// Text drawn as outlines: the Type 1 reader (fonts/type1.ts), the OpenType reader (fonts/sfnt.ts, TrueType and
// CFF outlines), the font choice (fonts/outliner.ts) and text layout in the renderer, on tiny fonts the tests
// build (fontKit.ts).

import * as assert from 'node:assert/strict';
import type { Segment } from '../../../../src/shared/figures/displayList';
import { FontError } from '../../../../src/shared/figures/svg/fonts/font';
import { fontOutliner } from '../../../../src/shared/figures/svg/fonts/outliner';
import { readSfnt } from '../../../../src/shared/figures/svg/fonts/sfnt';
import { readType1 } from '../../../../src/shared/figures/svg/fonts/type1';
import { initialStyle, type ComputedStyle } from '../../../../src/shared/figures/svg/style';
import { makeCffOtf, makeFanoutTtf, makePfa, makePfb, makeTtf, t1cs, t2cs, type Type1Spec } from './fontKit';
import { convert, ofKind, painted, pathText, pt, svg } from './svgTestKit';

const SERIF: Type1Spec = {
  family: 'Test Serif',
  fontName: 'TestSerif-Regular',
  weight: 'Regular',
  subrs: [
    // 0-2: the usual flex and hint-replacement helpers (bodies unused here), 3: a square.
    t1cs('return'),
    t1cs('return'),
    t1cs('return'),
    t1cs(300, 0, 'rlineto', 0, 300, 'rlineto', -300, 0, 'rlineto', 'closepath', 'return'),
  ],
  glyphs: {
    '.notdef': t1cs(0, 500, 'hsbw', 'endchar'),
    space: t1cs(0, 250, 'hsbw', 'endchar'),
    // A triangle; the width comes from a division (1200 / 2).
    A: t1cs(0, 1200, 2, 'div', 'hsbw', 100, 0, 'rmoveto', 400, 0, 'rlineto', -200, 700, 'rlineto', 'closepath', 'endchar'),
    // A square from a subroutine, after hint replacement (othersubr 3 calls subr 1).
    B: t1cs(50, 500, 'hsbw', 1, 1, 3, 'callothersubr', 'pop', 'callsubr', 100, 0, 'rmoveto', 3, 'callsubr', 'endchar'),
    // Flex: a reference point and six points become two curves.
    C: t1cs(
      0, 500, 'hsbw', 100, 100, 'rmoveto',
      0, 1, 'callothersubr',
      50, 0, 'rmoveto', 0, 2, 'callothersubr',
      50, 50, 'rmoveto', 0, 2, 'callothersubr',
      50, 0, 'rmoveto', 0, 2, 'callothersubr',
      50, -50, 'rmoveto', 0, 2, 'callothersubr',
      50, -50, 'rmoveto', 0, 2, 'callothersubr',
      50, 0, 'rmoveto', 0, 2, 'callothersubr',
      50, 50, 'rmoveto', 0, 2, 'callothersubr',
      50, 450, 100, 3, 0, 'callothersubr', 'pop', 'pop', 'setcurrentpoint',
      0, -100, 'rlineto', 'closepath', 'endchar',
    ),
    acute: t1cs(0, 300, 'hsbw', 100, 800, 'rmoveto', 100, 100, 'rlineto', -50, 0, 'rlineto', 'closepath', 'endchar'),
    // seac: A with the acute moved by adx - asb = 150.
    Aacute: t1cs(0, 600, 'hsbw', 0, 150, 0, 65, 194, 'seac'),
    // The other curve and line forms.
    D: t1cs(0, 500, 'hsbw', 10, 'hmoveto', 20, 'vmoveto', 100, 'hlineto', 100, 'vlineto', 10, 20, 30, 40, 'vhcurveto', 10, 20, 30, 40, 'hvcurveto', 1, 2, 3, 4, 5, 6, 'rrcurveto', 'endchar'),
  },
};

function text(p: Segment[]): string {
  return pathText(p, 3);
}

const style = (over: Partial<ComputedStyle>): ComputedStyle => ({ ...initialStyle(), ...over });

describe('SVG text as outlines', () => {
  describe('Type 1 fonts', () => {
    for (const [kind, make] of [
      ['.pfb', makePfb],
      ['.pfa', makePfa],
    ] as const) {
      it(`reads a ${kind} font: names, weight, encryption, Subrs and CharStrings`, () => {
        const f = readType1(make(SERIF));
        assert.equal(f.family, 'Test Serif');
        assert.equal(f.postscriptName, 'TestSerif-Regular');
        assert.equal(f.weight, 400);
        assert.equal(f.italic, false);
        assert.equal(f.unitsPerEm, 1000);
        const a = f.glyph(65);
        assert.ok(a);
        assert.equal(a.advance, 600);
        assert.equal(text(a.path), 'M 100 0 L 500 0 L 300 700 Z');
      });
    }

    it('calls subroutines, including through hint replacement', () => {
      const b = readType1(makePfb(SERIF)).glyph(66);
      assert.equal(text(b?.path ?? []), 'M 150 0 L 450 0 L 450 300 L 150 300 Z');
    });

    it('draws flex as two curves', () => {
      const c = readType1(makePfb(SERIF)).glyph(67);
      assert.equal(text(c?.path ?? []), 'M 100 100 C 200 150 250 150 300 100 C 350 50 400 50 450 100 L 450 0 Z');
    });

    it('builds seac accented characters from StandardEncoding glyphs', () => {
      const g = readType1(makePfb(SERIF)).glyph(0xc1);
      assert.equal(text(g?.path ?? []), 'M 100 0 L 500 0 L 300 700 Z M 250 800 L 350 900 L 300 900 Z');
      assert.equal(g?.advance, 600);
    });

    it('reads the other moveto, lineto and curveto forms', () => {
      const d = readType1(makePfb(SERIF)).glyph(68);
      assert.equal(text(d?.path ?? []), 'M 10 20 L 110 20 L 110 120 C 110 130 130 160 170 160 C 180 160 200 190 200 230 C 201 232 204 236 209 242 Z');
    });

    it('finds glyphs by Unicode through glyph names, and a space with no outline', () => {
      const f = readType1(makePfb(SERIF));
      assert.deepEqual(f.glyph(32), { path: [], advance: 250 });
      assert.equal(f.glyph(0x4e00), undefined);
    });

    it('uses a font\'s own encoding for characters with no standard name (symbol fonts)', () => {
      const f = readType1(makePfb({ ...SERIF, encoding: { 97: 'alpha1' }, glyphs: { alpha1: t1cs(0, 700, 'hsbw', 'endchar') } }));
      assert.equal(f.glyph(97)?.advance, 700);
    });

    it('reads italic and weight from the font info', () => {
      const f = readType1(makePfb({ ...SERIF, weight: 'Bold', italicAngle: -12, fontName: 'TestSerif-BoldItalic' }));
      assert.equal(f.weight, 700);
      assert.equal(f.italic, true);
    });

    it('refuses a .pfb segment with a negative or oversized length instead of looping', () => {
      for (const len of [[0xfa, 0xff, 0xff, 0xff], [0xff, 0xff, 0xff, 0x7f]]) {
        const bad = new Uint8Array([0x80, 0x01, ...len, 0x25, 0x21]);
        assert.throws(() => readType1(bad), FontError);
      }
    });

    it('refuses a charstring that ends inside a number', () => {
      const cut = readType1(makePfb({ ...SERIF, glyphs: { A: [...t1cs(0, 500, 'hsbw'), 250] } }));
      assert.throws(() => cut.glyph(65), /ends inside a number/);
    });

    it('refuses what is not a Type 1 font, and bounds runaway charstrings', () => {
      assert.throws(() => readType1(new TextEncoder().encode('%!PS-AdobeFont-1.0 nothing')), FontError);
      const loop = readType1(makePfb({ ...SERIF, subrs: [t1cs(0, 'callsubr', 'return')], glyphs: { A: t1cs(0, 500, 'hsbw', 0, 'callsubr', 'endchar') } }));
      assert.throws(() => loop.glyph(65), FontError);
    });
  });

  describe('OpenType fonts', () => {
    it('reads TrueType outlines: on-curve, all off-curve, and composite glyphs', () => {
      const f = readSfnt(makeTtf());
      assert.equal(f.family, 'Test Sans');
      assert.equal(f.weight, 400);
      assert.equal(f.unitsPerEm, 1000);
      assert.equal(text(f.glyph(65)?.path ?? []), 'M 100 0 L 900 0 L 900 800 L 100 800 Z');
      const o = f.glyph(79);
      assert.equal(o?.advance, 1000);
      // Four off-curve points: four quadratic arcs through their midpoints, as cubics.
      assert.equal(o?.path.filter((s) => s.op === 'C').length, 4);
      assert.equal(text(o?.path.slice(0, 1) ?? []), 'M 750 250');
      const c = f.glyph(67);
      assert.equal(c?.advance, 1500);
      const ms = (c?.path ?? []).filter((s) => s.op === 'M').map((s) => text([s]));
      assert.deepEqual(ms, ['M 100 0', 'M 1375 225'], 'the second part at half size, moved by (1000, 100)');
      assert.equal(f.glyph(0x263a), undefined);
    });

    it('reads CFF outlines: widths, line alternation, local and global subroutines, hint masks, flex', () => {
      const glyphs = [
        t2cs('endchar'),
        // A: a width, then rmoveto and alternating lines.
        t2cs(500, 100, 0, 'rmoveto', 400, 300, -400, 'hlineto', 'endchar'),
        // B: hints, a hint mask (1 byte for 4 stems), a local and a global subroutine.
        t2cs(0, 10, 20, 10, 'hstemhm', 0, 10, 20, 10, 'vstemhm', 'hintmask', [0xf0], 50, 50, 'rmoveto', -107, 'callsubr', -107, 'callgsubr', 'endchar'),
        // C: flex, then hhcurveto with a first dy.
        t2cs(0, 0, 'rmoveto', 10, 20, 30, 0, 40, -20, 10, -20, 30, 0, 40, 20, 50, 'flex', 5, 10, 20, 30, 40, 'hhcurveto', 'endchar'),
      ];
      const f = readSfnt(makeCffOtf(glyphs, [t2cs(100, 0, 'rlineto', 'return')], [t2cs(0, 100, 'rlineto', 'return')], [500, 600, 700, 800], [[65, 1], [66, 2], [67, 3]]));
      assert.equal(f.family, 'Test CFF');
      assert.equal(f.weight, 700);
      assert.equal(f.italic, true);
      assert.equal(text(f.glyph(65)?.path ?? []), 'M 100 0 L 500 0 L 500 300 L 100 300 Z');
      assert.equal(f.glyph(65)?.advance, 600, 'advances come from hmtx');
      assert.equal(text(f.glyph(66)?.path ?? []), 'M 50 50 L 50 150 L 150 150 Z');
      assert.equal(text(f.glyph(67)?.path ?? []), 'M 0 0 C 10 20 40 20 80 0 C 90 -20 120 -20 160 0 C 170 5 190 35 230 35 Z');
    });

    it('counts the parts of composite glyphs across levels, so fan-out cannot explode', () => {
      const t = Date.now();
      assert.throws(() => readSfnt(makeFanoutTtf()).glyph(65), (e: unknown) => e instanceof FontError && /more than 1000 parts/.test(e.message));
      assert.ok(Date.now() - t < 2000);
    });

    it('refuses damaged and unsupported files with a FontError', () => {
      const ttf = makeTtf();
      assert.throws(() => readSfnt(ttf.slice(0, 40)), FontError);
      const cff2 = makeTtf().slice();
      // Rename glyf to CFF2 and drop nothing else: a font with CFF2 outlines only.
      const s = Buffer.from(cff2).toString('latin1').replace('glyf', 'CFF2');
      assert.throws(() => readSfnt(new Uint8Array(Buffer.from(s, 'latin1'))), /CFF2/);
    });
  });

  describe('choosing a font', () => {
    const fonts = new Map<string, Uint8Array>([
      ['serif.pfb', makePfb(SERIF)],
      ['serif-bi.pfb', makePfb({ ...SERIF, weight: 'Bold', italicAngle: -10, fontName: 'TestSerif-BoldItalic', glyphs: { A: t1cs(0, 900, 'hsbw', 'endchar') } })],
      ['sans.ttf', makeTtf()],
    ]);

    it('matches family names, then kinds, then falls back to sans-serif with a note', () => {
      const o = fontOutliner(fonts);
      assert.ok(o);
      const warnings: string[] = [];
      const w = (_k: string, m: string): void => {
        warnings.push(m);
      };
      assert.equal(o.glyph('A', style({ fontFamily: '"Test Serif", sans-serif' }), w)?.advance, 0.6);
      assert.equal(o.glyph('A', style({ fontFamily: 'Test Serif', fontWeight: 700, fontStyle: 'italic' }), w)?.advance, 0.9);
      assert.equal(o.glyph('A', style({ fontFamily: 'Arial' }), w)?.advance, 1, 'Arial is a sans: Test Sans');
      assert.equal(o.glyph('A', style({ fontFamily: 'Times New Roman' }), w)?.advance, 0.6, 'Times is a serif: Test Serif');
      assert.equal(o.glyph('A', style({ fontFamily: 'Wingdings' }), w)?.advance, 1, 'unknown: sans-serif');
      assert.ok(warnings.some((m) => /"Arial" is not available; its text is drawn with Test Sans/.test(m)));
      assert.ok(warnings.some((m) => /no font matches "Wingdings"/.test(m)));
      assert.ok(!warnings.some((m) => /"Test Serif"/.test(m)));
    });

    it('Symbol and ZapfDingbats find the URW fonts that stand in for them, whose names differ', () => {
      const o = fontOutliner(
        new Map([
          ['serif.pfb', makePfb(SERIF)],
          ['usyr.pfb', makePfb({ ...SERIF, family: 'Standard Symbols L', fontName: 'StandardSymL', glyphs: { A: t1cs(0, 500, 'hsbw', 'endchar') } })],
          ['uzdr.pfb', makePfb({ ...SERIF, family: 'Dingbats', fontName: 'Dingbats', glyphs: { A: t1cs(0, 800, 'hsbw', 'endchar') } })],
        ]),
      );
      const none = (): void => undefined;
      assert.equal(o?.glyph('A', style({ fontFamily: 'Symbol' }), none)?.advance, 0.5);
      assert.equal(o?.glyph('A', style({ fontFamily: 'ZapfDingbats' }), none)?.advance, 0.8);
      assert.equal(o?.glyph('A', style({ fontFamily: 'Times' }), none)?.advance, 0.6, 'a serif is still a serif');
    });

    it('scales glyphs to one em with y down', () => {
      const o = fontOutliner(fonts);
      const g = o?.glyph('A', style({ fontFamily: 'Test Serif' }), () => undefined);
      assert.equal(text(g?.path ?? []), 'M 0.1 0 L 0.5 0 L 0.3 -0.7 Z');
    });

    it('warns about characters a font lacks and fonts it cannot read', () => {
      const o = fontOutliner(new Map([['bad.otf', new Uint8Array([1, 2, 3])], ['serif.pfb', makePfb(SERIF)]]));
      const warnings: string[] = [];
      o?.glyph('一', style({ fontFamily: 'serif' }), (_k, m) => warnings.push(m));
      assert.ok(warnings.some((m) => /bad\.otf cannot be used/.test(m)));
      assert.ok(warnings.some((m) => /U\+4E00\) is not in Test Serif/.test(m)));
      assert.equal(fontOutliner(new Map()), undefined);
      assert.equal(fontOutliner(undefined), undefined);
    });
  });

  describe('text layout', () => {
    const fonts = new Map<string, Uint8Array>([['serif.pfb', makePfb(SERIF)]]);
    const limits = { timeMs: 10_000, memoryBytes: 1 << 28, fonts };

    it('places glyphs from x, y by their advances, scaled by font-size, filled with the text\'s paint', () => {
      const fig = convert(svg('<text x="10" y="50" font-family="serif" font-size="10" fill="red">AB</text>'), {}, limits);
      const fills = ofKind(fig, 'fill');
      assert.equal(fills.length, 2);
      assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
      // A: (100, 0) in font units -> (10 + 1, 50); B starts after A's advance of 6.
      assert.equal(text(fills[0].path), 'M 11 50 L 15 50 L 13 43 Z');
      assert.equal(text(fills[1].path).split(' Z')[0].split(' L')[0], 'M 17.5 50');
    });

    it('aligns chunks for text-anchor middle and end by their advance', () => {
      const mid = convert(svg('<text x="50" y="50" font-size="10" text-anchor="middle">AA</text>'), {}, limits);
      assert.equal(text(ofKind(mid, 'fill')[0].path).slice(0, 7), 'M 45 50');
      const end = convert(svg('<text x="50" y="50" font-size="10" text-anchor="end">A</text>'), {}, limits);
      assert.equal(text(ofKind(end, 'fill')[0].path).slice(0, 7), 'M 45 50');
    });

    it('follows per-character x, dx, dy and rotate lists, tspans and letter-spacing', () => {
      const fig = convert(svg('<text x="0 30" y="50" font-size="10" letter-spacing="2">AA<tspan dx="5" dy="-10">A</tspan></text>'), {}, limits);
      const starts = ofKind(fig, 'fill').map((f) => text(f.path).split(' L')[0]);
      assert.deepEqual(starts, ['M 1 50', 'M 31 50', 'M 44 40']);
      const rot = convert(svg('<text x="0" y="0" font-size="10" rotate="90">A</text>'), {}, limits);
      assert.equal(text(ofKind(rot, 'fill')[0].path), 'M 0 1 L 0 5 L 7 3 Z');
    });

    it('strokes text when it has a stroke, and clips with text in a clipPath', () => {
      const fig = convert(svg('<text x="0" y="10" stroke="blue" fill="none" font-size="10">A</text>'), {}, limits);
      assert.equal(ofKind(fig, 'stroke').length, 1);
      assert.equal(ofKind(fig, 'fill').length, 0);
      const clip = convert(svg('<clipPath id="c"><text x="0" y="10" font-size="10">A</text></clipPath><rect width="20" height="20" clip-path="url(#c)"/>'), {}, limits);
      assert.equal(text(ofKind(clip, 'clip')[0].path), 'M 1 10 L 5 10 L 3 3 Z');
    });

    it('keeps the text in the figure\'s coordinates through transforms', () => {
      const fig = convert(svg('<g transform="translate(10 0)"><text x="0" y="50" font-size="10">A</text></g>'), {}, limits);
      const [p] = painted(fig);
      assert.deepEqual(pt(p.m, 1, 50).map((v) => Math.round(v * 1000) / 1000), [8.25, 37.5]);
    });
  });
});
