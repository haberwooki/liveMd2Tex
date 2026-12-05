// EPS text: embedded Type 1 (eexec, flex, hint replacement, seac), Type 3, Type 42, fonts from the caller,
// substitution, reencoding as gnuplot and R do it, and the show family.

import * as assert from 'node:assert/strict';
import type { ConvertLimits, Figure, Segment } from '../../../../src/shared/figures/displayList';
import { convertEps } from '../../../../src/shared/figures/eps/index';
import { standardNameFor } from '../../../../src/shared/figures/eps/fonts';
import { box, makeTrueType, makeType1, toPfb } from './fontkit';
import { LIMITS, enc, figure, opsOf, round, st } from './helpers';

const GLYPHS = {
  A: box(600, 50, 500),
  B: box(700, 100, 400),
  space: [0, 250, 'hsbw', 'endchar'],
  Eacute: box(650, 0, 300),
  // An accented glyph built by seac from A and acute.
  Aacute: [0, 600, 'hsbw', 0, 50, 600, 65, 194, 'seac'],
  acute: [0, 300, 'hsbw', 0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', 'closepath', 'endchar'],
  // A flex: start at (0,0), reference point, then six points of two curves ending at (200, 0).
  F: [
    0, 300, 'hsbw', 0, 0, 'rmoveto', 1, 'callsubr',
    100, 0, 'rmoveto', 2, 'callsubr',
    -100, 10, 'rmoveto', 2, 'callsubr',
    50, 0, 'rmoveto', 2, 'callsubr',
    50, 0, 'rmoveto', 2, 'callsubr',
    50, 0, 'rmoveto', 2, 'callsubr',
    50, 0, 'rmoveto', 2, 'callsubr',
    0, -10, 'rmoveto', 2, 'callsubr',
    50, 200, 0, 0, 'callsubr',
    0, 100, 'rlineto', 'closepath', 'endchar',
  ],
  // Hint replacement: subr 4 holds hints, called through OtherSubr 3.
  H: [0, 500, 'hsbw', 4, 1, 3, 'callothersubr', 'pop', 'callsubr', 10, 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', 'closepath', 'endchar'],
};
const SUBRS = [
  [3, 0, 'callothersubr', 'pop', 'pop', 'setcurrentpoint', 'return'],
  [0, 1, 'callothersubr', 'return'],
  [0, 2, 'callothersubr', 'return'],
  ['return'],
  [0, 50, 'hstem', 'return'],
];
const FONT = makeType1('TestSans', GLYPHS as never, SUBRS as never);

const xsOf = (p: Segment[]): number[] => p.flatMap((s) => (s.op === 'Z' ? [] : [round(s.x, 3)]));
const fillPaths = (f: Figure): Segment[][] => opsOf(f, 'fill').map((o) => o.path);

function withFonts(body: string, fonts: Record<string, Uint8Array | string>): Figure {
  const map = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(fonts)) map.set(k, typeof v === 'string' ? enc(v) : v);
  const limits: ConvertLimits = { ...LIMITS, fonts: map };
  const r = convertEps(enc(`%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 200 200\n%%EndComments\n${body}\n`), limits);
  if ('failed' in r) throw new Error(`${r.message} (line ${r.line})`);
  return r;
}

describe('EPS fonts: embedded Type 1', () => {
  it('runs eexec, defines the font and shows text as outlines at the current point', () => {
    const f = figure(`${FONT}\n/TestSans findfont 10 scalefont setfont 20 30 moveto (AB) show currentpoint`);
    const fills = fillPaths(f);
    assert.equal(fills.length, 1, 'one fill for the string');
    // A: box from x=50 to 550 (em/1000 * 10) at 20 => 20.5..25.5; B after A's 600 width: 20+6+1 = 27..31.
    assert.deepEqual(xsOf(fills[0]), [20.5, 25.5, 25.5, 20.5, 27, 31, 31, 27]);
    assert.deepEqual(
      fills[0].filter((s) => s.op !== 'Z').map((s) => round((s as { y: number }).y, 3)),
      [30, 30, 35, 35, 30, 30, 34, 34],
    );
  });

  it('stringwidth, and the current point after show', () => {
    assert.equal(st(`${FONT}
/TestSans findfont 10 scalefont setfont (AB) stringwidth 3 3 moveto (A B) show currentpoint`), '13.0 0.0 18.5 3.0');
  });

  it('flex draws two curves; hint replacement and the stack after it work', () => {
    const f = figure(`${FONT}\n/TestSans findfont 1000 scalefont 0.001 scalefont setfont 0 0 moveto (F) show (H) show`);
    const [fp] = fillPaths(f);
    const curves = fp.filter((s) => s.op === 'C');
    assert.equal(curves.length, 2, 'two flex curves for F; none for H');
    assert.equal(round(curves[1].x, 3), 0.2);
    assert.equal(fillPaths(f).length, 2, 'H is drawn after its hint replacement');
  });

  it('seac puts the accent over the base glyph', () => {
    const f = figure(`${FONT}\n/TestSans findfont 1000 scalefont setfont 0 0 moveto /Aacute glyphshow`);
    const [p] = fillPaths(f);
    // Base A (50..550) and acute moved by adx - asb = 50 and up 600.
    assert.deepEqual(xsOf(p), [50, 550, 550, 50, 50, 150, 150]);
  });
});

describe('EPS fonts: show family', () => {
  const pre = `${FONT}\n/TestSans findfont 10 scalefont setfont`;
  const firstXs = (f: Figure): number[] => fillPaths(f)[0].filter((s) => s.op === 'M').map((s) => round((s as { x: number }).x, 3));

  it('ashow, widthshow, awidthshow', () => {
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto 1 0 (AA) ashow`)), [0.5, 7.5]);
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto 5 0 65 (AA) widthshow`)), [0.5, 11.5]);
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto 5 0 65 1 0 (AA) awidthshow`)), [0.5, 12.5]);
  });

  it('xshow, xyshow, yshow', () => {
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto (AA) [20 0] xshow`)), [0.5, 20.5]);
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto (AA) [20 5 0 0] xyshow`)), [0.5, 20.5]);
    const f = figure(`${pre} 0 0 moveto (AA) [7 0] yshow`);
    assert.deepEqual(
      fillPaths(f)[0].filter((s) => s.op === 'M').map((s) => round((s as { y: number }).y, 3)),
      [0, 7],
    );
  });

  it('kshow runs the procedure between characters', () => {
    assert.deepEqual(firstXs(figure(`${pre} 0 0 moveto { pop pop 3 0 rmoveto } (AA) kshow`)), [0.5, 9.5]);
  });

  it('charpath adds outlines to the path; fill draws them', () => {
    const f = figure(`${pre} 0 0 moveto (A) false charpath 1 0 0 setrgbcolor fill`);
    assert.equal(fillPaths(f).length, 1);
    assert.deepEqual(opsOf(f, 'fill')[0].paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
  });

  it('makefont and selectfont', () => {
    const f = figure(`${FONT}\n/TestSans findfont [10 0 0 20 0 0] makefont setfont 0 0 moveto (A) show /TestSans 10 selectfont 0 0 moveto (A) show`);
    const [a, b] = fillPaths(f);
    assert.equal(round(Math.max(...a.map((s) => (s.op === 'Z' ? 0 : s.y))), 3), 10);
    assert.equal(round(Math.max(...b.map((s) => (s.op === 'Z' ? 0 : s.y))), 3), 5);
  });

  it('text follows rotation and scaling of the CTM', () => {
    const f = figure(`${pre} 50 50 translate 90 rotate 0 0 moveto (A) show`);
    const xs = fillPaths(f)[0].flatMap((s) => (s.op === 'Z' ? [] : [round(s.x, 3)]));
    assert.deepEqual([Math.min(...xs), Math.max(...xs)], [45, 50]);
  });

  it('show without a current point is an error', () => {
    const f = figure(`${pre} { (A) show } stopped { (caught) } if`);
    assert.equal(fillPaths(f).length, 0);
  });
});

describe('EPS fonts: reencoding as gnuplot and R do it', () => {
  it('gnuplot: copy the font without FID, set ISOLatin1Encoding, definefont', () => {
    const src = `${FONT}
