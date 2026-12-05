// Smooth shading and patterns (PLRM 4.9): shfill, makepattern and setpattern with shading patterns (PatternType 2)
// and tiling patterns (PatternType 1). Axial and radial shadings (types 2 and 3) become gradient paints, their
// functions sampled into stops. Function-based shading (type 1) is drawn as a grid of small cells, and triangle
// meshes (types 4 and 5) as small flat triangles; Coons and tensor patches (types 6 and 7) as their corner
// polygons in the mean colour, with a warning. A tiling pattern's cell is drawn once and repeated by translation
// over the filled area, clipped to it.

import type { Color, Matrix, Op, Paint, Segment, Stop } from '../displayList';
import { type ColorSpace, type Graphics, components, rectPath, transformPath } from './graphics';
import type { Interp } from './interpreter';
import { apply, applyDelta, invert, mul, translate } from './matrix';
import { PSError, type PSDict, type PSObject, strBytes } from './objects';
import { dnum, items, numbers } from './ops-core';
import { gfx, parseColorSpace } from './ops-graphics';

type Ops = Record<string, (ip: Interp) => void>;

// ---- functions (PLRM 3.10) --------------------------------------------------------------------------------

export type Fn = (x: number[]) => number[];

export function parseFunction(ip: Interp, o: PSObject): Fn {
  if (o.t === 'array' && !o.exec) {
    const fs = items(o).map((f) => parseFunction(ip, f));
    return (x) => fs.map((f) => f(x)[0]);
  }
  if (o.t === 'array' && o.exec) {
    // A procedure as a function (some producers' tint-like functions): run it.
    const g = gfx(ip);
    return (x) => g.runTint(o, x, 1);
  }
  if (o.t !== 'dict') throw new PSError('typecheck', 'a function must be a dictionary');
  const type = dnum(ip, o, 'FunctionType');
  const domain = numbers(ip.dictGet(o, 'Domain') ?? ip.newArray([]));
  const rangeObj = ip.dictGet(o, 'Range');
  const range = rangeObj ? numbers(rangeObj) : null;
  const clip = (v: number, lo: number | undefined, hi: number | undefined): number => (lo === undefined || hi === undefined ? v : Math.max(lo, Math.min(hi, v)));
  const clipOut = (out: number[]): number[] => (range ? out.map((v, i) => clip(v, range[2 * i], range[2 * i + 1])) : out);
  switch (type) {
    case 2: {
      const c0o = ip.dictGet(o, 'C0');
      const c1o = ip.dictGet(o, 'C1');
      const c0 = c0o ? numbers(c0o) : [0];
      const c1 = c1o ? numbers(c1o) : [1];
      const n = dnum(ip, o, 'N');
      return (x) => {
        const t = clip(x[0], domain[0], domain[1]);
        const tn = n === 1 ? t : Math.pow(t, n);
        return clipOut(c0.map((v, i) => v + tn * ((c1[i] ?? 0) - v)));
      };
    }
    case 3: {
      const fns = items(ip.dictGet(o, 'Functions') as PSObject & { t: 'array' }).map((f) => parseFunction(ip, f));
      const bounds = numbers(ip.dictGet(o, 'Bounds') ?? ip.newArray([]));
      const encode = numbers(ip.dictGet(o, 'Encode') ?? ip.newArray([]));
      return (x) => {
        const t = clip(x[0], domain[0], domain[1]);
        let k = 0;
        while (k < bounds.length && t >= bounds[k]) k++;
        k = Math.min(k, fns.length - 1);
        const lo = k === 0 ? domain[0] : bounds[k - 1];
        const hi = k === bounds.length ? domain[1] : bounds[k];
        const e0 = encode[2 * k] ?? 0;
        const e1 = encode[2 * k + 1] ?? 1;
        const u = hi === lo ? e0 : e0 + ((t - lo) * (e1 - e0)) / (hi - lo);
        return clipOut(fns[k]([u]));
      };
    }
    case 0: {
      const size = numbers(ip.dictGet(o, 'Size') as PSObject);
      const bps = dnum(ip, o, 'BitsPerSample');
      const encObj = ip.dictGet(o, 'Encode');
      const decObj = ip.dictGet(o, 'Decode');
      if (!range) throw new PSError('rangecheck', 'a sampled function needs /Range');
      const m = size.length;
      const nOut = range.length / 2;
      const encode = encObj ? numbers(encObj) : size.flatMap((s) => [0, s - 1]);
      const decode = decObj ? numbers(decObj) : range;
      const src = ip.dictGet(o, 'DataSource');
      let total = nOut;
      for (const s of size) total *= s;
      if (total > 4_000_000) throw new PSError('limitcheck', 'a sampled function is too large');
      let bytes: Uint8Array;
      if (src?.t === 'string') bytes = strBytes(src);
      else if (src?.t === 'file') {
        const need = Math.ceil((total * bps) / 8);
        bytes = new Uint8Array(need);
        for (let i = 0; i < need; i++) {
          const c = src.f.read();
          if (c < 0) break;
          bytes[i] = c;
        }
      } else throw new PSError('typecheck', 'a sampled function needs a string or file /DataSource');
      const maxv = Math.pow(2, bps) - 1;
      const sample = (idx: number): number => {
        const bit = idx * bps;
        let v = 0;
        for (let k = 0; k < bps; k++) {
          const b = bit + k;
          v = v * 2 + ((bytes[b >> 3] >> (7 - (b & 7))) & 1);
        }
        return v;
      };
      return (x) => {
        // Multilinear in 1 input (the common case); nearest sample for more.
        const e: number[] = [];
        for (let i = 0; i < m; i++) {
          const xi = clip(x[i] ?? 0, domain[2 * i], domain[2 * i + 1]);
          const d0 = domain[2 * i];
          const d1 = domain[2 * i + 1];
          const v = encode[2 * i] + ((xi - d0) * (encode[2 * i + 1] - encode[2 * i])) / (d1 - d0 || 1);
          e.push(Math.max(0, Math.min(size[i] - 1, v)));
        }
        const out: number[] = [];
        for (let j = 0; j < nOut; j++) {
          let v: number;
          if (m === 1) {
            const i0 = Math.floor(e[0]);
            const i1 = Math.min(size[0] - 1, i0 + 1);
            const f = e[0] - i0;
            v = sample(i0 * nOut + j) * (1 - f) + sample(i1 * nOut + j) * f;
          } else {
            let idx = 0;
            let mulp = 1;
            for (let i = 0; i < m; i++) {
              idx += Math.round(e[i]) * mulp;
              mulp *= size[i];
            }
            v = sample(idx * nOut + j);
          }
          out.push(decode[2 * j] + (v * (decode[2 * j + 1] - decode[2 * j])) / maxv);
        }
        return clipOut(out);
      };
    }
    default:
      throw new PSError('unsupported', `FunctionType ${type}`);
  }
}

