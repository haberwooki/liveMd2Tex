// The figure PDF writer (src/shared/figures/pdfWriter.ts; docs/DESIGN.md, "Figures"): the same figure gives the same
// bytes; the file is a whole PDF 1.4 with a classic cross-reference table (test/support/pdfStructure.ts reads it);
// the page has no /Group; each kind of operation becomes the PDF operators it should; and pdf.js and pdf-lib both
// read the result.
// Also: numbers a PDF cannot hold, an empty clip path, and the size cap that stops the writer early.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import type { Figure, Op, Paint, Segment, StrokeStyle } from '../../src/shared/figures/displayList';
import { invert, multiply, num, PdfNumberError, PdfTooLargeError, writeFigurePdf } from '../../src/shared/figures/pdfWriter';
import { pdfProblem } from '../../src/shared/pdfCheck';
import { root } from '../support/helpers';
import { pageOf, readPdf } from '../support/pdfStructure';

const square: Segment[] = [{ op: 'M', x: 10, y: 10 }, { op: 'L', x: 90, y: 10 }, { op: 'L', x: 90, y: 90 }, { op: 'L', x: 10, y: 90 }, { op: 'Z' }];
const curve: Segment[] = [{ op: 'M', x: 0, y: 0 }, { op: 'C', x1: 10, y1: 20, x2: 30, y2: 40, x: 50, y: 0 }];
const red: Paint = { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } };
const solid: StrokeStyle = { width: 2, cap: 1, join: 2, miterLimit: 4, dash: [], dashPhase: 0 };
const figure = (ops: Op[], box: Figure['box'] = [0, 0, 100, 100]): Figure => ({ box, ops, warnings: [] });
const deflate = (d: Uint8Array) => new Uint8Array(deflateSync(d, { level: 9 }));

/** The PDF, read and checked, with the page's content as text (streams written uncompressed unless asked). */
function written(ops: Op[], compress = false) {
  const pdf = writeFigurePdf(figure(ops), compress ? { deflate } : {});
  assert.equal(pdfProblem(pdf), null);
  const read = readPdf(pdf);
  return { pdf, read, page: pageOf(read), bodies: [...read.objects.values()].map((o) => o.body) };
}

interface PdfJsDoc {
  numPages: number;
  getPage(n: number): Promise<{ view: number[]; getOperatorList(): Promise<{ fnArray: number[] }> }>;
}