/reencodeISO {
dup dup findfont dup length dict begin
{ 1 index /FID ne { def }{ pop pop } ifelse } forall
currentdict /CharStrings known {
	CharStrings /Eacute known {
		/Encoding ISOLatin1Encoding def
	} if
} if
currentdict end definefont
} def
/TestSans reencodeISO pop
/TestSans findfont 10 scalefont setfont 0 0 moveto (\\311) show`;
    const f = figure(src);
    assert.deepEqual(xsOf(fillPaths(f)[0]), [0, 3, 3, 0]);
  });

  it('R: a new font name with the encoding replaced', () => {
    const src = `${FONT}
/Font1 /TestSans findfont dup length dict begin {1 index /FID ne {def} {pop pop} ifelse} forall /Encoding ISOLatin1Encoding def currentdict end definefont pop
/Font1 findfont 10 scalefont setfont 0 0 moveto (\\311A) show`;
    assert.equal(fillPaths(figure(src))[0].filter((s) => s.op === 'M').length, 2);
  });
});

describe('EPS fonts: Type 3', () => {
  const T3 = `/T3 8 dict begin /FontType 3 def /FontMatrix [0.001 0 0 0.001 0 0] def /FontBBox [0 0 1000 1000] def
/Encoding 256 array def 0 1 255 { Encoding exch /.notdef put } for Encoding 65 /box put Encoding 66 /bits put
/CharProcs 3 dict def CharProcs begin
/.notdef { 0 0 0 0 0 0 setcachedevice } def
/box { 600 0 0 0 500 500 setcachedevice 0 0 moveto 500 0 lineto 500 500 lineto closepath fill } def
/bits { 700 0 0 0 800 800 setcachedevice 800 800 true [0.01 0 0 0.01 0 0] <ff00> imagemask } def
end
/BuildGlyph { exch begin CharProcs exch 2 copy known not { pop /.notdef } if get exec end } bind def
/BuildChar { 1 index /Encoding get exch get 1 index /BuildGlyph get exec } bind def
currentdict end definefont pop`;

  it('matplotlib style: BuildGlyph runs the glyph procedure under the font matrix', () => {
    const f = figure(`${T3}\n/T3 findfont 10 scalefont setfont 10 10 moveto (AA) show currentpoint`);
    const fills = fillPaths(f);
    assert.equal(fills.length, 2);
    assert.deepEqual(xsOf(fills[0]), [10, 15, 15]);
    assert.deepEqual(xsOf(fills[1]), [16, 21, 21]);
  });

  it('dvips style bitmap glyphs paint with imagemask', () => {
    const f = figure(`${T3}\n/T3 findfont 10 scalefont setfont 0 0 moveto (B) show`);
    assert.equal(opsOf(f, 'image').length, 1);
    assert.ok(opsOf(f, 'image')[0].image.stencil);
  });

  it('stringwidth of a Type 3 font measures without drawing', () => {
    const f = figure(`${T3}\n/T3 findfont 10 scalefont setfont (AB) stringwidth pop 13 eq { 0 0 1 1 rectfill } if`);
    assert.equal(opsOf(f, 'image').length, 0);
    assert.equal(fillPaths(f).length, 1);
  });
});

describe('EPS fonts: Type 42', () => {
  // Glyph 1: a square with one off-curve point (a quadratic bump); glyph 2: glyph 1 moved by 500.
  const ttf = makeTrueType(
    [
      { advance: 500, contours: [] },
      {
        advance: 600,
        contours: [
          [
            [0, 0, true],
            [400, 0, true],
            [400, 400, true],
            [200, 600, false],
            [0, 400, true],
          ],
        ],
      },
      { advance: 1100, composite: { glyph: 1, dx: 500, dy: 0 } },
    ],
    ['.notdef', 'sq', 'two'],
  );
  const hex = Buffer.from(ttf).toString('hex');
  const T42 = `10 dict begin /FontName /T42 def /FontType 42 def /FontMatrix [1 0 0 1 0 0] def /PaintType 0 def /FontBBox [0 0 1 1] def
