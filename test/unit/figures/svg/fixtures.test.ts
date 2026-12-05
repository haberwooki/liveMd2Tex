// The SVG converter on the fixture set (test/fixtures/figures/svg/*.svg, written by hand in the shapes common
// producers save: Inkscape, Illustrator, matplotlib, icon sets, plus a shapes sampler): each converts, in both
// modes, with the expected content and warnings; and the same bytes always give the same Figure and .pdf_tex.

import * as assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import type { Figure, Op } from '../../../../src/shared/figures/displayList';
import { convertSvg, convertSvgForLatex, svgConverter } from '../../../../src/shared/figures/svg/index';
import { LIMITS, isFailure } from './svgTestKit';

const DIR = path.resolve(__dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'figures', 'svg');
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.svg')).sort();

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(path.join(DIR, name)));
}

function counts(ops: Op[], acc: Record<string, number> = {}): Record<string, number> {
  for (const o of ops) {
    acc[o.op] = (acc[o.op] ?? 0) + 1;
    if (o.op === 'group') counts(o.ops, acc);
  }
  return acc;
}

function figure(name: string, mode: 'plain' | 'latex' = 'plain'): Figure {
  const r = mode === 'plain' ? convertSvg(read(name), LIMITS) : convertSvgForLatex(read(name), LIMITS, { pdfName: 'x.pdf' });
  if (isFailure(r)) assert.fail(`${name}: ${r.message}`);
  return 'figure' in r ? r.figure : r;
}

/** Every save has its restore, at every level. */
function balanced(ops: Op[]): boolean {
  let depth = 0;
  for (const o of ops) {
    if (o.op === 'save') depth++;
    else if (o.op === 'restore' && --depth < 0) return false;
    else if (o.op === 'group' && !balanced(o.ops)) return false;
  }
  return depth === 0;
}

describe('SVG converter fixtures', () => {
  it('has the fixture set', () => {
    assert.deepEqual(FILES, ['icon.svg', 'illustrator.svg', 'inkscape.svg', 'plot.svg', 'shapes.svg']);
  });

  for (const name of FILES) {
    it(`${name}: converts in both modes, with balanced save and restore and finite numbers`, () => {
      for (const mode of ['plain', 'latex'] as const) {
        const fig = figure(name, mode);
        assert.ok(fig.ops.length > 0, mode);
        assert.ok(balanced(fig.ops), `${mode}: save/restore balance`);
        assert.ok(fig.box[2] > 0 && fig.box[3] > 0);
        const json = JSON.stringify(fig.ops, (_k, v: unknown) => (v instanceof Uint8Array ? `bytes:${v.length}` : v));
        assert.doesNotMatch(json, /null|NaN|Infinity/, `${mode}: every number is finite`);
      }
    });
  }

  it('icon.svg: two paths in currentColor (black), evenodd ring, 16 px = 12 pt', () => {
    const fig = figure('icon.svg');
    assert.deepEqual(fig.box, [0, 0, 12, 12]);
    assert.deepEqual(counts(fig.ops), { transform: 1, fill: 2 });
    assert.equal(fig.warnings.length, 0);
  });

  it('illustrator.svg: entities expand, the switch skips the foreignObject, classes style, a clip by <use>', () => {
    const fig = figure('illustrator.svg');
    assert.deepEqual(fig.box, [0, 0, 150, 90]);
    const c = counts(fig.ops);
    assert.equal(c.clip, 1);
    assert.equal(c.stroke, 1, 'the polyline');
    assert.equal(c.fill, 3, 'rect, gradient circle, clipped circle (the polyline has fill none)');
    assert.equal(fig.warnings.length, 0, fig.warnings.map((w) => w.message).join('; '));
  });

  it('inkscape.svg: mm page, layer transform, gradient by href, dashes, a context-stroke arrow marker; text needs fonts', () => {
    const fig = figure('inkscape.svg');
    assert.ok(Math.abs(fig.box[2] - (120 / 25.4) * 72) < 1e-9);
    const c = counts(fig.ops);
    assert.equal(c.stroke, 4, 'rect, ellipse, path and the arrow head');
    assert.deepEqual(
      fig.warnings.map((w) => w.message),
      ['text is not drawn: no font was supplied to draw its outlines'],
    );
  });

  it('inkscape.svg in LaTeX mode: three text placements, one rotated and bold, no text in the drawing', () => {
    const r = convertSvgForLatex(read('inkscape.svg'), LIMITS, { pdfName: 'inkscape_svg-tex.pdf' });
    assert.ok(!isFailure(r));
    const puts = r.pdfTex.split('\n').filter((l) => l.includes('\\put(') && !l.includes('includegraphics'));
    assert.equal(puts.length, 3);
    assert.match(puts[0], /Input \$x\$/);
    assert.match(puts[2], /\\rotatebox\{15\}.*\\textbf\{\$\\alpha \\to \\beta\$\}/);
    assert.equal(r.figure.warnings.length, 0);
  });

  it('plot.svg: clip paths, <use> markers, dashes; text in LaTeX mode', () => {
    const fig = figure('plot.svg');
    const c = counts(fig.ops);
    assert.equal(c.clip, 3);
    assert.ok((c.stroke ?? 0) >= 6);
    const r = convertSvgForLatex(read('plot.svg'), LIMITS, { pdfName: 'x.pdf', area: 'page' });
    assert.ok(!isFailure(r));
    assert.equal(r.pdfTex.split('\n').filter((l) => /\\put\(.*tabular/.test(l)).length, 3);
  });

  it('shapes.svg: an opacity group, a symbol twice, a nested viewport, a radial gradient and an image', () => {
    const fig = figure('shapes.svg');
    const c = counts(fig.ops);
    assert.equal(c.group, 1);
    assert.equal(c.image, 1);
    assert.equal(c.clip, 3, 'two symbol viewports and the nested svg');
    assert.equal(fig.warnings.length, 0, fig.warnings.map((w) => w.message).join('; '));
  });

  it('gives the same Figure and .pdf_tex for the same bytes, every time and through every entry point', () => {
    for (const name of FILES) {
      const b = read(name);
      const a = JSON.stringify(convertSvg(b, LIMITS));
      const again = JSON.stringify(convertSvg(b.slice(), LIMITS));
      const viaConverter = JSON.stringify(svgConverter.convert(b, LIMITS));
      assert.equal(again, a, name);
      assert.equal(viaConverter, a, name);
      const l1 = JSON.stringify(convertSvgForLatex(b, LIMITS, { pdfName: 'x.pdf' }));
      const l2 = JSON.stringify(convertSvgForLatex(b, LIMITS, { pdfName: 'x.pdf' }));
      assert.equal(l1, l2, name);
    }
  });
});