// ---- shadings ---------------------------------------------------------------------------------------------

interface Shading {
  type: number;
  cs: ColorSpace;
  dict: PSDict;
  fn: Fn | null;
  bbox: number[] | null;
}

function parseShading(ip: Interp, d: PSDict): Shading {
  const type = dnum(ip, d, 'ShadingType');
  const csObj = ip.dictGet(d, 'ColorSpace');
  if (!csObj) throw new PSError('undefined', 'a shading needs /ColorSpace');
  const cs = parseColorSpace(ip, csObj);
  const f = ip.dictGet(d, 'Function');
  const bb = ip.dictGet(d, 'BBox');
  return { type, cs, dict: d, fn: f ? parseFunction(ip, f) : null, bbox: bb ? numbers(bb) : null };
}

function colorAt(g: Graphics, sh: Shading, comps: number[]): Color {
  return g.deviceColor(sh.cs, sh.fn ? sh.fn(comps) : comps);
}

/** Axial or radial shading as a gradient paint, with `matrix` from shading space to the output space. */
function gradientPaint(ip: Interp, sh: Shading, matrix: Matrix): Paint {
  const g = gfx(ip);
  const d = sh.dict;
  const coords = numbers(ip.dictGet(d, 'Coords') as PSObject);
  const domObj = ip.dictGet(d, 'Domain');
  const [t0, t1] = domObj ? numbers(domObj) : [0, 1];
  const extObj = ip.dictGet(d, 'Extend');
  const ext = extObj ? items(extObj as PSObject & { t: 'array' }).map((b) => b.t === 'bool' && b.v) : [false, false];
  if (!sh.fn) throw new PSError('undefined', 'an axial or radial shading needs /Function');
  const n = 65;
  const stops: Stop[] = [];
  for (let i = 0; i < n; i++) {
    const s = i / (n - 1);
    const c = colorAt(g, sh, [t0 + s * (t1 - t0)]);
    const prev = stops[stops.length - 1];
    // Drop samples on a straight run of colour (keeps simple gradients small).
    if (stops.length >= 2) {
      const pp = stops[stops.length - 2];
      if (sameLine(pp.color, prev.color, c, pp.offset, prev.offset, s)) stops.pop();
    }
    stops.push({ offset: s, color: c });
  }
  const extend: [boolean, boolean] = [ext[0] === true, ext[1] === true];
  if (sh.type === 2) return { kind: 'axial', coords: [coords[0], coords[1], coords[2], coords[3]], matrix, stops, extend };
  return { kind: 'radial', coords: [coords[0], coords[1], coords[2], coords[3], coords[4], coords[5]], matrix, stops, extend };
}

