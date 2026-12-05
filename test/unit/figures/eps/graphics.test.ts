// EPS graphics: paths in device space, CTM, strokes, clips, colours and colour spaces.

import * as assert from 'node:assert/strict';
import type { Segment } from '../../../../src/shared/figures/displayList';
import { figure, opsOf, round, st } from './helpers';

const pts = (path: Segment[]): string =>
  path
    .map((s) => (s.op === 'Z' ? 'Z' : s.op === 'C' ? `C${round(s.x, 2)},${round(s.y, 2)}` : `${s.op} ${round(s.x, 2)},${round(s.y, 2)}`))
    .join(' ');

describe('EPS graphics: paths and the CTM', () => {
  it('fills a path in device space, through translate and scale', () => {
    const f = figure('10 20 translate 2 2 scale newpath 0 0 moveto 5 0 lineto 5 5 lineto closepath 0.5 setgray fill');
    const fills = opsOf(f, 'fill');
    assert.equal(fills.length, 1);
    assert.equal(pts(fills[0].path), 'M 10,20 L 20,20 L 20,30 Z');
    assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'gray', v: [0.5] } });
    assert.equal(fills[0].rule, 'nonzero');
  });

  it('relative moves, rotate, currentpoint in user space', () => {
    assert.equal(st('90 rotate 1 2 moveto 1 0 rlineto currentpoint'), '2.0 2.0');
    const f = figure('90 rotate 0 0 moveto 10 0 rlineto stroke');
    assert.equal(pts(opsOf(f, 'stroke')[0].path), 'M 0,0 L 0,10');
  });

  it('arcs become Beziers of at most 90 degrees', () => {
    const f = figure('newpath 50 50 10 0 360 arc fill');
    const p = opsOf(f, 'fill')[0].path;
    assert.equal(p.filter((s) => s.op === 'C').length, 4);
    assert.equal(pts(p.slice(0, 1)), 'M 60,50');
    const g = figure('newpath 0 0 moveto 50 50 10 90 0 arcn stroke');
    assert.equal(pts(opsOf(g, 'stroke')[0].path).split(' ').slice(0, 4).join(' '), 'M 0,0 L 50,60');
  });

  it('arcto gives the tangent points', () => {
    assert.equal(st('0 0 moveto 10 0 10 10 2 arcto 4 { round cvi 4 1 roll } repeat'), '8 0 10 2');
  });

  it('pathbbox and pathforall in user space', () => {
    assert.equal(st('2 2 scale 1 1 moveto 3 4 lineto pathbbox'), '1.0 1.0 3.0 4.0');
    assert.equal(st('0 0 moveto 1 1 lineto closepath {(m)} {(l)} {(c)} {(z)} pathforall'), '0.0 0.0 (m) 1.0 1.0 (l) (z)');
  });

  it('flattenpath turns curves into lines; reversepath turns subpaths around', () => {
    const f = figure('0 0 moveto 0 10 10 10 10 0 curveto flattenpath stroke 0 0 moveto 1 0 lineto 1 1 lineto reversepath stroke');
    const [a, b] = opsOf(f, 'stroke');
    assert.ok(a.path.every((s) => s.op !== 'C'));
    assert.equal(pts(b.path), 'M 1,1 L 1,0 L 0,0');
  });

  it('lineto without a current point is nocurrentpoint', () => {
    assert.equal(st('{ 1 1 lineto } stopped'), '1 1 lineto true');
  });

  it('matrix operators', () => {
    assert.equal(st('matrix currentmatrix 0 get'), '1.0');
    assert.equal(st('[2 0 0 2 5 5] [1 0 0 1 1 1] matrix concatmatrix aload pop'), '2.0 0.0 0.0 2.0 6.0 6.0');
    assert.equal(st('[2 0 0 4 0 0] matrix invertmatrix aload pop'), '0.5 0.0 0.0 0.25 0.0 0.0');
    assert.equal(st('3 4 scale 1 1 transform 1 1 dtransform 3 4 itransform 3 4 idtransform'), '3.0 4.0 3.0 4.0 1.0 1.0 1.0 1.0');
    assert.equal(st('1 2 matrix translate aload pop 6 1 roll 5 { pop } repeat'), '2.0');
  });
});

