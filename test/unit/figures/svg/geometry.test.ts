// Geometry of the SVG converter (src/shared/figures/svg/geometry.ts): the path data grammar, arcs as Beziers,
// transform lists, shapes, boxes, and viewBox placement (render.ts).

import * as assert from 'node:assert/strict';
import type { Matrix, Segment } from '../../../../src/shared/figures/displayList';
import {
  apply,
  arcToCubics,
  ellipsePath,
  invert,
  multiply,
  parseNumberList,
  parsePath,
  parseTransform,
  pathBox,
  rectPath,
  reversePath,
  signedArea,
} from '../../../../src/shared/figures/svg/geometry';
import { parseViewBox, viewBoxTransform } from '../../../../src/shared/figures/svg/render';
import { near, pathText } from './svgTestKit';

function matrixNear(a: Matrix, b: Matrix, tol = 1e-9): void {
  for (let i = 0; i < 6; i++) near(a[i], b[i], tol, `matrix[${i}] of ${a.join(',')} vs ${b.join(',')}`);
}

describe('SVG geometry', () => {
  describe('path data', () => {
    it('reads every command, absolute and relative, into M, L, C and Z', () => {
      assert.equal(pathText(parsePath('M10 20 L30 40 H50 V60 Z').segments), 'M 10 20 L 30 40 L 50 40 L 50 60 Z');
      assert.equal(pathText(parsePath('m10 20 l5 5 h5 v-5 z').segments), 'M 10 20 L 15 25 L 20 25 L 20 20 Z');
      assert.equal(pathText(parsePath('M 0 0 C1 2 3 4 5 6 c1 1 2 2 3 3').segments), 'M 0 0 C 1 2 3 4 5 6 C 6 7 7 8 8 9');
      // S reflects the previous cubic's second control point.
      assert.equal(pathText(parsePath('M 0 0 C0 10 10 10 10 0 S20 -10 20 0').segments), 'M 0 0 C 0 10 10 10 10 0 C 10 -10 20 -10 20 0');
      // S after a non-cubic uses the current point.
      assert.equal(pathText(parsePath('M 0 0 L5 5 S10 10 20 0').segments), 'M 0 0 L 5 5 C 5 5 10 10 20 0');
      // Q becomes a cubic with control points 2/3 of the way to the quadratic one; T reflects it.
      assert.equal(pathText(parsePath('M 0 0 Q30 30 60 0 T120 0').segments), 'M 0 0 C 20 20 40 20 60 0 C 80 -20 100 -20 120 0');
      assert.equal(pathText(parsePath('M 0 0 q30 30 60 0 t60 0').segments), 'M 0 0 C 20 20 40 20 60 0 C 80 -20 100 -20 120 0');
    });

    it('takes extra coordinates after M as lines, and reads compact numbers', () => {
      assert.equal(pathText(parsePath('M 1,2 3,4 5,6').segments), 'M 1 2 L 3 4 L 5 6');
      assert.equal(pathText(parsePath('m1 2 3 4').segments), 'M 1 2 L 4 6');
      assert.equal(pathText(parsePath('M.5.5L-1-2l1e1,2E-1').segments), 'M 0.5 0.5 L -1 -2 L 9 -1.8');
      assert.equal(pathText(parsePath('M 0,0L1.5.5').segments), 'M 0 0 L 1.5 0.5');
    });

    it('starts a new subpath at the closed one\'s start after Z', () => {
      assert.equal(pathText(parsePath('M10 10 L20 10 Z L30 30').segments), 'M 10 10 L 20 10 Z M 10 10 L 30 30');
      assert.equal(pathText(parsePath('M10 10 l10 0 z m5 5 l1 1').segments), 'M 10 10 L 20 10 Z M 15 15 L 16 16');
    });

    it('reads arc flags written with no separator', () => {
      const a = parsePath('M 0 0 a10 10 0 00 20 0').segments;
      const b = parsePath('M 0 0 a10 10 0 0 0 20 0').segments;
      assert.equal(pathText(a), pathText(b));
      const c = parsePath('M 0 0 a10 10 0 1120 0').segments;
      assert.equal(c[c.length - 1].op, 'C');
      assert.equal(pathText([c[c.length - 1]]).split(' ').slice(-2).join(' '), '20 0');
    });

    it('draws up to an error and says where it stopped', () => {
      const r = parsePath('M 0 0 L10 10 L20 x L30 30');
      assert.equal(pathText(r.segments), 'M 0 0 L 10 10');
      assert.match(r.error ?? '', /lineto needs two numbers/);
      assert.match(parsePath('L10 10').error ?? '', /does not start with a moveto/);
      assert.match(parsePath('M 0 0 A1 1 0 2 0 5 5').error ?? '', /arc needs seven values/);
      assert.equal(parsePath('').segments.length, 0);
    });
  });

  describe('arcs', () => {
    function endsAndRadius(segs: Segment[], cx: number, cy: number, r: number): void {
      // Every curve end and a few curve points lie on the circle.
      for (const s of segs) {
        if (s.op !== 'C') continue;
        near(Math.hypot(s.x - cx, s.y - cy), r, 1e-9, 'end on circle');
      }
    }

    it('turns a half circle into two quarter Beziers through the right centre', () => {
      const out: Segment[] = [];
      arcToCubics(0, 0, 10, 10, 0, false, true, 20, 0, out);
      assert.equal(out.length, 2);
      endsAndRadius(out, 10, 0, 10);
      const last = out[1] as Extract<Segment, { op: 'C' }>;
      assert.equal(last.x, 20);
      assert.equal(last.y, 0);
      // sweep=1 goes the positive-angle way: in SVG's y-down space, through (10, -10).
      const mid = out[0] as Extract<Segment, { op: 'C' }>;
      near(mid.x, 10, 1e-9);
      near(mid.y, -10, 1e-9);
    });

    it('picks the large arc and the sweep direction from the flags', () => {
      const small: Segment[] = [];
      arcToCubics(0, 0, 10, 10, 0, false, false, 10, 10, small);
      const large: Segment[] = [];
      arcToCubics(0, 0, 10, 10, 0, true, false, 10, 10, large);
      assert.equal(small.length, 1);
      assert.equal(large.length, 3);
      // With sweep 0 (negative angles) the small arc's centre is (10, 0); the large one's is (0, 10).
      endsAndRadius(small, 10, 0, 10);
      endsAndRadius(large, 0, 10, 10);
    });

    it('scales radii up when they cannot reach, and draws a line for a zero radius', () => {
      const out: Segment[] = [];
      arcToCubics(0, 0, 1, 1, 0, false, true, 20, 0, out);
      endsAndRadius(out, 10, 0, 10);
      const line: Segment[] = [];
      arcToCubics(0, 0, 0, 5, 0, false, true, 20, 0, line);
      assert.deepEqual(line, [{ op: 'L', x: 20, y: 0 }]);
      const none: Segment[] = [];
      arcToCubics(5, 5, 3, 3, 0, false, true, 5, 5, none);
      assert.equal(none.length, 0);
    });

    it('rotates the ellipse by the x-axis-rotation', () => {
      const out: Segment[] = [];
      // An ellipse rx=20, ry=10 rotated 90 degrees: from (0,0) to (0,40) is a half ellipse along y.
      arcToCubics(0, 0, 20, 10, 90, false, true, 0, 40, out);
      const xs = out.map((s) => (s as { x: number }).x);
      near(Math.max(...xs.map(Math.abs)), 10, 1e-9, 'half width is ry');
    });

    it('keeps a Bezier quarter close to the circle (error under 0.03 % of r)', () => {
      const out: Segment[] = [];
      arcToCubics(10, 0, 10, 10, 0, false, true, 0, 10, out);
      const c = out[0] as Extract<Segment, { op: 'C' }>;
      for (let t = 0; t <= 1; t += 0.05) {
        const u = 1 - t;
        const x = u * u * u * 10 + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * c.x;
        const y = u * u * u * 0 + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * c.y;
        assert.ok(Math.abs(Math.hypot(x, y) - 10) < 0.003, `t=${t}`);
      }
    });
  });

  describe('transforms', () => {
    it('reads each transform and composes the list right to left', () => {
      matrixNear(parseTransform('translate(10)') as Matrix, [1, 0, 0, 1, 10, 0]);
      matrixNear(parseTransform('translate(10,20)') as Matrix, [1, 0, 0, 1, 10, 20]);
      matrixNear(parseTransform('scale(2)') as Matrix, [2, 0, 0, 2, 0, 0]);
      matrixNear(parseTransform('scale(2 3)') as Matrix, [2, 0, 0, 3, 0, 0]);
      matrixNear(parseTransform('matrix(1 2 3 4 5 6)') as Matrix, [1, 2, 3, 4, 5, 6]);
      matrixNear(parseTransform('rotate(90)') as Matrix, [0, 1, -1, 0, 0, 0], 1e-12);
      matrixNear(parseTransform('skewX(45)') as Matrix, [1, 0, 1, 1, 0, 0], 1e-12);
      matrixNear(parseTransform('skewY(45)') as Matrix, [1, 1, 0, 1, 0, 0], 1e-12);
      // translate then scale: points are scaled first.
      const m = parseTransform('translate(10, 0) scale(2)') as Matrix;
      assert.deepEqual(apply(m, 1, 1), [12, 2]);
      // rotate about a centre keeps the centre fixed.
      const r = parseTransform('rotate(90 5 5)') as Matrix;
      const [x, y] = apply(r, 5, 5);
      near(x, 5, 1e-12);
      near(y, 5, 1e-12);
      const [x2, y2] = apply(r, 10, 5);
      near(x2, 5, 1e-12);
      near(y2, 10, 1e-12);
      matrixNear(parseTransform(' translate(1,2),scale(3) ') as Matrix, [3, 0, 0, 3, 1, 2]);
      matrixNear(parseTransform('') as Matrix, [1, 0, 0, 1, 0, 0]);
    });

    it('rejects a broken list', () => {
      assert.equal(parseTransform('translate(1,2'), undefined);
      assert.equal(parseTransform('rotate(1,2)'), undefined);
      assert.equal(parseTransform('matrix(1 2 3)'), undefined);
      assert.equal(parseTransform('wobble(3)'), undefined);
    });

    it('multiplies and inverts', () => {
      const a: Matrix = [2, 1, -1, 3, 5, 7];
      const inv = invert(a) as Matrix;
      matrixNear(multiply(a, inv), [1, 0, 0, 1, 0, 0], 1e-12);
      assert.equal(invert([1, 2, 2, 4, 0, 0]), undefined);
    });
  });

  describe('shapes and boxes', () => {
    it('draws rectangles with and without rounded corners, and ellipses as four Beziers', () => {
      assert.equal(pathText(rectPath(1, 2, 3, 4, 0, 0)), 'M 1 2 L 4 2 L 4 6 L 1 6 Z');
      const rounded = rectPath(0, 0, 10, 10, 20, 2);
      assert.equal(rounded.filter((s) => s.op === 'C').length, 4);
      // rx is clamped to half the width.
      assert.equal(pathText([rounded[0]]), 'M 5 0');
      const e = ellipsePath(0, 0, 2, 1);
      assert.equal(e.filter((s) => s.op === 'C').length, 4);
      assert.deepEqual(pathBox(e), [-2, -1, 2, 1]);
    });

    it('finds the tight box of curves, not of their control points', () => {
      const p = parsePath('M 0 0 C0 10 10 10 10 0').segments;
      const b = pathBox(p);
      near(b[3], 7.5, 1e-9, 'curve top');
      assert.equal(b[0], 0);
      assert.equal(b[2], 10);
      const scaled = pathBox(p, [2, 0, 0, 2, 1, 1]);
      near(scaled[3], 16, 1e-9);
    });

    it('reverses subpaths and measures their direction', () => {
      const sq = rectPath(0, 0, 10, 10, 0, 0);
      assert.ok(signedArea(sq) > 0);
      const rev = reversePath(sq);
      assert.ok(signedArea(rev) < 0);
      near(Math.abs(signedArea(rev)), 100, 1e-9);
      assert.equal(pathText(rev), 'M 0 10 L 10 10 L 10 0 L 0 0 Z');
    });

    it('reads number lists', () => {
      assert.deepEqual(parseNumberList('1,2 3-4.5.5'), [1, 2, 3, -4.5, 0.5]);
      assert.equal(parseNumberList('1 x'), undefined);
    });
  });

  describe('viewBox and preserveAspectRatio', () => {
    it('places the viewBox in the viewport for every alignment and for meet and slice', () => {
      const vb = parseViewBox('0 0 100 50') as [number, number, number, number];
      matrixNear(viewBoxTransform(vb, undefined, 200, 200), [2, 0, 0, 2, 0, 50]);
      matrixNear(viewBoxTransform(vb, 'xMinYMin meet', 200, 200), [2, 0, 0, 2, 0, 0]);
      matrixNear(viewBoxTransform(vb, 'xMaxYMax', 200, 200), [2, 0, 0, 2, 0, 100]);
      matrixNear(viewBoxTransform(vb, 'xMidYMid slice', 200, 200), [4, 0, 0, 4, -100, 0]);
      matrixNear(viewBoxTransform(vb, 'none', 200, 200), [2, 0, 0, 4, 0, 0]);
      matrixNear(viewBoxTransform([10, 20, 100, 50], 'none', 100, 50), [1, 0, 0, 1, -10, -20]);
      assert.equal(parseViewBox('0 0 0 10'), undefined);
      assert.equal(parseViewBox('0 0 10'), undefined);
    });
  });
});