function sameLine(a: Color, b: Color, c: Color, ta: number, tb: number, tc: number): boolean {
  if (a.space !== b.space || b.space !== c.space) return false;
  const f = (tb - ta) / (tc - ta || 1);
  for (let i = 0; i < a.v.length; i++) {
    const want = a.v[i] + f * ((c.v[i] as number) - a.v[i]);
    if (Math.abs(want - (b.v[i] as number)) > 1 / 512) return false;
  }
  return true;
}

/** Points (x, y) and colours of a mesh shading's vertices (types 4 and 5), in shading space. */
function meshVertices(ip: Interp, sh: Shading): { x: number; y: number; c: number[]; flag: number }[] {
  const d = sh.dict;
  const src = ip.dictGet(d, 'DataSource');
  const ncomp = sh.fn ? 1 : components(sh.cs);
  const out: { x: number; y: number; c: number[]; flag: number }[] = [];
  const hasFlag = sh.type === 4;
  if (src?.t === 'array') {
    const v = numbers(src);
    const per = (hasFlag ? 1 : 0) + 2 + ncomp;
    for (let i = 0; i + per <= v.length; i += per) {
      const flag = hasFlag ? v[i] : 0;
      const o = i + (hasFlag ? 1 : 0);
      out.push({ flag, x: v[o], y: v[o + 1], c: v.slice(o + 2, o + 2 + ncomp) });
    }
    return out;
  }
  let bytes: Uint8Array;
  if (src?.t === 'string') bytes = strBytes(src);
  else if (src?.t === 'file') {
    const list: number[] = [];
    for (;;) {
      const c = src.f.read();
      if (c < 0 || list.length > 64 << 20) break;
      list.push(c);
    }
    bytes = Uint8Array.from(list);
  } else throw new PSError('typecheck', 'a mesh shading needs a /DataSource');
  const bpc = dnum(ip, d, 'BitsPerCoordinate');
  const bpcomp = dnum(ip, d, 'BitsPerComponent');
  const bpf = hasFlag ? dnum(ip, d, 'BitsPerFlag') : 0;
  const dec = numbers(ip.dictGet(d, 'Decode') as PSObject);
  let bit = 0;
  const readBits = (n: number): number => {
    let v = 0;
    for (let k = 0; k < n; k++, bit++) v = v * 2 + ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  const scale = (v: number, bits: number, lo: number, hi: number): number => lo + (v * (hi - lo)) / (Math.pow(2, bits) - 1);
  const perVertexBits = bpf + 2 * bpc + ncomp * bpcomp;
  while (bit + perVertexBits <= bytes.length * 8 && out.length < 1_000_000) {
    const flag = hasFlag ? readBits(bpf) : 0;
    const x = scale(readBits(bpc), bpc, dec[0], dec[1]);
    const y = scale(readBits(bpc), bpc, dec[2], dec[3]);
    const c: number[] = [];
    for (let i = 0; i < ncomp; i++) c.push(scale(readBits(bpcomp), bpcomp, dec[4 + 2 * i], dec[5 + 2 * i]));
    out.push({ flag, x, y, c });
    if (hasFlag && bit % 8) bit += 8 - (bit % 8); // each vertex of a type 4 stream starts on a byte (PLRM 4.9.3)
  }
  return out;
}

type Tri = [{ x: number; y: number; c: number[] }, { x: number; y: number; c: number[] }, { x: number; y: number; c: number[] }];

function meshTriangles(ip: Interp, sh: Shading): Tri[] {
  const vs = meshVertices(ip, sh);
  const tris: Tri[] = [];
  if (sh.type === 4) {
    let a: (typeof vs)[number] | null = null;
    let b: (typeof vs)[number] | null = null;
    let c: (typeof vs)[number] | null = null;
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if (v.flag === 0 || !a || !b || !c) {
        if (i + 2 >= vs.length) break;
        a = v;
        b = vs[++i];
        c = vs[++i];
      } else if (v.flag === 1) {
        a = b;
        b = c;
        c = v;
      } else {
        b = c;
        c = v;
      }
      tris.push([a, b, c]);
    }
  } else {
    const per = dnum(ip, sh.dict, 'VerticesPerRow');
    for (let r = 0; r + 1 < Math.floor(vs.length / per); r++) {
      for (let i = 0; i + 1 < per; i++) {
        const p = vs[r * per + i];
        const q = vs[r * per + i + 1];
        const s = vs[(r + 1) * per + i];
        const t = vs[(r + 1) * per + i + 1];
        tris.push([p, q, s], [q, t, s]);
      }
    }
  }
  return tris;
}

