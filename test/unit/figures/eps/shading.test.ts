// EPS shading and patterns: shfill types 2 and 3 as gradients, functions, meshes, shading and tiling patterns.

import * as assert from 'node:assert/strict';
import type { Paint } from '../../../../src/shared/figures/displayList';
import { figure, opsOf, round } from './helpers';

const AXIAL = '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 100 0] /Extend [true false] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> >>';

describe('EPS shading', () => {
  it('shfill type 2 becomes one axial gradient fill under the clip', () => {
    const f = figure(`0 0 50 50 rectclip 2 2 scale ${AXIAL} shfill`);
    const fills = opsOf(f, 'fill');
    assert.equal(fills.length, 1);
    const p = fills[0].paint as Extract<Paint, { kind: 'axial' }>;
    assert.equal(p.kind, 'axial');
    assert.deepEqual(p.coords, [0, 0, 100, 0]);
    assert.deepEqual(p.matrix, [2, 0, 0, 2, 0, 0]);
    assert.deepEqual(p.extend, [true, false]);
    // A linear function needs only its two ends.
    assert.equal(p.stops.length, 2);
    assert.deepEqual(p.stops[0].color, { space: 'rgb', v: [1, 0, 0] });
    assert.deepEqual(p.stops[1].color, { space: 'rgb', v: [0, 0, 1] });
    assert.deepEqual(f.ops.map((o) => o.op), ['save', 'clip', 'fill', 'restore']);
  });

  it('radial shading with a stitching function', () => {
    const f = figure(
      '<< /ShadingType 3 /ColorSpace /DeviceGray /Coords [50 50 0 50 50 40] /Function << /FunctionType 3 /Domain [0 1] /Bounds [0.5] /Encode [0 1 0 1] /Functions [ << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> << /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >> ] >> >> shfill',
    );
    const p = opsOf(f, 'fill')[0].paint as Extract<Paint, { kind: 'radial' }>;
    assert.equal(p.kind, 'radial');
    assert.deepEqual(p.coords, [50, 50, 0, 50, 50, 40]);
    assert.deepEqual(
      p.stops.map((s) => [round(s.offset, 3), round(s.color.v[0], 3)]),
      [
        [0, 0],
        [0.5, 1],
        [1, 0],
      ],
    );
  });

  it('a sampled function (type 0)', () => {
    const f = figure(
      '<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 1 0] /Function << /FunctionType 0 /Domain [0 1] /Range [0 1] /Size [3] /BitsPerSample 8 /DataSource <00ff00> >> >> shfill',
    );
    const p = opsOf(f, 'fill')[0].paint as Extract<Paint, { kind: 'axial' }>;
    assert.deepEqual(
      p.stops.map((s) => [round(s.offset, 3), round(s.color.v[0], 3)]),
      [
        [0, 0],
        [0.5, 1],
        [1, 0],
      ],
    );
  });

  it('a shading pattern (PatternType 2) paints a fill with a gradient in pattern space', () => {
    const f = figure(`/p << /PatternType 2 /Shading ${AXIAL} >> [1 0 0 1 10 0] makepattern def 2 2 scale p setpattern 0 0 10 10 rectfill`);
    const p = opsOf(f, 'fill')[0].paint as Extract<Paint, { kind: 'axial' }>;
    assert.equal(p.kind, 'axial');
    // makepattern's matrix times the CTM of the time (identity): pattern space is translated by 10.
    assert.deepEqual(p.matrix, [1, 0, 0, 1, 10, 0]);
  });

  it('a type 4 triangle mesh becomes flat triangles', () => {
    const f = figure('<< /ShadingType 4 /ColorSpace /DeviceGray /DataSource [0 0 0 0  0 10 0 1  0 0 10 1] >> shfill');
    const fills = opsOf(f, 'fill');
    assert.ok(fills.length >= 1);
    assert.ok(fills.every((o) => o.paint.kind === 'color'));
  });

  it('a type 4 mesh from packed binary data (matplotlib style)', () => {
    // 3 vertices: flag 8 bits, x y 16 bits each over Decode [0 100 0 100], gray 8 bits.
    const verts = [
      [0, 0, 0, 0],
      [0, 65535, 0, 255],
      [0, 0, 65535, 255],
    ];
    const bytes: number[] = [];
    for (const [fl, x, y, c] of verts) bytes.push(fl, x >> 8, x & 255, y >> 8, y & 255, c);
    const hex = Buffer.from(bytes).toString('hex');
    const f = figure(`<< /ShadingType 4 /ColorSpace /DeviceGray /BitsPerCoordinate 16 /BitsPerComponent 8 /BitsPerFlag 8 /Decode [0 100 0 100 0 1] /DataSource <${hex}> >> shfill`);
    const fills = opsOf(f, 'fill');
    assert.ok(fills.length > 1);
    const xs = fills.flatMap((o) => o.path.flatMap((s) => (s.op === 'Z' ? [] : [s.x])));
    assert.equal(Math.max(...xs), 100);
  });

  it('a tiling pattern repeats its cell over the filled area', () => {
    const f = figure(
      '/pat << /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /PaintProc { pop 0 0 5 5 rectfill } >> matrix makepattern def pat setpattern 0 0 30 20 rectfill',
    );
    const transforms = opsOf(f, 'transform');
    assert.ok(transforms.length >= 6, `${transforms.length} tiles`);
    assert.equal(opsOf(f, 'fill').length, transforms.length);
    const saves = f.ops.filter((o) => o.op === 'save').length;
    assert.equal(saves, f.ops.filter((o) => o.op === 'restore').length);
  });

  it('an uncoloured tiling pattern takes the colour given with it', () => {
    const f = figure(
      '/pat << /PatternType 1 /PaintType 2 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /PaintProc { pop 0 0 5 5 rectfill } >> matrix makepattern def [/Pattern /DeviceRGB] setcolorspace 0 1 0 pat setcolor 0 0 10 10 rectfill',
    );
    const fills = opsOf(f, 'fill');
    assert.ok(fills.length >= 1);
    assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 1, 0] } });
  });
});
