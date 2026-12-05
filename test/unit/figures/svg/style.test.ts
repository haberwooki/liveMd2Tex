// Colours, the CSS subset and computed styles of the SVG converter (color.ts, css.ts, style.ts).

import * as assert from 'node:assert/strict';
import { parseColor, type Rgba } from '../../../../src/shared/figures/svg/color';
import { cascade, parseDeclarations, parseStyleSheet } from '../../../../src/shared/figures/svg/css';
import { computeStyle, initialStyle, parseLength, specifiedValues } from '../../../../src/shared/figures/svg/style';
import { Budget } from '../../../../src/shared/figures/svg/budget';
import { parseXml, type XmlElement } from '../../../../src/shared/figures/svg/xml';
import { near } from './svgTestKit';

function rgba(c: ReturnType<typeof parseColor>): number[] {
  assert.ok(c && c !== 'currentColor', 'a colour');
  const x = c as Rgba;
  return [x.r, x.g, x.b, x.a].map((v) => Math.round(v * 255));
}

function el(src: string): XmlElement {
  return parseXml(src, new Budget({ timeMs: 1000, memoryBytes: 1 << 24 }), () => undefined);
}

describe('SVG colours and styles', () => {
  it('reads every colour syntax', () => {
    assert.deepEqual(rgba(parseColor('#f00')), [255, 0, 0, 255]);
    assert.deepEqual(rgba(parseColor('#f008')), [255, 0, 0, 136]);
    assert.deepEqual(rgba(parseColor('#00FF00')), [0, 255, 0, 255]);
    assert.deepEqual(rgba(parseColor('#0000ff80')), [0, 0, 255, 128]);
    assert.deepEqual(rgba(parseColor('rgb(10, 20, 30)')), [10, 20, 30, 255]);
    assert.deepEqual(rgba(parseColor('rgb(100%, 50%, 0%)')), [255, 128, 0, 255]);
    assert.deepEqual(rgba(parseColor('rgba(10,20,30,0.5)')), [10, 20, 30, 128]);
    assert.deepEqual(rgba(parseColor('rgb(10 20 30 / 50%)')), [10, 20, 30, 128]);
    assert.deepEqual(rgba(parseColor('hsl(120, 100%, 50%)')), [0, 255, 0, 255]);
    assert.deepEqual(rgba(parseColor('hsla(240deg 100% 25% / 0.25)')), [0, 0, 128, 64]);
    assert.deepEqual(rgba(parseColor('RebeccaPurple')), [102, 51, 153, 255]);
    assert.deepEqual(rgba(parseColor(' lightgoldenrodyellow ')), [250, 250, 210, 255]);
    assert.deepEqual(rgba(parseColor('transparent')), [0, 0, 0, 0]);
    assert.deepEqual(rgba(parseColor('rgb(300, -5, 0)')), [255, 0, 0, 255]);
    assert.equal(parseColor('currentColor'), 'currentColor');
    for (const bad of ['', 'none', '#12', '#gggggg', 'rgb(1,2)', 'notacolour', 'url(#a)']) assert.equal(parseColor(bad), undefined, bad);
  });

  it('reads lengths in every unit, px being the user unit (96 px = 72 bp = 1 in)', () => {
    assert.equal(parseLength('10', 0), 10);
    assert.equal(parseLength('10px', 0), 10);
    assert.equal(parseLength('1in', 0), 96);
    near(parseLength('72pt', 0) as number, 96, 1e-9);
    near(parseLength('25.4mm', 0) as number, 96, 1e-9);
    near(parseLength('2.54cm', 0) as number, 96, 1e-9);
    assert.equal(parseLength('1pc', 0), 16);
    assert.equal(parseLength('50%', 300), 150);
    assert.equal(parseLength('2em', 0, 12), 24);
    assert.equal(parseLength('2ex', 0, 12), 12);
    assert.equal(parseLength('1e2', 0), 100);
    assert.equal(parseLength('10 px', 0), 10);
    assert.equal(parseLength('ten', 0), undefined);
    assert.equal(parseLength(undefined, 0), undefined);
  });

  it('reads declarations with !important and comments', () => {
    assert.deepEqual(parseDeclarations('fill: red; /* c */ stroke:blue !important;;opacity:.5'), [
      { name: 'fill', value: 'red', important: false },
      { name: 'stroke', value: 'blue', important: true },
      { name: 'opacity', value: '.5', important: false },
    ]);
    assert.deepEqual(parseDeclarations('font-family: "a;b", serif'), [{ name: 'font-family', value: '"a;b", serif', important: false }]);
  });

  it('matches type, class and id selectors and orders by specificity, then source order', () => {
    const sheet = parseStyleSheet(`
      rect { fill: red }
      .a { fill: green }
      #x { fill: blue }
      rect.a { stroke: black }
      .a.b { opacity: 0.5 }
      * { stroke-width: 3 }
      g > rect { fill: pink }
      @media print { rect { fill: gray } }
      circle, .c { fill: yellow }
    `);
    assert.ok(sheet.skipped.includes('g > rect'));
    assert.ok(sheet.skipped.includes('@media'));
    const values = (type: string, id: string | undefined, cls: string | undefined, style?: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const d of cascade(sheet, type, id, cls, style)) out[d.name] = d.value;
      return out;
    };
    assert.equal(values('rect', undefined, undefined).fill, 'red');
    assert.equal(values('rect', undefined, 'a').fill, 'green');
    assert.equal(values('rect', 'x', 'a').fill, 'blue');
    assert.equal(values('rect', undefined, 'a').stroke, 'black');
    assert.equal(values('path', undefined, 'a b').opacity, '0.5');
    assert.equal(values('path', undefined, 'a').opacity, undefined);
    assert.equal(values('path', undefined, undefined)['stroke-width'], '3');
    assert.equal(values('circle', undefined, undefined).fill, 'yellow');
    assert.equal(values('path', undefined, 'c').fill, 'yellow');
    // The style attribute beats the sheet; !important in the sheet beats a plain style attribute.
    assert.equal(values('rect', 'x', undefined, 'fill: orange').fill, 'orange');
    const imp = parseStyleSheet('rect { fill: red !important }');
    assert.equal(cascade(imp, 'rect', undefined, undefined, 'fill: blue').pop()?.value, 'red');
    assert.equal(cascade(imp, 'rect', undefined, undefined, 'fill: blue !important').pop()?.value, 'blue');
  });

  it('applies presentation attributes below the sheet and the style attribute', () => {
    const sheet = parseStyleSheet('.s { stroke: green }');
    const e = el('<rect fill="red" stroke="red" class="s" style="fill: blue" opacity="0.5" x="1" font="bold 12px serif"/>');
    const spec = specifiedValues(e, sheet);
    assert.equal(spec.get('fill'), 'blue');
    assert.equal(spec.get('stroke'), 'green');
    assert.equal(spec.get('opacity'), '0.5');
    assert.equal(spec.get('x'), undefined, 'x is not a style property');
    const sh = specifiedValues(el('<text style="font: italic bold 12px/1.5 Helvetica, sans-serif"/>'), undefined);
    assert.equal(sh.get('font-size'), '12px');
    assert.equal(sh.get('font-style'), 'italic');
    assert.equal(sh.get('font-weight'), 'bold');
    assert.equal(sh.get('line-height'), '1.5');
    assert.equal(sh.get('font-family'), 'Helvetica, sans-serif');
  });

  it('computes inherited and non-inherited properties, inherit, currentColor and bad values', () => {
    const vp = { w: 100, h: 100 };
    const warn = (): void => undefined;
    const parent = computeStyle(initialStyle(), new Map([['fill', 'red'], ['opacity', '0.5'], ['color', 'green'], ['stroke-width', '4'], ['font-size', '20px']]), vp, warn);
    const child = computeStyle(parent, new Map([['stroke', 'currentColor']]), vp, warn);
    assert.equal(child.fill.kind, 'color');
    assert.equal(child.opacity, 1, 'opacity is not inherited');
    assert.equal(child.strokeWidth, 4, 'stroke-width is inherited');
    assert.deepEqual(child.stroke, { kind: 'color', color: { r: 0, g: 128 / 255, b: 0, a: 1 } });
    const inh = computeStyle(parent, new Map([['opacity', 'inherit']]), vp, warn);
    assert.equal(inh.opacity, 0.5);
    const bad = computeStyle(parent, new Map([['fill', 'nonsense'], ['stroke-width', '-1'], ['fill-opacity', '2'], ['stroke-width', 'x']]), vp, warn);
    assert.equal(bad.fill.kind, 'color', 'an invalid fill keeps the inherited one');
    assert.equal(bad.strokeWidth, 4);
    assert.equal(bad.fillOpacity, 1, 'opacity values are clamped');
    const em = computeStyle(parent, new Map([['font-size', '2em'], ['stroke-width', '50%']]), vp, warn);
    assert.equal(em.fontSize, 40);
    near(em.strokeWidth, 50, 1e-9, '50% of the normalized diagonal');
    const dash = computeStyle(initialStyle(), new Map([['stroke-dasharray', '1, 2, 3']]), vp, warn);
    assert.deepEqual(dash.strokeDasharray, [1, 2, 3, 1, 2, 3], 'an odd list is repeated');
    assert.deepEqual(computeStyle(initialStyle(), new Map([['stroke-dasharray', '0 0']]), vp, warn).strokeDasharray, []);
    assert.deepEqual(computeStyle(initialStyle(), new Map([['stroke-dasharray', '1 -2']]), vp, warn).strokeDasharray, []);
    const url = computeStyle(initialStyle(), new Map([['fill', 'url(#g) blue']]), vp, warn);
    assert.equal(url.fill.kind, 'url');
    assert.equal(url.fill.kind === 'url' && url.fill.id, 'g');
    assert.equal(url.fill.kind === 'url' && url.fill.fallback?.kind, 'color');
    const ps = computeStyle(initialStyle(), new Map([['paint-order', 'stroke fill markers']]), vp, warn);
    assert.equal(ps.paintOrderStrokeFirst, true);
  });

  it('reports properties it does not draw', () => {
    const seen: string[] = [];
    computeStyle(initialStyle(), new Map([['filter', 'url(#f)'], ['mask', 'url(#m)'], ['mix-blend-mode', 'multiply']]), { w: 1, h: 1 }, (w) => seen.push(w));
    assert.deepEqual(seen.sort(), ['filter', 'mask', 'mix-blend-mode']);
  });
});