/** Draw a shading into the current clip, in shading space mapped by `m` (to device space). */
function drawShading(ip: Interp, sh: Shading, m: Matrix, area: Segment[] | null, rule: 'nonzero' | 'evenodd'): void {
  const g = gfx(ip);
  const ops: Op[] = [];
  if (area) ops.push({ op: 'save' }, { op: 'clip', path: area, rule });
  if (sh.bbox && sh.bbox.length === 4) {
    const [x0, y0, x1, y1] = sh.bbox;
    ops.push({ op: 'save' }, { op: 'clip', path: transformPath(rectPath(x0, y0, x1 - x0, y1 - y0), m), rule: 'nonzero' });
  }
  const page = g.pageBox;
  const pagePath = rectPath(page[0] - 1, page[1] - 1, page[2] - page[0] + 2, page[3] - page[1] + 2);
  const fillWith = (path: Segment[], color: Color): void => {
    ops.push({ op: 'fill', path, rule: 'nonzero', paint: { kind: 'color', color } });
  };
  if (sh.type === 2 || sh.type === 3) {
    ops.push({ op: 'fill', path: pagePath, rule: 'nonzero', paint: gradientPaint(ip, sh, m) });
  } else if (sh.type === 1) {
    const d = sh.dict;
    const domObj = ip.dictGet(d, 'Domain');
    const [x0, x1, y0, y1] = domObj ? numbers(domObj) : [0, 1, 0, 1];
    const mObj = ip.dictGet(d, 'Matrix');
    const mm = mObj ? mul(numbers(mObj, 6) as Matrix, m) : m;
    const n = 32;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const ux = x0 + ((i + 0.5) * (x1 - x0)) / n;
        const uy = y0 + ((j + 0.5) * (y1 - y0)) / n;
        const cell = rectPath(x0 + (i * (x1 - x0)) / n, y0 + (j * (y1 - y0)) / n, (x1 - x0) / n, (y1 - y0) / n);
        fillWith(transformPath(cell, mm), colorAt(g, sh, [ux, uy]));
      }
    }
  } else if (sh.type === 4 || sh.type === 5) {
    const tris = meshTriangles(ip, sh);
    // Split each triangle into 4^k flat pieces, k by its size on the page.
    let budget = 200_000;
    for (const t of tris) {
      const p = t.map((v) => apply(m, v.x, v.y));
      const size = Math.max(Math.hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]), Math.hypot(p[2][0] - p[0][0], p[2][1] - p[0][1]));
      const spread = Math.max(...t[0].c.map((c, i) => Math.max(Math.abs(c - t[1].c[i]), Math.abs(c - t[2].c[i]))));
      let k = spread < 1e-3 ? 0 : size > 50 ? 4 : size > 10 ? 3 : size > 2 ? 2 : 1;
      while (k > 0 && Math.pow(4, k) > budget) k--;
      budget -= Math.pow(4, k);
      subdivide(t, k, (tri) => {
        const q = tri.map((v) => apply(m, v.x, v.y));
        const c = tri[0].c.map((_, i) => (tri[0].c[i] + tri[1].c[i] + tri[2].c[i]) / 3);
        fillWith([{ op: 'M', x: q[0][0], y: q[0][1] }, { op: 'L', x: q[1][0], y: q[1][1] }, { op: 'L', x: q[2][0], y: q[2][1] }, { op: 'Z' }], colorAt(g, sh, c));
      });
    }
  } else {
    ip.warn(`shading type ${sh.type} (patch mesh) was drawn as flat patches in their mean colour`);
    patchApprox(ip, sh, m, fillWith);
  }
  if (sh.bbox && sh.bbox.length === 4) ops.push({ op: 'restore' });
  if (area) ops.push({ op: 'restore' });
  g.emitAll(ops);
}