/** pdf.js reads the file and builds the page's operator list (which parses the content, shadings and images). */
async function pdfjsOperators(pdf: Uint8Array): Promise<{ count: number; view: number[] }> {
  const pdfjs = (await import(pathToFileURL(path.join(root, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs')).href)) as {
    getDocument(o: object): { promise: Promise<PdfJsDoc>; destroy(): Promise<void> };
  };
  const task = pdfjs.getDocument({ data: pdf.slice(), verbosity: 0, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, stopAtErrors: true });
  const doc = await task.promise;
  assert.equal(doc.numPages, 1);
  const page = await doc.getPage(1);
  const list = await page.getOperatorList();
  await task.destroy();
  return { count: list.fnArray.length, view: page.view };
}

describe('figure PDF writer', () => {
  it('writes numbers with a fixed rule: up to 6 decimals, no exponent, no -0', () => {
    assert.equal(num(1), '1');
    assert.equal(num(-0), '0');
    assert.equal(num(0.5), '0.5');
    assert.equal(num(1 / 3), '0.333333');
    assert.equal(num(1e-9), '0');
    assert.equal(num(-1e-9), '0');
    assert.equal(num(123456.75), '123456.75');
    assert.throws(() => num(Number.NaN), /not finite/);
    assert.throws(() => num(Infinity), /not finite/);
  });

  it('composes and inverts matrices as PDF does', () => {
    const m = multiply([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 5, 7]);
    assert.deepEqual(m, [2, 0, 0, 2, 5, 7]);
    const inv = invert(m);
    assert.ok(inv);
    assert.deepEqual(multiply(m, inv).map((v) => Math.round(v * 1e9) / 1e9), [1, 0, 0, 1, 0, 0]);
    assert.equal(invert([0, 0, 0, 0, 1, 1]), null);
  });

  it('gives the same bytes for the same figure, compressed or not', () => {
    const ops: Op[] = [
      { op: 'fill', path: square, rule: 'nonzero', paint: red, alpha: 0.5 },
      { op: 'stroke', path: curve, style: solid, paint: { kind: 'color', color: { space: 'gray', v: [0] } } },
      { op: 'group', alpha: 0.4, ops: [{ op: 'fill', path: square, rule: 'evenodd', paint: red }] },
    ];
    for (const compress of [true, false]) {
      const a = writeFigurePdf(figure(ops), compress ? { deflate } : {});
      const b = writeFigurePdf(figure(structuredClone(ops)), compress ? { deflate } : {});
      assert.ok(Buffer.from(a).equals(Buffer.from(b)), `compress ${compress}`);
    }
  });

  it('writes a whole PDF 1.4: classic xref, trailer, catalog, one page with its MediaBox and no /Group, no date or /ID', () => {
    const { pdf, read, page } = written([{ op: 'fill', path: square, rule: 'nonzero', paint: red }]);
    assert.equal(read.version, '1.4');
    assert.deepEqual(page.mediaBox, [0, 0, 100, 100]);
    const all = Buffer.from(pdf).toString('latin1');
    assert.doesNotMatch(all, /\/Group/, 'no transparency group anywhere in a figure without group opacity');
    assert.doesNotMatch(all, /\/ID|\/CreationDate|\/ModDate|\/Info/);
    assert.equal(pdf[9], 0x25, 'a binary-marker comment on the second line');
    assert.ok(pdf[10] > 127);
  });

  it('a box that does not start at 0 is the MediaBox as given', () => {
    const pdf = writeFigurePdf(figure([], [-20.5, 3, 200, 50.25]));
    assert.deepEqual(pageOf(readPdf(pdf)).mediaBox, [-20.5, 3, 200, 50.25]);
    assert.throws(() => writeFigurePdf(figure([], [0, 0, 0, 10])), /empty page box/);
  });

  it('fill: path operators, nonzero and even-odd, each colour space', () => {
    const { page } = written([
      { op: 'fill', path: square, rule: 'nonzero', paint: red },
      { op: 'fill', path: curve, rule: 'evenodd', paint: { kind: 'color', color: { space: 'gray', v: [0.25] } } },
      { op: 'fill', path: square, rule: 'nonzero', paint: { kind: 'color', color: { space: 'cmyk', v: [0, 1, 0.5, 2] } } },
    ]);
    assert.match(page.content, /^q 1 0 0 rg 10 10 m 90 10 l 90 90 l 10 90 l h f Q$/m);
    assert.match(page.content, /^q 0.25 g 0 0 m 10 20 30 40 50 0 c f\* Q$/m);
    assert.match(page.content, /^q 0 1 0.5 1 k /m, 'components are clamped to 0..1');
  });

  it('stroke: width, cap, join, miter limit, dash', () => {
    const { page } = written([
      { op: 'stroke', path: curve, style: solid, paint: red },
      { op: 'stroke', path: square, style: { width: 0.5, cap: 0, join: 1, miterLimit: 10, dash: [3, 1.5], dashPhase: 1 }, paint: red },
    ]);
    assert.match(page.content, /^q 1 0 0 RG 2 w 1 J 2 j 4 M \[\] 0 d 0 0 m 10 20 30 40 50 0 c S Q$/m);
    assert.match(page.content, /0.5 w 0 J 1 j 10 M \[3 1.5\] 1 d /);
  });

  it('alpha: an ExtGState with ca for a fill and CA for a stroke, one object per distinct state', () => {
    const { page, bodies } = written([
      { op: 'fill', path: square, rule: 'nonzero', paint: red, alpha: 0.5 },
      { op: 'fill', path: curve, rule: 'nonzero', paint: red, alpha: 0.5 },
      { op: 'stroke', path: curve, style: solid, paint: red, alpha: 0.25 },
    ]);
    assert.match(page.content, /^q \/GS0 gs 1 0 0 rg /m);
    assert.match(page.content, /^q \/GS1 gs 1 0 0 RG /m);
    assert.equal(bodies.filter((b) => /\/Type \/ExtGState/.test(b)).length, 2);
    assert.ok(bodies.some((b) => b === '<< /Type /ExtGState /ca 0.5>>'));
    assert.ok(bodies.some((b) => b === '<< /Type /ExtGState /CA 0.25>>'));
  });

  it('save, restore and transform become q, Q and cm; an unbalanced save is closed and an extra restore dropped', () => {
    const { page } = written([
      { op: 'restore' },
      { op: 'save' },
      { op: 'transform', m: [1, 0, 0, -1, 0, 100] },
      { op: 'clip', path: square, rule: 'evenodd' },
      { op: 'save' },
      { op: 'clip', path: curve, rule: 'nonzero' },
      { op: 'restore' },
    ]);
    assert.equal(page.content, ['q', '1 0 0 -1 0 100 cm', '10 10 m 90 10 l 90 90 l 10 90 l h W* n', 'q', '0 0 m 10 20 30 40 50 0 c W n', 'Q', 'Q'].join('\n'));
  });

  it('linear and radial gradients: shading patterns with a stitching function, the pattern matrix following the CTM', () => {
    const axial: Paint = {
      kind: 'axial',
      coords: [0, 0, 1, 0],
      matrix: [80, 0, 0, 80, 10, 10],
      stops: [
        { offset: 0, color: { space: 'rgb', v: [1, 0, 0] } },
        { offset: 0.5, color: { space: 'rgb', v: [0, 1, 0] } },
        { offset: 0.5, color: { space: 'rgb', v: [0, 0, 1] } },
        { offset: 1, color: { space: 'rgb', v: [0, 0, 0] } },
      ],
      extend: [true, true],
    };
    const radial: Paint = { kind: 'radial', coords: [50, 50, 0, 50, 50, 40], matrix: [1, 0, 0, 1, 0, 0], stops: [{ offset: 0.2, color: { space: 'gray', v: [1] } }], extend: [false, true] };
    const { page, bodies } = written([
      { op: 'transform', m: [2, 0, 0, 2, 0, 0] },
      { op: 'fill', path: square, rule: 'nonzero', paint: axial },
      { op: 'stroke', path: square, style: solid, paint: radial },
    ]);
    assert.match(page.content, /\/Pattern cs \/P0 scn 10 10 m/);
    assert.match(page.content, /\/Pattern CS \/P1 SCN 2 w/);
    const pattern = bodies.find((b) => /\/PatternType 2/.test(b) && /\/Matrix \[160 0 0 160 20 20\]/.test(b));
    assert.ok(pattern, `the axial pattern's matrix is the gradient's times the CTM: ${bodies.join('\n')}`);
    const shading = bodies.find((b) => /\/ShadingType 2/.test(b)) ?? '';
    // Two pieces: the hard stop at 0.5 is a jump between them, not a piece of no width.
    assert.match(shading, /\/FunctionType 3 .*\/Bounds \[0.5\] \/Encode \[0 1 0 1\]/);
    assert.match(shading, /\/Extend \[true true\]/);
    const radialShading = bodies.find((b) => /\/ShadingType 3/.test(b)) ?? '';
    // One stop at 0.2: its colour from 0 to 1, as SVG fills before the first stop and after the last.
    assert.match(radialShading, /\/ColorSpace \/DeviceGray \/Coords \[50 50 0 50 50 40\] \/Function << .*\/Extend \[false true\]/);
    assert.doesNotMatch(radialShading, /\/C[01] \[(?!1\])/);
  });

  it('gradient stops with alpha: a luminosity soft mask that paints the alphas as a gray gradient over the painted area', () => {
    const paint: Paint = {
      kind: 'axial',
      coords: [0, 0, 100, 0],
      matrix: [1, 0, 0, 1, 0, 0],
      stops: [
        { offset: 0, color: { space: 'rgb', v: [1, 0, 0] }, alpha: 0 },
        { offset: 1, color: { space: 'rgb', v: [1, 0, 0] }, alpha: 1 },
      ],
      extend: [true, true],
    };
    const { page, bodies, read } = written([{ op: 'fill', path: square, rule: 'nonzero', paint, alpha: 0.5 }]);
    assert.match(page.content, /^q \/GS0 gs \/Pattern cs \/P0 scn /m);
    const gs = bodies.find((b) => /\/Type \/ExtGState/.test(b)) ?? '';
    const mask = /\/ca 0.5 \/SMask << \/S \/Luminosity \/G (\d+) 0 R >>/.exec(gs);
    assert.ok(mask, gs);
    const form = read.objects.get(Number(mask[1]));
    assert.match(form?.body ?? '', /\/Subtype \/Form \/BBox \[10 10 90 90\] \/Group << \/S \/Transparency \/CS \/DeviceGray >>/);
    assert.equal(Buffer.from(form?.data ?? []).toString('latin1'), 'q 1 0 0 1 0 0 cm /Sh0 sh Q');
    assert.ok(bodies.some((b) => /\/ShadingType 2 \/ColorSpace \/DeviceGray .*\/C0 \[0\] \/C1 \[1\]/.test(b)));
    assert.doesNotMatch(pageOf(read).body, /\/Group/, 'the page itself still has no group');
  });

  it('images: samples, a soft mask from alpha, 16 bits written as 8, and stencil masks with the fill colour', () => {
    const rgb = { width: 2, height: 1, bitsPerComponent: 8 as const, space: 'rgb' as const, data: new Uint8Array([255, 0, 0, 0, 0, 255]), alpha: new Uint8Array([255, 128]), interpolate: true };
    const deep = { width: 1, height: 1, bitsPerComponent: 16 as const, space: 'gray' as const, data: new Uint8Array([0x80, 0x01]) };
    const stencil = { width: 9, height: 2, bitsPerComponent: 1 as const, space: 'gray' as const, data: new Uint8Array([0xff, 0x80, 0x00, 0x00]), stencil: { color: { space: 'rgb' as const, v: [0, 0, 1] as [number, number, number] }, invert: true } };
    const { page, bodies, read } = written([
      { op: 'image', image: rgb, alpha: 0.75 },
      { op: 'image', image: deep },
      { op: 'image', image: stencil },
    ]);
    assert.match(page.content, /^q \/GS0 gs \/Im0 Do Q$/m);
    assert.match(page.content, /^q \/Im1 Do Q$/m);
    assert.match(page.content, /^q 0 0 1 rg \/Im2 Do Q$/m);
    const img = [...read.objects.values()].find((o) => /\/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/SMask/.test(o.body));
    assert.ok(img);
    assert.deepEqual([...(img.data ?? [])], [255, 0, 0, 0, 0, 255]);
    const smask = read.objects.get(Number(/\/SMask (\d+) 0 R/.exec(img.body)?.[1]));
    assert.deepEqual([...(smask?.data ?? [])], [255, 128]);
    const gray = [...read.objects.values()].find((o) => /\/Width 1 \/Height 1 \/ColorSpace \/DeviceGray \/BitsPerComponent 8 /.test(o.body));
    assert.deepEqual([...(gray?.data ?? [])], [0x80]);
    assert.ok(bodies.some((b) => /\/ImageMask true \/BitsPerComponent 1 \/Decode \[1 0\]/.test(b)));
    assert.throws(() => writeFigurePdf(figure([{ op: 'image', image: { ...rgb, data: new Uint8Array(5) } }])), /holds 5 bytes, not 6/);
    assert.throws(() => writeFigurePdf(figure([{ op: 'image', image: { ...rgb, width: 0 } }])), /no valid size/);
  });

  it('group opacity: a form XObject with its own transparency group, drawn with the alpha; the page has none', () => {
    const { page, read } = written([
      { op: 'transform', m: [1, 0, 0, 1, 10, 0] },
      { op: 'group', alpha: 0.5, ops: [{ op: 'save' }, { op: 'fill', path: square, rule: 'nonzero', paint: red }] },
    ]);
    assert.match(page.content, /^q \/GS0 gs \/Fm0 Do Q$/m);
    assert.doesNotMatch(page.body, /\/Group/);
    const form = [...read.objects.values()].find((o) => /\/Subtype \/Form/.test(o.body));
    // The bounding box is the page box in the group's own space (shifted by the transform before it).
    assert.match(form?.body ?? '', /\/BBox \[-10 0 90 100\] \/Group << \/S \/Transparency \/I true >>/);
    assert.equal(Buffer.from(form?.data ?? []).toString('latin1'), 'q\nq 1 0 0 rg 10 10 m 90 10 l 90 90 l 10 90 l h f Q\nQ', 'the group closes its own open save');
    // A group under a matrix with no inverse cannot show: it is left out.
    assert.doesNotMatch(written([{ op: 'transform', m: [0, 0, 0, 0, 0, 0] }, { op: 'group', alpha: 0.5, ops: [] }]).page.content, /Do/);
  });

  it('refuses a number that is not finite and a gradient that mixes colour spaces', () => {
    assert.throws(() => writeFigurePdf(figure([{ op: 'fill', path: [{ op: 'M', x: Number.NaN, y: 0 }], rule: 'nonzero', paint: red }])), /not finite/);
    const mixed: Paint = { kind: 'axial', coords: [0, 0, 1, 0], matrix: [1, 0, 0, 1, 0, 0], stops: [{ offset: 0, color: { space: 'gray', v: [0] } }, { offset: 1, color: { space: 'rgb', v: [1, 1, 1] } }], extend: [false, false] };
    assert.throws(() => writeFigurePdf(figure([{ op: 'fill', path: square, rule: 'nonzero', paint: mixed }])), /mixes colour spaces/);
  });

  it('a NaN alpha is an error; a page larger than 14,400 points is refused', () => {
    assert.throws(() => writeFigurePdf(figure([{ op: 'fill', path: square, rule: 'nonzero', paint: red, alpha: Number.NaN }])), /not finite/);
    assert.throws(() => writeFigurePdf(figure([{ op: 'group', alpha: Number.NaN, ops: [] }])), /not finite/);
    assert.throws(() => writeFigurePdf(figure([], [0, 0, 100000, 100])), /larger than 14400 points/);
    assert.doesNotThrow(() => writeFigurePdf(figure([], [0, 0, 14400, 14400])));
  });

  it('segments before the first move are dropped; a gradient with no stops paints nothing', () => {
    const { page } = written([
      { op: 'fill', path: [{ op: 'L', x: 5, y: 5 }, { op: 'Z' }, ...square], rule: 'nonzero', paint: red },
      { op: 'stroke', path: [{ op: 'Z' }], style: solid, paint: red },
      { op: 'fill', path: square, rule: 'nonzero', paint: { kind: 'axial', coords: [0, 0, 1, 0], matrix: [1, 0, 0, 1, 0, 0], stops: [], extend: [true, true] } },
    ]);
    assert.equal(page.content, 'q 1 0 0 rg 10 10 m 90 10 l 90 90 l 10 90 l h f Q');
  });

  it('two stops closer than a written number can tell apart give one piece, not a bound repeated', () => {
    const paint: Paint = {
      kind: 'axial',
      coords: [0, 0, 1, 0],
      matrix: [1, 0, 0, 1, 0, 0],
      stops: [
        { offset: 0, color: { space: 'gray', v: [0] } },
        { offset: 0.5, color: { space: 'gray', v: [0.2] } },
        { offset: 0.5000001, color: { space: 'gray', v: [0.8] } },
        { offset: 1, color: { space: 'gray', v: [1] } },
      ],
      extend: [true, true],
    };
    const { bodies } = written([{ op: 'fill', path: square, rule: 'nonzero', paint }]);
    const shading = bodies.find((b) => /\/ShadingType 2/.test(b)) ?? '';
    assert.match(shading, /\/Bounds \[0\.5\] /);
  });

  it('pdf.js and pdf-lib read a figure with every kind of operation', async () => {
    const paint: Paint = { kind: 'radial', coords: [0.5, 0.5, 0, 0.5, 0.5, 0.5], matrix: [80, 0, 0, 80, 10, 10], stops: [{ offset: 0, color: { space: 'rgb', v: [1, 1, 0] }, alpha: 0.2 }, { offset: 1, color: { space: 'rgb', v: [0, 0, 1] } }], extend: [true, true] };
    const ops: Op[] = [
      { op: 'save' },
      { op: 'transform', m: [1, 0, 0, 1, 2, 3] },
      { op: 'clip', path: square, rule: 'nonzero' },
      { op: 'fill', path: square, rule: 'nonzero', paint },
      { op: 'stroke', path: curve, style: { ...solid, dash: [2, 2] }, paint, alpha: 0.6 },
      { op: 'image', image: { width: 2, height: 2, bitsPerComponent: 8, space: 'gray', data: new Uint8Array([0, 64, 128, 255]), alpha: new Uint8Array([255, 0, 255, 0]) } },
      { op: 'group', alpha: 0.3, ops: [{ op: 'fill', path: curve, rule: 'evenodd', paint: red }] },
      { op: 'restore' },
    ];
    for (const compress of [true, false]) {
      const pdf = writeFigurePdf(figure(ops, [0, 0, 120, 80]), compress ? { deflate } : {});
      readPdf(pdf);
      const { count, view } = await pdfjsOperators(pdf);
      assert.ok(count > 5, `pdf.js found ${count} operators`);
      assert.deepEqual(view, [0, 0, 120, 80]);
      const doc = await PDFDocument.load(pdf);
      assert.equal(doc.getPageCount(), 1);
      assert.deepEqual(doc.getPage(0).getMediaBox(), { x: 0, y: 0, width: 120, height: 80 });
    }
  });
});

describe('figure PDF writer: what converters may hand it', () => {
  it('a number a PDF cannot hold is a PdfNumberError, which the converter thread turns into a placeholder with a warning', () => {
    assert.throws(() => writeFigurePdf(figure([{ op: 'fill', path: [{ op: 'M', x: Number.POSITIVE_INFINITY, y: 0 }, { op: 'L', x: 1, y: 1 }], rule: 'nonzero', paint: red }])), PdfNumberError);
    assert.throws(() => writeFigurePdf(figure([{ op: 'transform', m: [1, 0, 0, 1, 1e16, 0] }])), PdfNumberError);
    assert.throws(() => writeFigurePdf(figure([], [0, 0, Number.NaN, 10])), PdfNumberError);
  });

  it('an empty clip path clips everything after it away, until its restore', () => {
    const { page } = written([
      { op: 'save' },
      { op: 'clip', path: [], rule: 'nonzero' },
      { op: 'fill', path: square, rule: 'nonzero', paint: red },
      { op: 'restore' },
      { op: 'fill', path: square, rule: 'nonzero', paint: red },
    ]);
    assert.match(page.content, /^q\n0 0 0 0 re W n\nq 1 0 0 rg 10 10 m .* f Q\nQ\nq 1 0 0 rg 10 10 m .* f Q$/s);
    // A clip path of segments before any move is empty too.
    assert.match(written([{ op: 'clip', path: [{ op: 'L', x: 5, y: 5 }, { op: 'Z' }], rule: 'evenodd' }]).page.content, /^0 0 0 0 re W n$/);
  });

  it('stops as soon as the PDF passes its size cap, before the whole file is made', () => {
    const image: Op = { op: 'image', image: { width: 100, height: 10, space: 'gray', bitsPerComponent: 8, data: new Uint8Array(1000).fill(7) } };
    let deflated = 0;
    const counting = (d: Uint8Array) => {
      deflated++;
      return d;
    };
    const ten = Array.from({ length: 10 }, () => image);
    assert.throws(() => writeFigurePdf(figure(ten), { deflate: counting, maxBytes: 2500 }), PdfTooLargeError);
    assert.ok(deflated <= 3, `stopped after ${deflated} streams`);
    // Content text is counted before it is compressed.
    const many = Array.from({ length: 2000 }, (): Op => ({ op: 'fill', path: square, rule: 'nonzero', paint: red }));
    assert.throws(() => writeFigurePdf(figure(many), { deflate, maxBytes: 10000 }), PdfTooLargeError);
    // Under the cap: the same bytes as with no cap.
    assert.ok(Buffer.from(writeFigurePdf(figure([image]), { deflate, maxBytes: 1e6 })).equals(Buffer.from(writeFigurePdf(figure([image]), { deflate }))));
  });
});
