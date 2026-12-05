// The SVG renderer (src/shared/figures/svg/render.ts) element by element: page size and units, shapes, paint,
// opacity, transforms, CSS, gradients, clip paths, <use> and <symbol>, nested viewports, markers, images and the
// elements it leaves out with a warning.

import * as assert from 'node:assert/strict';
import type { Op } from '../../../../src/shared/figures/displayList';
import { svgConverter } from '../../../../src/shared/figures/svg/index';
import { LIMITS, bytes, convert, dataUri, flat, isFailure, makePng, near, ofKind, painted, pathText, pt, svg } from './svgTestKit';

describe('SVG renderer', () => {
  describe('page and units', () => {
    it('makes the page the SVG size in points (px x 0.75) and maps the top left to the page top', () => {
      const fig = convert(svg('<rect x="0" y="0" width="10" height="10"/>', 'width="200" height="100"'));
      assert.deepEqual(fig.box, [0, 0, 150, 75]);
      const [{ m }] = painted(fig);
      assert.deepEqual(pt(m, 0, 0), [0, 75]);
      assert.deepEqual(pt(m, 200, 100), [150, 0]);
    });

    it('reads width and height in absolute units', () => {
      near(convert(svg('<rect width="1" height="1"/>', 'width="1in" height="2cm"')).box[2], 72, 1e-9);
      near(convert(svg('<rect width="1" height="1"/>', 'width="1in" height="2cm"')).box[3], (2 / 2.54) * 72, 1e-9);
      near(convert(svg('<rect width="1" height="1"/>', 'width="10pt" height="10mm"')).box[2], 10, 1e-9);
    });

    it('uses the viewBox for a missing or percentage size, and keeps its aspect ratio', () => {
      assert.deepEqual(convert(svg('<rect width="1" height="1"/>', 'viewBox="0 0 40 20"')).box, [0, 0, 30, 15]);
      assert.deepEqual(convert(svg('<rect width="1" height="1"/>', 'width="100%" height="100%" viewBox="0 0 40 20"')).box, [0, 0, 30, 15]);
      assert.deepEqual(convert(svg('<rect width="1" height="1"/>', 'width="80" viewBox="0 0 40 20"')).box, [0, 0, 60, 30]);
      // The viewBox scales the content into the viewport.
      const fig = convert(svg('<rect x="10" y="5" width="1" height="1"/>', 'width="80" height="40" viewBox="0 0 40 20"'));
      const [{ m }] = painted(fig);
      assert.deepEqual(pt(m, 10, 5), [15, 22.5]);
    });

    it('takes the drawing box as the page when the SVG has no size at all', () => {
      const fig = convert('<svg xmlns="http://www.w3.org/2000/svg"><rect x="10" y="10" width="20" height="40"/></svg>');
      assert.deepEqual(fig.box, [0, 0, 15, 30]);
      assert.ok(fig.warnings.some((w) => /no width and height/.test(w.message)));
    });

    it('in "drawing" area mode, crops to what is drawn, strokes included', () => {
      const fig = convert(svg('<rect x="10" y="20" width="40" height="20" stroke="black" stroke-width="4"/>'), { area: 'drawing' });
      near(fig.box[2], 44 * 0.75, 1e-9, 'width');
      near(fig.box[3], 24 * 0.75, 1e-9, 'height');
      const strokes = painted(fig).filter((p) => p.op.op === 'stroke');
      // The stroke's outer edge touches the page's left and bottom edges.
      const [x, y] = pt(strokes[0].m, 8, 42);
      near(x, 0, 1e-9);
      near(y, 0, 1e-9);
    });
  });

  describe('shapes', () => {
    it('draws every basic shape as a path', () => {
      const fig = convert(
        svg(
          '<rect x="1" y="2" width="3" height="4"/><circle cx="5" cy="5" r="2"/><ellipse cx="5" cy="5" rx="3" ry="1"/>' +
            '<line x1="0" y1="0" x2="5" y2="5" stroke="black"/><polyline points="0,0 1,1 2,0" fill="none" stroke="black"/>' +
            '<polygon points="0 0 4 0 2 3"/><path d="M 0 0h1v1z"/>',
        ),
      );
      const fills = ofKind(fig, 'fill');
      const strokes = ofKind(fig, 'stroke');
      assert.equal(fills.length, 5, 'rect, circle, ellipse, polygon, path: a line is never filled');
      assert.equal(strokes.length, 2);
      assert.equal(pathText(fills[0].path), 'M 1 2 L 4 2 L 4 6 L 1 6 Z');
      assert.equal(pathText(fills[3].path), 'M 0 0 L 4 0 L 2 3 Z');
      assert.equal(pathText(strokes[1].path), 'M 0 0 L 1 1 L 2 0');
    });

    it('skips shapes with zero or negative size, and polylines with an odd point uses the pairs it has', () => {
      const fig = convert(svg('<rect width="0" height="5"/><circle r="-1"/><ellipse rx="0" ry="2"/><polygon points="1 2 3"/><polyline points="1 1 2 2 3" stroke="red"/>'));
      assert.equal(ofKind(fig, 'fill').length, 1);
      assert.equal(pathText(ofKind(fig, 'fill')[0].path), 'M 1 1 L 2 2');
    });

    it('applies rx/ry defaults on rectangles', () => {
      const fig = convert(svg('<rect width="10" height="10" ry="2"/>'));
      assert.equal(ofKind(fig, 'fill')[0].path.filter((s) => s.op === 'C').length, 4);
    });
  });

  describe('paint', () => {
    it('fills black by default, strokes nothing by default', () => {
      const fig = convert(svg('<rect width="1" height="1"/>'));
      const [f] = ofKind(fig, 'fill');
      assert.deepEqual(f.paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 0] } });
      assert.equal(f.rule, 'nonzero');
      assert.equal(f.alpha, undefined);
      assert.equal(ofKind(fig, 'stroke').length, 0);
    });

    it('carries fill-rule, every stroke parameter and the opacities', () => {
      const fig = convert(
        svg(
          '<path d="M 0 0L5 5" fill="#ff0000" fill-rule="evenodd" fill-opacity="0.5" stroke="blue" stroke-width="3" stroke-linecap="round" ' +
            'stroke-linejoin="bevel" stroke-miterlimit="7" stroke-dasharray="2 1" stroke-dashoffset="1" stroke-opacity="0.25"/>',
        ),
      );
      const [f] = ofKind(fig, 'fill');
      assert.equal(f.rule, 'evenodd');
      assert.equal(f.alpha, 0.5);
      const [s] = ofKind(fig, 'stroke');
      assert.deepEqual(s.style, { width: 3, cap: 1, join: 2, miterLimit: 7, dash: [2, 1], dashPhase: 1 });
      assert.equal(s.alpha, 0.25);
      assert.deepEqual(s.paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 1] } });
    });

    it('draws nothing for fill none, a transparent colour or zero opacity', () => {
      const fig = convert(svg('<rect width="1" height="1" fill="none"/><rect width="1" height="1" fill="transparent"/><rect width="1" height="1" fill-opacity="0"/><rect width="1" height="1" opacity="0"/>'));
      assert.equal(flat(fig.ops).filter((o) => o.op === 'fill').length, 0);
    });

    it('paints the stroke first with paint-order: stroke', () => {
      const fig = convert(svg('<rect width="5" height="5" stroke="red" paint-order="stroke"/>'));
      const kinds = flat(fig.ops).filter((o) => o.op === 'fill' || o.op === 'stroke').map((o) => o.op);
      assert.deepEqual(kinds, ['stroke', 'fill']);
    });

    it('resolves currentColor through color and inheritance', () => {
      const fig = convert(svg('<g color="red" fill="currentColor"><rect width="1" height="1"/></g>'));
      assert.deepEqual(ofKind(fig, 'fill')[0].paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
    });

    it('uses a paint fallback when the url does not resolve', () => {
      const fig = convert(svg('<rect width="1" height="1" fill="url(#missing) green"/><rect width="1" height="1" fill="url(#missing)"/>'));
      const fills = ofKind(fig, 'fill');
      assert.equal(fills.length, 1);
      assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 128 / 255, 0] } });
      assert.ok(fig.warnings.some((w) => /url\(#missing\) is not found/.test(w.message)));
    });
  });

  describe('opacity, display and visibility', () => {
    it('folds opacity into a single painting operation and groups several', () => {
      const one = convert(svg('<rect width="1" height="1" opacity="0.5"/>'));
      assert.equal(ofKind(one, 'group').length, 0);
      assert.equal(ofKind(one, 'fill')[0].alpha, 0.5);
      const two = convert(svg('<rect width="1" height="1" stroke="red" opacity="0.5"/>'));
      const groups = ofKind(two, 'group');
      assert.equal(groups.length, 1);
      assert.equal(groups[0].alpha, 0.5);
      assert.equal(ofKind(two, 'fill')[0].alpha, undefined);
      const g = convert(svg('<g opacity="0.4"><rect width="1" height="1"/><rect width="1" height="1"/></g>'));
      assert.equal(ofKind(g, 'group')[0].alpha, 0.4);
      const multiplied = convert(svg('<rect width="1" height="1" fill-opacity="0.5" opacity="0.5"/>'));
      assert.equal(ofKind(multiplied, 'fill')[0].alpha, 0.25);
    });

    it('leaves out display:none subtrees and invisible shapes, but draws visible children of hidden groups', () => {
      const fig = convert(
        svg('<g display="none"><rect width="1" height="1"/></g><g style="display:none"><rect width="1" height="1"/></g><g visibility="hidden"><rect width="1" height="1"/><rect width="2" height="2" visibility="visible"/></g>'),
      );
      const fills = ofKind(fig, 'fill');
      assert.equal(fills.length, 1);
      assert.equal(pathText(fills[0].path), 'M 0 0 L 2 0 L 2 2 L 0 2 Z');
    });
  });

  describe('transforms and CSS', () => {
    it('enters a transformed element\'s space with a transform operation inside save and restore', () => {
      const fig = convert(svg('<g transform="translate(10 20)"><rect width="1" height="1" transform="scale(2)"/></g>'));
      const kinds = fig.ops.map((o) => o.op);
      assert.deepEqual(kinds, ['transform', 'save', 'transform', 'save', 'transform', 'fill', 'restore', 'restore']);
      const [{ m }] = painted(fig);
      assert.deepEqual(pt(m, 1, 1), [(10 + 2) * 0.75, 75 - (20 + 2) * 0.75]);
    });

    it('warns about a transform it cannot read and draws the element without it', () => {
      const fig = convert(svg('<rect width="1" height="1" transform="spin(3)"/>'));
      assert.equal(ofKind(fig, 'fill').length, 1);
      assert.ok(fig.warnings.some((w) => /transform "spin\(3\)" cannot be read/.test(w.message) && w.line === 1));
    });

    it('applies <style> rules by type, class and id, and the style attribute over them', () => {
      const fig = convert(
        svg('<style>rect { fill: red } .b { fill: blue } #c { fill: lime } circle.d { stroke: black }</style><rect width="1" height="1"/><rect class="b" width="1" height="1"/><rect id="c" class="b" width="1" height="1"/><rect class="b" style="fill:#000" width="1" height="1"/><circle class="d" r="1"/>'),
      );
      const colours = ofKind(fig, 'fill').map((f) => (f.paint.kind === 'color' ? f.paint.color.v.join(',') : ''));
      assert.deepEqual(colours, ['1,0,0', '0,0,1', '0,1,0', '0,0,0', '0,0,0']);
      assert.equal(ofKind(fig, 'stroke').length, 1);
    });

    it('reads CSS inside CDATA and warns once about rules it skipped', () => {
      const fig = convert(svg('<style type="text/css"><![CDATA[ g rect { fill: red } .x { fill: blue } ]]></style><rect class="x" width="1" height="1"/>'));
      assert.deepEqual(ofKind(fig, 'fill')[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 1] } });
      assert.equal(fig.warnings.filter((w) => /CSS rules/.test(w.message)).length, 1);
    });
  });

  describe('gradients', () => {
    it('maps an objectBoundingBox linear gradient to the shape\'s box', () => {
      const fig = convert(
        svg('<linearGradient id="g"><stop offset="0" stop-color="red"/><stop offset="100%" stop-color="blue" stop-opacity="0.5"/></linearGradient><rect x="10" y="20" width="30" height="40" fill="url(#g)"/>'),
      );
      const [f] = ofKind(fig, 'fill');
      assert.equal(f.paint.kind, 'axial');
      if (f.paint.kind !== 'axial') return;
      assert.deepEqual(f.paint.coords, [0, 0, 1, 0]);
      assert.deepEqual(f.paint.matrix, [30, 0, 0, 40, 10, 20]);
      assert.deepEqual(f.paint.extend, [true, true]);
      assert.deepEqual(f.paint.stops, [
        { offset: 0, color: { space: 'rgb', v: [1, 0, 0] } },
        { offset: 1, color: { space: 'rgb', v: [0, 0, 1] }, alpha: 0.5 },
      ]);
    });

    it('reads userSpaceOnUse coordinates and the gradientTransform', () => {
      const fig = convert(
        svg('<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="5" y1="0" x2="50%" y2="0" gradientTransform="translate(1 2)"><stop offset="0"/><stop offset="1" stop-color="#fff"/></linearGradient><rect width="10" height="10" fill="url(#g)"/>'),
      );
      const p = ofKind(fig, 'fill')[0].paint;
      assert.equal(p.kind, 'axial');
      if (p.kind !== 'axial') return;
      assert.deepEqual(p.coords, [5, 0, 50, 0]);
      assert.deepEqual(p.matrix, [1, 0, 0, 1, 1, 2]);
    });

    it('inherits attributes and stops through href chains, between linear and radial', () => {
      const fig = convert(
        svg(
          '<linearGradient id="base" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>' +
            '<radialGradient id="r" xlink:href="#base" cx="5" cy="6" r="7"/><linearGradient id="l" href="#r" x2="9"/>' +
            '<rect width="10" height="10" fill="url(#r)"/><rect width="10" height="10" fill="url(#l)"/>',
        ),
      );
      const [r, l] = ofKind(fig, 'fill').map((f) => f.paint);
      assert.equal(r.kind, 'radial');
      if (r.kind === 'radial') {
        assert.deepEqual(r.coords, [5, 6, 0, 5, 6, 7]);
        assert.equal(r.stops.length, 2);
      }
      assert.equal(l.kind, 'axial');
      if (l.kind === 'axial') assert.deepEqual(l.coords, [0, 0, 9, 0]);
    });

    it('survives href cycles', () => {
      const fig = convert(svg('<linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/><rect width="1" height="1" fill="url(#a)"/>'));
      assert.equal(ofKind(fig, 'fill').length, 0, 'no stops: nothing painted');
    });

    it('paints one stop as a solid colour, none for no stops, and the last colour for a zero-length vector', () => {
      const fig = convert(
        svg(
          '<linearGradient id="one"><stop stop-color="lime" stop-opacity="0.5"/></linearGradient><linearGradient id="none"/>' +
            '<linearGradient id="zero" x2="0"><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>' +
            '<rect width="1" height="1" fill="url(#one)"/><rect width="1" height="1" fill="url(#none)"/><rect width="1" height="1" fill="url(#zero)"/>',
        ),
      );
      const fills = ofKind(fig, 'fill');
      assert.equal(fills.length, 2);
      assert.deepEqual(fills[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 1, 0] } });
      assert.equal(fills[0].alpha, 0.5);
      assert.deepEqual(fills[1].paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 1] } });
    });

    it('keeps stop offsets in order and reads stop styles from CSS', () => {
      const fig = convert(
        svg('<style>.s { stop-color: #00f }</style><linearGradient id="g"><stop offset="0.6"/><stop offset="0.2" class="s"/><stop offset="150%" style="stop-color:red"/></linearGradient><rect width="1" height="1" fill="url(#g)"/>'),
      );
      const p = ofKind(fig, 'fill')[0].paint;
      assert.ok(p.kind === 'axial');
      if (p.kind !== 'axial') return;
      assert.deepEqual(
        p.stops.map((s) => s.offset),
        [0.6, 0.6, 1],
      );
      assert.deepEqual(p.stops[1].color, { space: 'rgb', v: [0, 0, 1] });
    });

    it('moves a focal point outside the circle onto it and warns about reflect and repeat', () => {
      const fig = convert(
        svg('<radialGradient id="g" fx="2" fy="0.5" spreadMethod="reflect"><stop/><stop offset="1" stop-color="white"/></radialGradient><rect width="10" height="10" fill="url(#g)"/>'),
      );
      const p = ofKind(fig, 'fill')[0].paint;
      assert.ok(p.kind === 'radial');
      if (p.kind !== 'radial') return;
      near(p.coords[0], 0.5 + 0.5 * 0.999, 1e-9, 'fx');
      assert.ok(fig.warnings.some((w) => /spreadMethod="reflect"/.test(w.message)));
    });

    it('skips an objectBoundingBox gradient on a shape with no area (a horizontal line)', () => {
      const fig = convert(svg('<linearGradient id="g"><stop/><stop offset="1" stop-color="red"/></linearGradient><line x1="0" y1="5" x2="10" y2="5" stroke="url(#g)"/>'));
      assert.equal(ofKind(fig, 'stroke').length, 0);
    });

  });

  describe('patterns', () => {
    it('fills with copies of the tile, clipped to the shape and to each tile', () => {
      const fig = convert(
        svg('<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="5" height="5" fill="red"/></pattern><rect width="20" height="20" fill="url(#p)"/>'),
      );
      const fills = painted(fig).filter((p) => p.op.op === 'fill');
      assert.equal(fills.length, 4);
      const corners = fills.map((f) => pt(f.m, 0, 0).map((v) => Math.round(v * 100) / 100).join(',')).sort();
      assert.deepEqual(corners, ['0,67.5', '0,75', '7.5,67.5', '7.5,75']);
      assert.equal(ofKind(fig, 'clip').length, 5, 'the shape and four tiles');
      assert.equal(fig.warnings.length, 0);
    });

    it('reads objectBoundingBox tiles, patternTransform, a viewBox and href inheritance', () => {
      const fig = convert(
        svg(
          '<pattern id="base" width="0.5" height="0.5" viewBox="0 0 1 1"><rect width="1" height="1"/></pattern>' +
            '<pattern id="p" href="#base" patternTransform="translate(1 0)"/><rect x="10" y="10" width="40" height="40" fill="url(#p)"/>',
        ),
      );
      const fills = painted(fig).filter((p) => p.op.op === 'fill');
      // The shape's box (40 x 40) moved by the transform needs 3 x 2 tiles of 20 x 20.
      assert.equal(fills.length, 6);
      const sizes = new Set(fills.map((f) => Math.round((pt(f.m, 1, 0)[0] - pt(f.m, 0, 0)[0]) / 0.75)));
      assert.deepEqual([...sizes], [20], 'one viewBox unit is a 20 px tile');
    });

    it('uses fill-opacity as the group alpha, and the fallback for too many tiles and for strokes', () => {
      const op = convert(svg('<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="5" height="5"/></pattern><rect width="10" height="10" fill="url(#p)" fill-opacity="0.5"/>'));
      assert.equal(ofKind(op, 'group')[0].alpha, 0.5);
      const many = convert(svg('<pattern id="p" patternUnits="userSpaceOnUse" width="0.01" height="0.01"><rect width="5" height="5"/></pattern><rect width="100" height="100" fill="url(#p) blue"/>'));
      assert.deepEqual(ofKind(many, 'fill')[0].paint, { kind: 'color', color: { space: 'rgb', v: [0, 0, 1] } });
      assert.ok(many.warnings.some((w) => /more than 10000 tiles/.test(w.message)));
      const stroke = convert(svg('<pattern id="p" width="1" height="1"><rect width="5" height="5"/></pattern><rect width="10" height="10" fill="none" stroke="url(#p) red"/>'));
      assert.deepEqual(ofKind(stroke, 'stroke')[0].paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
      assert.ok(stroke.warnings.some((w) => /strokes painted with a pattern/.test(w.message)));
    });

    it('paints nothing for a zero-size tile or an empty pattern, and stops on a pattern that uses itself', () => {
      const fig = convert(
        svg(
          '<pattern id="z" width="0" height="1"><rect width="1" height="1"/></pattern><pattern id="e" width="1" height="1"/>' +
            '<pattern id="s" patternUnits="userSpaceOnUse" width="5" height="5"><rect width="5" height="5" fill="url(#s)"/></pattern>' +
            '<rect width="10" height="10" fill="url(#z)"/><rect width="10" height="10" fill="url(#e)"/><rect width="10" height="10" fill="url(#s)"/>',
        ),
      );
      assert.equal(ofKind(fig, 'fill').length, 0);
    });
  });

  describe('clip paths', () => {
    it('clips with one shape, in the element\'s own space (after its transform)', () => {
      const fig = convert(svg('<clipPath id="c"><circle cx="5" cy="5" r="5"/></clipPath><rect width="10" height="10" transform="translate(3 0)" clip-path="url(#c)"/>'));
      const ops = fig.ops.map((o) => o.op);
      assert.deepEqual(ops, ['transform', 'save', 'transform', 'clip', 'fill', 'restore']);
      const clip = ofKind(fig, 'clip')[0];
      assert.equal(clip.rule, 'nonzero');
      assert.equal(clip.path.filter((s) => s.op === 'C').length, 4);
    });

    it('applies clipPathUnits=objectBoundingBox, the clip path\'s transform, its children\'s transforms and clip-rule', () => {
      const fig = convert(
        svg('<clipPath id="c" clipPathUnits="objectBoundingBox" transform="scale(0.5)"><rect width="1" height="1" transform="translate(1 1)" clip-rule="evenodd"/></clipPath><rect x="10" y="10" width="20" height="40" clip-path="url(#c)"/>'),
      );
      const clip = ofKind(fig, 'clip')[0];
      assert.equal(clip.rule, 'evenodd');
      assert.equal(pathText(clip.path), 'M 20 30 L 30 30 L 30 50 L 20 50 Z');
    });

    it('joins several children into one nonzero path with the same direction', () => {
      const fig = convert(svg('<clipPath id="c"><rect width="5" height="5"/><path d="M10 10 L10 20 L20 20 L20 10 Z"/></clipPath><rect width="30" height="30" clip-path="url(#c)"/>'));
      const clip = ofKind(fig, 'clip')[0];
      assert.equal(clip.rule, 'nonzero');
      // The second (counterclockwise in area terms) square was reversed to match the first.
      assert.equal(pathText(clip.path), 'M 0 0 L 5 0 L 5 5 L 0 5 Z M 20 10 L 20 20 L 10 20 L 10 10 Z');
    });

    it('follows <use> inside a clip path and nested clip paths', () => {
      const fig = convert(
        svg('<rect id="r" width="4" height="4"/><clipPath id="inner"><rect width="100" height="2"/></clipPath><clipPath id="c" clip-path="url(#inner)"><use href="#r" x="1" y="1"/></clipPath><rect width="10" height="10" clip-path="url(#c)"/>'),
      );
      const clips = ofKind(fig, 'clip');
      assert.equal(clips.length, 2);
      assert.equal(pathText(clips[0].path), 'M 1 1 L 5 1 L 5 5 L 1 5 Z');
    });

    it('draws nothing for an empty clip path, and ignores a missing one with a warning', () => {
      const empty = convert(svg('<clipPath id="c"/><rect width="1" height="1" clip-path="url(#c)"/>'));
      assert.equal(ofKind(empty, 'fill').length, 0);
      const missing = convert(svg('<rect width="1" height="1" clip-path="url(#nope)"/>'));
      assert.equal(ofKind(missing, 'fill').length, 1);
      assert.equal(ofKind(missing, 'clip').length, 0);
      assert.ok(missing.warnings.some((w) => /url\(#nope\) is not found/.test(w.message)));
    });

    it('clips a group by its content\'s box for objectBoundingBox', () => {
      const fig = convert(
        svg('<clipPath id="c" clipPathUnits="objectBoundingBox"><rect width="0.5" height="1"/></clipPath><g clip-path="url(#c)"><rect x="10" width="10" height="10"/><rect x="30" width="10" height="10"/></g>'),
      );
      assert.equal(pathText(ofKind(fig, 'clip')[0].path), 'M 10 0 L 25 0 L 25 10 L 10 10 Z');
    });
  });

  describe('<use>, <symbol> and nested <svg>', () => {
    it('draws the referenced element moved by x and y, with styles inherited from the <use>', () => {
      const fig = convert(svg('<defs><rect id="r" width="2" height="2"/></defs><use href="#r" x="5" y="6" fill="red"/>'));
      const [p] = painted(fig);
      assert.deepEqual(pt(p.m, 0, 0), [5 * 0.75, 75 - 6 * 0.75]);
      assert.deepEqual((p.op as Extract<Op, { op: 'fill' }>).paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
    });

    it('accepts xlink:href and reports missing targets, other files and cycles', () => {
      const fig = convert(
        svg('<g id="loop"><use xlink:href="#loop"/></g><use href="#missing"/><use href="other.svg#x"/><use id="a" href="#b"/><use id="b" href="#a"/>'),
      );
      assert.ok(fig.warnings.some((w) => /#loop refers to itself/.test(w.message)));
      assert.ok(fig.warnings.some((w) => /names #missing/.test(w.message)));
      assert.ok(fig.warnings.some((w) => /another file/.test(w.message)));
      assert.ok(fig.warnings.some((w) => /refers to itself/.test(w.message)));
    });

    it('places a <symbol> with its viewBox in the <use>\'s width and height, clipped to it', () => {
      const fig = convert(svg('<symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol><use href="#s" x="20" y="20" width="40" height="40"/>'));
      const [p] = painted(fig);
      const [x0, y0] = pt(p.m, 0, 0);
      const [x1, y1] = pt(p.m, 10, 10);
      near(x0, 15, 1e-9);
      near(y0, 60, 1e-9);
      near(x1, 45, 1e-9);
      near(y1, 30, 1e-9);
      assert.equal(ofKind(fig, 'clip').length, 1);
      assert.equal(pathText(ofKind(fig, 'clip')[0].path), 'M 0 0 L 40 0 L 40 40 L 0 40 Z');
    });

    it('does not draw a <symbol> or <defs> content on its own', () => {
      const fig = convert(svg('<symbol id="s"><rect width="1" height="1"/></symbol><defs><rect width="1" height="1"/></defs>'));
      assert.equal(fig.ops.length, 0);
    });

    it('gives a nested <svg> its own viewport, viewBox and clip, unless overflow is visible', () => {
      const fig = convert(svg('<svg x="10" y="10" width="20" height="20" viewBox="0 0 2 2"><rect width="2" height="2"/></svg><svg width="5" height="5" overflow="visible"><rect width="9" height="9"/></svg>'));
      const clips = ofKind(fig, 'clip');
      assert.equal(clips.length, 1);
      assert.equal(pathText(clips[0].path), 'M 10 10 L 30 10 L 30 30 L 10 30 Z');
      const [first] = painted(fig);
      const [x, y] = pt(first.m, 2, 2);
      near(x, 30 * 0.75, 1e-9);
      near(y, 75 - 30 * 0.75, 1e-9);
    });

    it('resolves percentages against the nearest viewport', () => {
      const fig = convert(svg('<svg width="50" height="20"><rect width="50%" height="50%"/></svg>', 'width="200" height="100"'));
      assert.equal(pathText(ofKind(fig, 'fill')[0].path), 'M 0 0 L 25 0 L 25 10 L 0 10 Z');
    });
  });

  describe('markers', () => {
    it('places start, mid and end markers at the vertices, turned with the path and scaled by the stroke width', () => {
      const fig = convert(
        svg(
          '<marker id="m" markerWidth="4" markerHeight="4" refX="2" refY="2" orient="auto" viewBox="0 0 4 4"><path d="M 0 0L4 2L0 4z"/></marker>' +
            '<path d="M10 10 L30 10 L30 30" stroke="black" stroke-width="2" fill="none" marker-start="url(#m)" marker-mid="url(#m)" marker-end="url(#m)"/>',
        ),
      );
      const markerFills = painted(fig).filter((p) => p.op.op === 'fill');
      assert.equal(markerFills.length, 3);
      // The end marker points down (+90 degrees in SVG's y-down space): its tip (4, 2) lands below the vertex.
      const end = markerFills[2];
      const [tx, ty] = pt(end.m, 4, 2);
      near(tx, 30 * 0.75, 1e-9, 'tip x');
      near(ty, 75 - (30 + 4) * 0.75, 1e-9, 'tip y: 2 marker units x stroke width 2 below');
      // The mid marker bisects the corner: 45 degrees.
      const mid = markerFills[1];
      const [mx, my] = pt(mid.m, 4, 2);
      near(mx, (30 + 4 * Math.SQRT1_2) * 0.75, 1e-9);
      near(my, 75 - (10 + 4 * Math.SQRT1_2) * 0.75, 1e-9);
    });

    it('reverses the start marker with auto-start-reverse, and uses markerUnits=userSpaceOnUse unscaled', () => {
      const fig = convert(
        svg('<marker id="m" markerUnits="userSpaceOnUse" orient="auto-start-reverse" overflow="visible"><path d="M 0 0L4 0"/></marker><line x1="10" y1="10" x2="20" y2="10" stroke="black" stroke-width="5" marker-start="url(#m)"/>'),
      );
      const [, marker] = painted(fig);
      const [x, y] = pt(marker.m, 4, 0);
      near(x, 6 * 0.75, 1e-9);
      near(y, 75 - 10 * 0.75, 1e-9);
      assert.equal(ofKind(fig, 'clip').length, 0, 'overflow visible: no clip');
    });
  });

  describe('images', () => {
    const png = makePng({ width: 2, height: 1, colorType: 2, depth: 8, samples: [[255, 0, 0, 0, 0, 255]] });

    it('draws an embedded PNG into its rectangle, first row at the top', () => {
      const fig = convert(svg(`<image x="10" y="20" width="40" height="20" href="${dataUri('image/png', png)}"/>`));
      const [p] = painted(fig);
      assert.equal(p.op.op, 'image');
      if (p.op.op !== 'image') return;
      assert.equal(p.op.image.width, 2);
      assert.deepEqual([...p.op.image.data], [255, 0, 0, 0, 0, 255]);
      assert.equal(p.op.image.interpolate, true);
      // Unit square corner (0, 1) is the image's top left: SVG (10, 20).
      assert.deepEqual(pt(p.m, 0, 1), [7.5, 75 - 15]);
      assert.deepEqual(pt(p.m, 1, 0), [37.5, 75 - 30]);
    });

    it('keeps the aspect ratio by default (meet) and clips for slice', () => {
      const meet = convert(svg(`<image width="40" height="40" href="${dataUri('image/png', png)}"/>`));
      const [m] = painted(meet);
      near(pt(m.m, 0, 1)[1], 75 - 10 * 0.75, 1e-9, 'centred vertically');
      assert.equal(ofKind(meet, 'clip').length, 0);
      const slice = convert(svg(`<image width="40" height="40" preserveAspectRatio="xMidYMid slice" href="${dataUri('image/png', png)}"/>`));
      assert.equal(ofKind(slice, 'clip').length, 1);
      const none = convert(svg(`<image width="40" height="40" preserveAspectRatio="none" image-rendering="pixelated" href="${dataUri('image/png', png)}"/>`));
      const [n] = painted(none);
      assert.deepEqual(pt(n.m, 0, 1), [0, 75]);
      assert.equal(n.op.op === 'image' && n.op.image.interpolate, false);
    });

    it('takes the image\'s own size when width and height are missing', () => {
      const fig = convert(svg(`<image href="${dataUri('image/png', png)}"/>`));
      const [p] = painted(fig);
      assert.deepEqual(pt(p.m, 1, 0), [1.5, 75 - 0.75]);
    });

    it('reads relative files through the caller, and never URLs or absolute paths', () => {
      const asked: string[] = [];
      const resolveFile = (href: string): Uint8Array | undefined => {
        asked.push(href);
        return href === 'img/a b.png' ? png : undefined;
      };
      const fig = convert(
        svg('<image width="1" height="1" href="img/a%20b.png"/><image width="1" height="1" href="missing.png"/><image width="1" height="1" href="http://x/y.png"/><image width="1" height="1" href="file:///etc/x.png"/><image width="1" height="1" href="/etc/x.png"/><image width="1" height="1" href="C:\\x.png"/>'),
        { resolveFile },
      );
      assert.deepEqual(asked, ['img/a b.png', 'missing.png']);
      assert.equal(ofKind(fig, 'image').length, 1);
      assert.ok(fig.warnings.some((w) => /is a URL/.test(w.message)));
      assert.ok(fig.warnings.some((w) => /absolute path/.test(w.message)));
      assert.ok(fig.warnings.some((w) => /"missing.png" is not available/.test(w.message)));
    });

    it('warns about images it cannot decode and draws the rest', () => {
      const fig = convert(
        svg(
          `<image width="1" height="1" href="data:image/png;base64,iVBORw0KGgoAAAA"/><image width="1" height="1" href="data:image/gif;base64,R0lGODlh"/>` +
            `<image width="1" height="1" href="data:image/svg+xml,%3Chtml/%3E"/><image width="1" height="1" href="data:image/svg+xml,%3Csvg%3E"/><rect width="1" height="1"/>`,
        ),
      );
      assert.equal(ofKind(fig, 'fill').length, 1);
      assert.equal(fig.warnings.filter((w) => /the (SVG )?image/.test(w.message)).length, 4, fig.warnings.map((w) => w.message).join('\n'));
    });

    it('draws an SVG document given to <image>, with its own ids and styles, placed in the rectangle and clipped', () => {
      const inner = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" viewBox="0 0 2 1"><style>.k{fill:lime}</style><rect id="r" class="k" width="2" height="1"/></svg>';
      const fig = convert(
        svg(`<rect id="r" width="1" height="1" fill="red"/><image x="10" y="10" width="40" height="40" href="data:image/svg+xml;utf8,${encodeURIComponent(inner)}"/><image x="0" y="60" href="data:image/svg+xml;base64,${Buffer.from(inner).toString('base64')}"/>`),
      );
      const fills = painted(fig).filter((p) => p.op.op === 'fill');
      assert.equal(fills.length, 3);
      assert.deepEqual((fills[1].op as Extract<Op, { op: 'fill' }>).paint, { kind: 'color', color: { space: 'rgb', v: [0, 1, 0] } });
      // 20 x 10 px meets the 40 x 40 rectangle at 2x, centred: the inner (0, 0) is at (10, 20).
      const [x, y] = pt(fills[1].m, 0, 0);
      near(x, 10 * 0.75, 1e-9);
      near(y, 75 - 20 * 0.75, 1e-9);
      // Without width and height the image takes the SVG's own size: (2, 1) lands at (20, 70).
      const [x2, y2] = pt(fills[2].m, 2, 1);
      near(x2, 20 * 0.75, 1e-9);
      near(y2, 75 - 70 * 0.75, 1e-9);
      assert.equal(ofKind(fig, 'clip').length, 2);
    });

    it('stops SVG images nested more than 3 deep, and passes on their warnings', () => {
      let doc = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/><blink/></svg>';
      for (let i = 0; i < 4; i++) doc = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image width="10" height="10" href="data:image/svg+xml,${encodeURIComponent(doc)}"/></svg>`;
      const fig = convert(svg(`<image width="10" height="10" href="data:image/svg+xml,${encodeURIComponent(doc)}"/>`));
      assert.equal(ofKind(fig, 'fill').length, 0);
      assert.ok(fig.warnings.some((w) => /nest more than 3 deep/.test(w.message)), fig.warnings.map((w) => w.message).join('\n'));
      const shallow = convert(svg(`<image width="10" height="10" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><blink/></svg>')}"/>`));
      assert.ok(shallow.warnings.some((w) => /in the SVG image .*<blink>/.test(w.message)));
    });

    it('passes the image\'s alpha through as a soft mask', () => {
      const rgba = makePng({ width: 1, height: 1, colorType: 6, depth: 8, samples: [[1, 2, 3, 128]] });
      const fig = convert(svg(`<image width="1" height="1" opacity="0.5" href="${dataUri('image/png', rgba)}"/>`));
      const [img] = ofKind(fig, 'image');
      assert.deepEqual([...(img.image.alpha ?? [])], [128]);
      assert.equal(img.alpha, 0.5);
    });
  });

  describe('left out, with a warning', () => {
    it('names filters, masks, scripts, foreignObject, animation, flowed text and unknown elements', () => {
      const fig = convert(
        svg(
          '<filter id="f"/><rect width="1" height="1" filter="url(#f)"/><mask id="m"/><rect width="1" height="1" mask="url(#m)"/><script>alert(1)</script>' +
            '<foreignObject><div/></foreignObject><rect width="1" height="1"><animate attributeName="x" to="5"/></rect><flowRoot/><blink/>' +
            '<switch><foreignObject requiredExtensions="http://www.w3.org/1999/xhtml"/><rect width="3" height="3"/></switch>',
        ),
      );
      const msgs = fig.warnings.map((w) => w.message).join('\n');
      for (const re of [/filters/, /masks/, /scripts/, /foreignObject/, /animation/, /flowRoot/, /<blink>/]) assert.match(msgs, re);
      assert.equal(ofKind(fig, 'fill').length, 4, 'the rects are still drawn, the switch picks its rect');
    });

    it('skips elements of other namespaces silently (Inkscape and Sodipodi metadata)', () => {
      const fig = convert(svg('<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"/><rect width="1" height="1"/>'));
      assert.equal(fig.warnings.length, 0);
    });

    it('says text needs fonts when none are supplied', () => {
      const fig = convert(svg('<text x="1" y="10">Hello</text>'));
      assert.ok(fig.warnings.some((w) => /no font was supplied/.test(w.message)));
    });
  });

  describe('the Converter interface', () => {
    it('is kind svg and returns a Figure or a failure', () => {
      assert.equal(svgConverter.kind, 'svg');
      const ok = svgConverter.convert(bytes(svg('<rect width="1" height="1"/>')), LIMITS);
      assert.ok(!isFailure(ok));
      const bad = svgConverter.convert(bytes('<html/>'), LIMITS);
      assert.ok(isFailure(bad));
      assert.match(bad.message, /root element is <html>, not <svg>/);
      const svgz = svgConverter.convert(new Uint8Array([0x1f, 0x8b, 8, 0]), LIMITS);
      assert.ok(isFailure(svgz));
      assert.match(svgz.message, /\.svgz/);
    });
  });
});