function subdivide(t: Tri, k: number, out: (t: Tri) => void): void {
  if (k <= 0) {
    out(t);
    return;
  }
  const mid = (a: Tri[0], b: Tri[0]): Tri[0] => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, c: a.c.map((v, i) => (v + b.c[i]) / 2) });
  const [a, b, c] = t;
  const ab = mid(a, b);
  const bc = mid(b, c);
  const ca = mid(c, a);
  subdivide([a, ab, ca], k - 1, out);
  subdivide([ab, b, bc], k - 1, out);
  subdivide([ca, bc, c], k - 1, out);
  subdivide([ab, bc, ca], k - 1, out);
}

/** Types 6 and 7: each patch as the polygon of its four corners, in the mean of its corner colours. */
function patchApprox(ip: Interp, sh: Shading, m: Matrix, fillWith: (p: Segment[], c: Color) => void): void {
  const d = sh.dict;
  const src = ip.dictGet(d, 'DataSource');
  if (src?.t !== 'array') {
    ip.warn('a patch mesh with a binary data source was skipped');
    return;
  }
  const v = numbers(src);
  const ncomp = sh.fn ? 1 : components(sh.cs);
  const nPts = sh.type === 6 ? 12 : 16;
  const per = 1 + 2 * nPts + 4 * ncomp;
  const g = gfx(ip);
  for (let i = 0; i + per <= v.length; i += per) {
    const pts: [number, number][] = [];
    for (let k = 0; k < nPts; k++) pts.push([v[i + 1 + 2 * k], v[i + 2 + 2 * k]]);
    const corners = [pts[0], pts[3], pts[6], pts[9]].map(([x, y]) => apply(m, x, y));
    const cs: number[] = [];
    for (let c = 0; c < ncomp; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += v[i + 1 + 2 * nPts + k * ncomp + c];
      cs.push(s / 4);
    }
    fillWith(
      [{ op: 'M', x: corners[0][0], y: corners[0][1] }, ...corners.slice(1).map(([x, y]) => ({ op: 'L' as const, x, y })), { op: 'Z' }],
      g.deviceColor(sh.cs, sh.fn ? sh.fn(cs) : cs),
    );
  }
}

// ---- patterns ---------------------------------------------------------------------------------------------

const patternMatrices = new WeakMap<object, { m: Matrix; gs: unknown }>();