/Encoding 256 array def 0 1 255 { Encoding exch /.notdef put } for Encoding 65 /sq put Encoding 66 /two put
/CharStrings 3 dict dup begin /.notdef 0 def /sq 1 def /two 2 def end def
/sfnts [<${hex}00>] def
FontName currentdict end definefont pop`;

  it('reads glyf outlines, quadratic curves become cubics, advance from hmtx', () => {
    const f = figure(`${T42}\n/T42 findfont 10 scalefont setfont 0 0 moveto (A) show currentpoint`);
    const [p] = fillPaths(f);
    assert.equal(p.filter((s) => s.op === 'C').length, 1);
    assert.deepEqual(xsOf(p).slice(0, 3), [0, 4, 4]);
  });

  it('composite glyphs are assembled with their offsets', () => {
    const f = figure(`${T42}\n/T42 findfont 10 scalefont setfont 0 0 moveto (B) show`);
    assert.equal(Math.min(...xsOf(fillPaths(f)[0])), 5);
  });

  it('a TrueType file the caller supplies serves as a font', () => {
    const f = withFonts('/sq findfont 10 scalefont setfont 0 0 moveto /sq glyphshow', { 'sq.ttf': ttf });
    assert.equal(fillPaths(f).length, 1);
  });
});

describe('EPS fonts: fonts from the caller and substitution', () => {
  const pfa = makeType1('TeXGyreHeros-Regular', GLYPHS as never, SUBRS as never);

  it('Helvetica comes from the TeX Gyre file the caller supplies, without a warning', () => {
    const f = withFonts('/Helvetica findfont 10 scalefont setfont 0 0 moveto (A) show', { 'fonts/type1/public/tex-gyre/qhvr.pfb': toPfb(pfa) });
    assert.equal(fillPaths(f).length, 1);
    assert.equal(f.warnings.length, 0, JSON.stringify(f.warnings));
  });

  it('a PFA works the same; an unknown sans font is drawn with Helvetica and a warning', () => {
    const f = withFonts('/ArialMT findfont 10 scalefont setfont 0 0 moveto (A) show', { 'qhvr.pfa': pfa });
    assert.equal(fillPaths(f).length, 1);
    assert.ok(f.warnings.some((w) => /ArialMT/.test(w.message)));
  });

  it('a bold face with no file falls back to the regular face', () => {
    const f = withFonts('/Helvetica-Bold findfont 10 scalefont setfont 0 0 moveto (A) show', { 'qhvr.pfb': toPfb(pfa) });
    assert.equal(fillPaths(f).length, 1);
    assert.ok(f.warnings.some((w) => /Helvetica-Bold/.test(w.message)));
  });

  it('with no font files the text is skipped with a warning, and the figure still converts', () => {
    const f = figure('/Times-Roman findfont 12 scalefont setfont 0 0 moveto (Hello) show currentpoint 0 0 moveto lineto stroke');
    assert.equal(fillPaths(f).length, 0);
    assert.equal(opsOf(f, 'stroke').length, 1);
    assert.ok(f.warnings.some((w) => /Times-Roman/.test(w.message)));
  });

  it('family and style guesses', () => {
    assert.deepEqual(standardNameFor('Helvetica-Oblique'), { std: 'Helvetica-Oblique', exact: true });
    assert.equal(standardNameFor('Arial-BoldItalicMT').std, 'Helvetica-BoldOblique');
    assert.equal(standardNameFor('TimesNewRomanPS-BoldMT').std, 'Times-Bold');
    assert.equal(standardNameFor('CourierNewPSMT').std, 'Courier');
    assert.equal(standardNameFor('DejaVuSans').std, 'Helvetica');
  });

  it('findresource and resourcestatus for fonts; FontDirectory lists defined fonts', () => {
    const f = figure(`${FONT}\n/TestSans /Font findresource 10 scalefont setfont 0 0 moveto (A) show FontDirectory /TestSans known { 0 0 1 1 rectfill } if`);
    assert.equal(fillPaths(f).length, 2);
  });

  it('a font defined inside save/restore is gone after restore (dvips wraps figures so)', () => {
    const f = figure(`save ${FONT} restore FontDirectory /TestSans known { 0 0 1 1 rectfill } if`);
    assert.equal(fillPaths(f).length, 0);
  });
});

describe('EPS fonts: notes only for text that is drawn', () => {
  it('a font looked up but never used gives no warning; a substituted font warns when it draws', () => {
    const quiet = figure('/HeiseiMin-W3-83pv-RKSJ-H findfont pop /Times-Roman findfont pop 0 0 1 1 rectfill');
    assert.deepEqual(quiet.warnings, []);
    const pfa = makeType1('TeXGyreHeros-Regular', GLYPHS as never, SUBRS as never);
    const f = withFonts('/ArialMT findfont 10 scalefont setfont /Helvetica findfont pop 0 0 moveto (A) show', { 'qhvr.pfa': pfa });
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0].message, /ArialMT/);
  });

  it('the note survives a reencoded copy of the font (gnuplot)', () => {
    const f = figure('/Helvetica findfont dup length dict begin { 1 index /FID ne { def } { pop pop } ifelse } forall /Encoding ISOLatin1Encoding def currentdict end /H1 exch definefont 10 scalefont setfont 0 0 moveto (A) show');
    assert.ok(f.warnings.some((w) => /no font file for Helvetica/.test(w.message)));
  });
});