describe('EPS graphics: strokes', () => {
  it('a rotation and uniform scale scales width and dashes', () => {
    const f = figure('2 2 scale 3 setlinewidth 1 setlinecap 2 setlinejoin 5 setmiterlimit [1 2] 0.5 setdash 0 0 moveto 10 0 lineto stroke');
    const s = opsOf(f, 'stroke')[0];
    assert.deepEqual(s.style, { width: 6, cap: 1, join: 2, miterLimit: 5, dash: [2, 4], dashPhase: 1 });
    assert.equal(pts(s.path), 'M 0,0 L 20,0');
  });

  it('a non-uniform CTM strokes in user space under a transform', () => {
    const f = figure('1 3 scale 0 0 moveto 10 10 lineto stroke');
    const kinds = f.ops.map((o) => o.op).join(' ');
    assert.equal(kinds, 'save transform stroke restore');
    const t = opsOf(f, 'transform')[0];
    assert.deepEqual(t.m, [1, 0, 0, 3, 0, 0]);
    assert.equal(pts(opsOf(f, 'stroke')[0].path), 'M 0,0 L 10,10');
  });

  it('rectfill and rectstroke keep the current path', () => {
    const f = figure('0 0 moveto 1 1 lineto 10 10 20 30 rectfill [0 0 5 5 10 10 5 5] rectfill 0 0 5 5 rectstroke stroke');
    assert.equal(opsOf(f, 'fill').length, 2);
    assert.equal(pts(opsOf(f, 'fill')[0].path), 'M 10,10 L 30,10 L 30,40 L 10,40 Z');
    const strokes = opsOf(f, 'stroke');
    assert.equal(strokes.length, 2);
    assert.equal(pts(strokes[1].path), 'M 0,0 L 1,1');
  });

  it('setdash with zeros is solid; currentdash returns it', () => {
    assert.equal(st('[3 1] 2 setdash currentdash exch length'), '2.0 2');
  });
});

describe('EPS graphics: clipping follows gsave/grestore and initclip', () => {
  it('clip is undone by grestore', () => {
    const f = figure('gsave 0 0 10 10 rectclip 0 0 100 100 rectfill grestore 0 0 50 50 rectfill');
    assert.deepEqual(
      f.ops.map((o) => o.op),
      ['save', 'clip', 'fill', 'restore', 'fill'],
    );
  });

  it('nested clips, then initclip', () => {
    const f = figure('0 0 50 50 rectclip 10 10 50 50 rectclip 0 0 1 1 rectfill initclip 0 0 1 1 rectfill');
    assert.deepEqual(
      f.ops.map((o) => o.op),
      ['save', 'clip', 'save', 'clip', 'fill', 'restore', 'restore', 'fill'],
    );
  });

  it('eoclip keeps its rule; a clip without paint emits nothing', () => {
    const f = figure('0 0 moveto 10 0 lineto 0 10 lineto closepath eoclip newpath 0 0 5 5 rectfill gsave 1 1 1 1 rectclip grestore');
    assert.equal(opsOf(f, 'clip')[0].rule, 'evenodd');
    assert.equal(opsOf(f, 'clip').length, 1);
    assert.equal(f.ops[f.ops.length - 1].op, 'restore');
  });

  it('clippath gives the page box when nothing clips', () => {
    assert.equal(st('clippath pathbbox'), '0.0 0.0 612.0 792.0');
  });

  it('every save is balanced by a restore', () => {
    const f = figure('gsave 0 0 9 9 rectclip gsave 1 1 5 5 rectclip 0 0 1 1 rectfill');
    const saves = f.ops.filter((o) => o.op === 'save').length;
    assert.equal(saves, f.ops.filter((o) => o.op === 'restore').length);
  });
});