function tilingFill(ip: Interp, pat: PSDict, pm: Matrix, path: Segment[], rule: 'nonzero' | 'evenodd'): void {
  const g = gfx(ip);
  const bbox = numbers(ip.dictGet(pat, 'BBox') as PSObject, 4);
  const xstep = dnum(ip, pat, 'XStep');
  const ystep = dnum(ip, pat, 'YStep');
  const paintProc = ip.dictGet(pat, 'PaintProc');
  if (!paintProc || xstep === 0 || ystep === 0) throw new PSError('rangecheck', 'a tiling pattern needs PaintProc, XStep and YStep');
  const paintType = dnum(ip, pat, 'PaintType', 1);
  // The cell, drawn once in device space at tile (0, 0).
  const cell: Op[] = [];
  const outerCs = g.gs.cs;
  const outerComps = g.gs.comps;
  g.gsave();
  try {
    g.gs.ctm = pm;
    g.gs.clip = [];
    g.newPath();
    if (paintType === 2 && outerCs.fam === 'Pattern' && outerCs.base) {
      g.gs.cs = outerCs.base;
      g.gs.comps = outerComps;
    } else {
      g.gs.cs = { fam: 'DeviceGray' };
      g.gs.comps = [0];
    }
    g.gs.pattern = null;
    g.withOutput(cell, () => {
      g.gs.clip = [{ path: transformPath(rectPath(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]), pm), rule: 'nonzero' }];
      ip.push(pat);
      ip.runNested(paintProc);
    });
  } finally {
    g.grestore();
  }
  // Tiles over the bounding box of the filled area.
  const inv = invert(pm);
  if (!inv) return;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const s of path) {
    if (s.op === 'Z') continue;
    const [px, py] = apply(inv, s.x, s.y);
    x0 = Math.min(x0, px);
    y0 = Math.min(y0, py);
    x1 = Math.max(x1, px);
    y1 = Math.max(y1, py);
  }
  if (x0 === Infinity) return;
  const ax = Math.abs(xstep);
  const ay = Math.abs(ystep);
  const i0 = Math.floor((x0 - bbox[2]) / ax);
  const i1 = Math.ceil((x1 - bbox[0]) / ax);
  const j0 = Math.floor((y0 - bbox[3]) / ay);
  const j1 = Math.ceil((y1 - bbox[1]) / ay);
  const count = (i1 - i0 + 1) * (j1 - j0 + 1);
  // The weight of the copies: ops and path segments of the cell, so one huge path cannot be copied many times.
  let cellWeight = 0;
  for (const op of cell) cellWeight += 1 + (op.op === 'fill' || op.op === 'stroke' || op.op === 'clip' ? op.path.length : 0);
  if (count * Math.max(1, cellWeight) > 400_000) {
    ip.warn('a tiling pattern with too many tiles was drawn in gray');
    g.emit({ op: 'fill', path, rule, paint: { kind: 'color', color: { space: 'gray', v: [0.5] } } });
    return;
  }
  const ops: Op[] = [{ op: 'save' }, { op: 'clip', path, rule }];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const [dx, dy] = applyDelta(pm, i * ax, j * ay);
      ops.push({ op: 'save' }, { op: 'transform', m: translate(dx, dy) });
      for (const op of cell) ops.push(op);
      ops.push({ op: 'restore' });
    }
  }
  ops.push({ op: 'restore' });
  g.emitAll(ops);
}

function installPainter(ip: Interp): void {
  const g = gfx(ip);
  g.patternPainter = (gr, pat, path, rule, stroke) => {
    const rec = patternMatrices.get(pat.d);
    const pm = rec ? rec.m : gr.gs.ctm;
    const type = dnum(ip, pat, 'PatternType', 1);
    if (type === 2) {
      const shObj = ip.dictGet(pat, 'Shading');
      if (shObj?.t !== 'dict') throw new PSError('typecheck', 'a shading pattern needs /Shading');
      const sh = parseShading(ip, shObj);
      if (sh.type === 2 || sh.type === 3) return gradientPaint(ip, sh, pm);
      if (stroke || !path) {
        ip.warn('a stroke with a mesh shading pattern was drawn in its first colour');
        return { kind: 'color', color: gr.deviceColor(sh.cs, sh.fn ? sh.fn([0]) : new Array<number>(components(sh.cs)).fill(0)) };
      }
      drawShading(ip, sh, pm, path, rule);
      return null;
    }
    if (stroke || !path) {
      ip.warn('a stroke with a tiling pattern was drawn in gray');
      return { kind: 'color', color: { space: 'gray', v: [0.5] } };
    }
    tilingFill(ip, pat, pm, path, rule);
    return null;
  };
}

export function shadingOperators(): Ops {
  return {
    shfill: (ip) => {
      const d = ip.popDict();
      const g = gfx(ip);
      if (g.nullDepth > 0) return;
      drawShading(ip, parseShading(ip, d), g.gs.ctm, null, 'nonzero');
    },
    makepattern: (ip) => {
      const mObj = ip.pop();
      const m = numbers(mObj, 6) as Matrix;
      const d = ip.popDict();
      const inst = ip.newDict(d.d.map.size + 2);
      for (const e of d.d.map.values()) ip.dictPut(inst, e.k, e.v);
      ip.dictPut(inst, 'Implementation', { t: 'null' });
      inst.d.readonly = true;
      patternMatrices.set(inst.d, { m: mul(m, gfx(ip).gs.ctm), gs: null });
      ip.push(inst);
    },
  };
}

export function installShading(ip: Interp): void {
  ip.defineOps(shadingOperators());
  installPainter(ip);
}