describe('EPS graphics: colours', () => {
  const fillColor = (src: string): unknown => opsOf(figure(`${src} 0 0 1 1 rectfill`), 'fill')[0].paint;

  it('gray, RGB, CMYK and HSB', () => {
    assert.deepEqual(fillColor('0.25 setgray'), { kind: 'color', color: { space: 'gray', v: [0.25] } });
    assert.deepEqual(fillColor('1 0 0.5 setrgbcolor'), { kind: 'color', color: { space: 'rgb', v: [1, 0, 0.5] } });
    assert.deepEqual(fillColor('0 1 0 0.2 setcmykcolor'), { kind: 'color', color: { space: 'cmyk', v: [0, 1, 0, 0.2] } });
    assert.deepEqual(fillColor('0 1 1 sethsbcolor'), { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
    assert.deepEqual(fillColor('2 setgray'), { kind: 'color', color: { space: 'gray', v: [1] } });
  });

  it('current colours convert between spaces', () => {
    assert.equal(st('1 0 0 setrgbcolor currentgray 100 mul round cvi'), '30');
    assert.equal(st('0 0 1 setrgbcolor currenthsbcolor 3 { 100 mul round cvi 3 1 roll } repeat'), '67 100 100');
    assert.equal(st('0.5 setgray currentrgbcolor'), '0.5 0.5 0.5');
  });

  it('setcolorspace and setcolor: device spaces and Indexed', () => {
    assert.deepEqual(fillColor('/DeviceRGB setcolorspace 0 1 0 setcolor'), { kind: 'color', color: { space: 'rgb', v: [0, 1, 0] } });
    assert.deepEqual(fillColor('[/Indexed /DeviceRGB 1 <FF0000 0000FF>] setcolorspace 1 setcolor'), {
      kind: 'color',
      color: { space: 'rgb', v: [0, 0, 1] },
    });
    assert.deepEqual(fillColor('[/Indexed /DeviceGray 3 { 3 div }] setcolorspace 3 setcolor'), {
      kind: 'color',
      color: { space: 'gray', v: [1] },
    });
    assert.equal(st('[/DeviceCMYK] setcolorspace currentcolor'), '0.0 0.0 0.0 1.0');
  });

  it('Separation runs its tint transform into the alternate space and warns', () => {
    const f = figure('[/Separation /Gold /DeviceCMYK { dup 0.5 mul exch 0 exch 0 } ] setcolorspace 0.8 setcolor 0 0 1 1 rectfill');
    assert.deepEqual(opsOf(f, 'fill')[0].paint, { kind: 'color', color: { space: 'cmyk', v: [0.4, 0, 0.8, 0] } });
    assert.ok(f.warnings.some((w) => /spot colours/.test(w.message)));
  });

  it('a /None separation paints nothing', () => {
    const f = figure('[/Separation /None /DeviceGray {}] setcolorspace 1 setcolor 0 0 1 1 rectfill');
    assert.equal(opsOf(f, 'fill').length, 0);
  });

  it('gstate objects keep and bring back a state', () => {
    assert.equal(st('2 setlinewidth gstate 5 setlinewidth setgstate currentlinewidth'), '2.0');
    assert.equal(st('2 setlinewidth gsave 5 setlinewidth grestoreall currentlinewidth'), '2.0');
    assert.equal(st('3 setlinewidth initgraphics currentlinewidth'), '1.0');
  });
});

describe('EPS graphics: determinism', () => {
  it('the same file gives the same figure', () => {
    const src = '1 0 0 setrgbcolor 0 0 moveto 50 50 20 0 270 arc closepath gsave fill grestore stroke 5 srand rand 100 mod 0 moveto 0 0 lineto stroke';
    assert.deepEqual(figure(src), figure(src));
  });
});

describe('EPS graphics: forms and transparency extensions', () => {
  it('execform runs the PaintProc under the form matrix, clipped to its box', () => {
    const f = figure('<< /FormType 1 /BBox [0 0 10 10] /Matrix [2 0 0 2 5 5] /PaintProc { pop 0 0 20 20 rectfill } >> execform');
    assert.deepEqual(f.ops.map((o) => o.op), ['save', 'clip', 'fill', 'restore']);
    assert.equal(pts(opsOf(f, 'clip')[0].path), 'M 5,5 L 25,5 L 25,25 L 5,25 Z');
  });

  it('.setfillconstantalpha and .setstrokeconstantalpha give op opacities', () => {
    const f = figure('/.setfillconstantalpha where { pop 0.5 .setfillconstantalpha 0.25 .setstrokeconstantalpha } if 0 0 5 5 rectfill 0 0 moveto 5 5 lineto stroke');
    assert.equal(opsOf(f, 'fill')[0].alpha, 0.5);
    assert.equal(opsOf(f, 'stroke')[0].alpha, 0.25);
  });
});

describe('EPS graphics: nulldevice', () => {
  it('draws nothing until the graphics state is restored', () => {
    const f = figure('gsave nulldevice 0 0 5 5 rectfill grestore 0 0 1 1 rectfill');
    assert.equal(opsOf(f, 'fill').length, 1);
  });
});

describe('EPS graphics: clipsave and cliprestore', () => {
  it('bring back the clip without the rest of the graphics state', () => {
    const f = figure('clipsave 0 0 5 5 rectclip 3 setlinewidth 0 0 1 1 rectfill cliprestore currentlinewidth 3 eq { 0 0 2 2 rectfill } if');
    assert.deepEqual(f.ops.map((o) => o.op), ['save', 'clip', 'fill', 'restore', 'fill']);
  });
});
