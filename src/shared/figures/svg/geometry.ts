// Geometry for the SVG converter: affine matrices in PDF's [a b c d e f] form (a point (x, y) maps to
// (a x + c y + e, b x + d y + f)), the SVG transform list, the path data grammar (SVG 1.1 section 8.3, with arcs
// turned into cubic Beziers as in the implementation notes, F.6), the basic shapes, and bounding boxes.

import type { Matrix, Segment } from '../displayList';

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The matrix that applies `first`, then `second`. */
export function multiply(first: Matrix, second: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = first;
  const [a2, b2, c2, d2, e2, f2] = second;
  return [a1 * a2 + b1 * c2, a1 * b2 + b1 * d2, c1 * a2 + d1 * c2, c1 * b2 + d1 * d2, e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2];
}

export function invert(m: Matrix): Matrix | undefined {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (!det || !Number.isFinite(det)) return undefined;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function isIdentity(m: Matrix): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

export function translate(tx: number, ty: number): Matrix {
  return [1, 0, 0, 1, tx, ty];
}

export function scale(sx: number, sy: number): Matrix {
  return [sx, 0, 0, sy, 0, 0];
}

/** Scans SVG numbers: `1.5.5` is 1.5 then .5, `1e-3`, `-1-2` is -1 then -2; commas and spaces separate. */
export class NumberScanner {
  pos = 0;
  constructor(readonly s: string) {}

  skipSeparators(): void {
    const s = this.s;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44) this.pos++;
      else break;
    }
  }

  skipSpace(): void {
    const s = this.s;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) this.pos++;
      else break;
    }
  }

  atEnd(): boolean {
    this.skipSeparators();
    return this.pos >= this.s.length;
  }

  /** The next number, or undefined (position unchanged) when none starts here. */
  number(): number | undefined {
    this.skipSeparators();
    const s = this.s;
    const start = this.pos;
    let i = start;
    if (s[i] === '+' || s[i] === '-') i++;
    let digits = 0;
    while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
      i++;
      digits++;
    }
    if (s[i] === '.') {
      i++;
      while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
        i++;
        digits++;
      }
    }
    if (!digits) return undefined;
    if (s[i] === 'e' || s[i] === 'E') {
      let j = i + 1;
      if (s[j] === '+' || s[j] === '-') j++;
      let ed = 0;
      while (j < s.length && s.charCodeAt(j) >= 48 && s.charCodeAt(j) <= 57) {
        j++;
        ed++;
      }
      if (ed) i = j;
    }
    const v = parseFloat(s.slice(start, i));
    if (!Number.isFinite(v)) return undefined;
    this.pos = i;
    return v;
  }

  /** An arc flag: a single 0 or 1, which may be written with no separator after it. */
  flag(): boolean | undefined {
    this.skipSeparators();
    const c = this.s[this.pos];
    if (c === '0' || c === '1') {
      this.pos++;
      return c === '1';
    }
    return undefined;
  }
}

/** Reads a list of numbers (points, viewBox, dash arrays); undefined if any item is not a number. */
export function parseNumberList(text: string): number[] | undefined {
  const sc = new NumberScanner(text);
  const out: number[] = [];
  while (!sc.atEnd()) {
    const n = sc.number();
    if (n === undefined) return undefined;
    out.push(n);
  }
  return out;
}

/** Reads an SVG transform list. Undefined when it is not valid (the element then has no transform). */
export function parseTransform(text: string): Matrix | undefined {
  let m: Matrix = IDENTITY;
  const s = text;
  let pos = 0;
  const re = /\s*,?\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/y;
  for (;;) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos++;
    if (pos >= s.length) return m;
    re.lastIndex = pos;
    const mt = re.exec(s);
    if (!mt) return undefined;
    pos = re.lastIndex;
    const args = parseNumberList(mt[2]);
    if (!args) return undefined;
    let t: Matrix;
    switch (mt[1]) {
      case 'matrix':
        if (args.length !== 6) return undefined;
        t = args as Matrix;
        break;
      case 'translate':
        if (args.length < 1 || args.length > 2) return undefined;
        t = translate(args[0], args[1] ?? 0);
        break;
      case 'scale':
        if (args.length < 1 || args.length > 2) return undefined;
        t = scale(args[0], args[1] ?? args[0]);
        break;
      case 'rotate': {
        if (args.length !== 1 && args.length !== 3) return undefined;
        const r = (args[0] * Math.PI) / 180;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        t = [cos, sin, -sin, cos, 0, 0];
        if (args.length === 3) t = multiply(multiply(translate(-args[1], -args[2]), t), translate(args[1], args[2]));
        break;
      }
      case 'skewX':
        if (args.length !== 1) return undefined;
        t = [1, 0, Math.tan((args[0] * Math.PI) / 180), 1, 0, 0];
        break;
      default:
        if (args.length !== 1) return undefined;
        t = [1, Math.tan((args[0] * Math.PI) / 180), 0, 1, 0, 0];
    }
    // Each transform applies to the coordinates first, so the list composes right to left.
    m = multiply(t, m);
  }
}

export interface PathResult {
  segments: Segment[];
  /** Set when the data has an error; the path is drawn up to it (SVG 1.1, F.2). */
  error?: string;
}

/** Reads path data into absolute M/L/C/Z segments. */
export function parsePath(d: string, tick?: (n: number) => void): PathResult {
  const sc = new NumberScanner(d);
  const segs: Segment[] = [];
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  // Reflection points for S/T.
  let lastCubic: [number, number] | undefined;
  let lastQuad: [number, number] | undefined;
  let cmd = '';
  let first = true;
  let open = false; // a subpath has started (for an implicit moveto after Z)
  const s = d;
  for (;;) {
    sc.skipSeparators();
    if (sc.pos >= s.length) break;
    tick?.(1);
    const ch = s[sc.pos];
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) {
      cmd = ch;
      sc.pos++;
    } else if (!cmd || cmd === 'Z' || cmd === 'z') {
      return { segments: segs, error: `unexpected "${ch}" in the path data` };
    } else if (cmd === 'M') cmd = 'L';
    else if (cmd === 'm') cmd = 'l';
    if (first && cmd !== 'M' && cmd !== 'm') return { segments: segs, error: 'the path data does not start with a moveto' };
    first = false;
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    const need = (n: number): number[] | undefined => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) {
        const v = sc.number();
        if (v === undefined) return undefined;
        out.push(v);
      }
      return out;
    };
    const ensureOpen = (): void => {
      if (!open) {
        segs.push({ op: 'M', x: cx, y: cy });
        open = true;
      }
    };
    let reflectCubic: [number, number] | undefined;
    let reflectQuad: [number, number] | undefined;
    switch (cmd) {
      case 'M':
      case 'm': {
        const a = need(2);
        if (!a) return { segments: segs, error: 'a moveto needs two numbers' };
        cx = ox + a[0];
        cy = oy + a[1];
        sx = cx;
        sy = cy;
        segs.push({ op: 'M', x: cx, y: cy });
        open = true;
        break;
      }
      case 'L':
      case 'l': {
        const a = need(2);
        if (!a) return { segments: segs, error: 'a lineto needs two numbers' };
        ensureOpen();
        cx = ox + a[0];
        cy = oy + a[1];
        segs.push({ op: 'L', x: cx, y: cy });
        break;
      }
      case 'H':
      case 'h': {
        const a = need(1);
        if (!a) return { segments: segs, error: 'a horizontal lineto needs a number' };
        ensureOpen();
        cx = ox + a[0];
        segs.push({ op: 'L', x: cx, y: cy });
        break;
      }
      case 'V':
      case 'v': {
        const a = need(1);
        if (!a) return { segments: segs, error: 'a vertical lineto needs a number' };
        ensureOpen();
        cy = oy + a[0];
        segs.push({ op: 'L', x: cx, y: cy });
        break;
      }
      case 'C':
      case 'c': {
        const a = need(6);
        if (!a) return { segments: segs, error: 'a curveto needs six numbers' };
        ensureOpen();
        const x2 = ox + a[2];
        const y2 = oy + a[3];
        cx = ox + a[4];
        cy = oy + a[5];
        segs.push({ op: 'C', x1: ox + a[0], y1: oy + a[1], x2, y2, x: cx, y: cy });
        reflectCubic = [x2, y2];
        break;
      }
      case 'S':
      case 's': {
        const a = need(4);
        if (!a) return { segments: segs, error: 'a smooth curveto needs four numbers' };
        ensureOpen();
        const x1 = lastCubic ? 2 * cx - lastCubic[0] : cx;
        const y1 = lastCubic ? 2 * cy - lastCubic[1] : cy;
        const x2 = ox + a[0];
        const y2 = oy + a[1];
        cx = ox + a[2];
        cy = oy + a[3];
        segs.push({ op: 'C', x1, y1, x2, y2, x: cx, y: cy });
        reflectCubic = [x2, y2];
        break;
      }
      case 'Q':
      case 'q': {
        const a = need(4);
        if (!a) return { segments: segs, error: 'a quadratic curveto needs four numbers' };
        ensureOpen();
        const qx = ox + a[0];
        const qy = oy + a[1];
        const x = ox + a[2];
        const y = oy + a[3];
        segs.push(quadToCubic(cx, cy, qx, qy, x, y));
        cx = x;
        cy = y;
        reflectQuad = [qx, qy];
        break;
      }
      case 'T':
      case 't': {
        const a = need(2);
        if (!a) return { segments: segs, error: 'a smooth quadratic curveto needs two numbers' };
        ensureOpen();
        const qx = lastQuad ? 2 * cx - lastQuad[0] : cx;
        const qy = lastQuad ? 2 * cy - lastQuad[1] : cy;
        const x = ox + a[0];
        const y = oy + a[1];
        segs.push(quadToCubic(cx, cy, qx, qy, x, y));
        cx = x;
        cy = y;
        reflectQuad = [qx, qy];
        break;
      }
      case 'A':
      case 'a': {
        const r = need(3);
        const large = r && sc.flag();
        const sweep = large !== undefined ? sc.flag() : undefined;
        const p = sweep !== undefined ? need(2) : undefined;
        if (!r || large === undefined || sweep === undefined || !p) return { segments: segs, error: 'an arc needs seven values' };
        ensureOpen();
        const x = ox + p[0];
        const y = oy + p[1];
        arcToCubics(cx, cy, r[0], r[1], r[2], large, sweep, x, y, segs);
        cx = x;
        cy = y;
        break;
      }
      default: {
        // Z: close; the current point goes back to the subpath's start.
        if (open) segs.push({ op: 'Z' });
        cx = sx;
        cy = sy;
        open = false;
      }
    }
    lastCubic = reflectCubic;
    lastQuad = reflectQuad;
  }
  return { segments: segs };
}

function quadToCubic(x0: number, y0: number, qx: number, qy: number, x: number, y: number): Segment {
  return { op: 'C', x1: x0 + (2 / 3) * (qx - x0), y1: y0 + (2 / 3) * (qy - y0), x2: x + (2 / 3) * (qx - x), y2: y + (2 / 3) * (qy - y), x, y };
}

/** An elliptical arc as cubic Beziers, each spanning at most 90 degrees (SVG 1.1, F.6.5 and F.6.6). */
export function arcToCubics(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  angleDeg: number,
  large: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
  out: Segment[],
): void {
  if (x1 === x2 && y1 === y2) return;
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (!rx || !ry) {
    out.push({ op: 'L', x: x2, y: y2 });
    return;
  }
  const phi = ((angleDeg % 360) * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy;
  const y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const k = Math.sqrt(lambda);
    rx *= k;
    ry *= k;
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let coef = den ? Math.sqrt(Math.max(0, num / den)) : 0;
  if (large === sweep) coef = -coef;
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number): number => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const theta1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let delta = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  else if (sweep && delta < 0) delta += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9));
  const step = delta / n;
  const t = (4 / 3) * Math.tan(step / 4);
  let th = theta1;
  for (let i = 0; i < n; i++) {
    const c1 = Math.cos(th);
    const s1 = Math.sin(th);
    const th2 = th + step;
    const c2 = Math.cos(th2);
    const s2 = Math.sin(th2);
    // Unit-circle control points, then scaled, rotated and moved.
    const p = (ux: number, uy: number): [number, number] => [cos * rx * ux - sin * ry * uy + cx, sin * rx * ux + cos * ry * uy + cy];
    const [ax, ay] = p(c1 - t * s1, s1 + t * c1);
    const [bx, by] = p(c2 + t * s2, s2 - t * c2);
    const [ex, ey] = i === n - 1 ? [x2, y2] : p(c2, s2);
    out.push({ op: 'C', x1: ax, y1: ay, x2: bx, y2: by, x: ex, y: ey });
    th = th2;
  }
}

/** The constant for a quarter circle drawn as one cubic Bezier. */
const KAPPA = 0.5522847498307936;

export function ellipsePath(cx: number, cy: number, rx: number, ry: number): Segment[] {
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    { op: 'M', x: cx + rx, y: cy },
    { op: 'C', x1: cx + rx, y1: cy + ky, x2: cx + kx, y2: cy + ry, x: cx, y: cy + ry },
    { op: 'C', x1: cx - kx, y1: cy + ry, x2: cx - rx, y2: cy + ky, x: cx - rx, y: cy },
    { op: 'C', x1: cx - rx, y1: cy - ky, x2: cx - kx, y2: cy - ry, x: cx, y: cy - ry },
    { op: 'C', x1: cx + kx, y1: cy - ry, x2: cx + rx, y2: cy - ky, x: cx + rx, y: cy },
    { op: 'Z' },
  ];
}

export function rectPath(x: number, y: number, w: number, h: number, rxIn: number, ryIn: number): Segment[] {
  const rx = Math.min(rxIn, w / 2);
  const ry = Math.min(ryIn, h / 2);
  if (rx <= 0 || ry <= 0) {
    return [{ op: 'M', x, y }, { op: 'L', x: x + w, y }, { op: 'L', x: x + w, y: y + h }, { op: 'L', x, y: y + h }, { op: 'Z' }];
  }
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  const r = x + w;
  const b = y + h;
  return [
    { op: 'M', x: x + rx, y },
    { op: 'L', x: r - rx, y },
    { op: 'C', x1: r - rx + kx, y1: y, x2: r, y2: y + ry - ky, x: r, y: y + ry },
    { op: 'L', x: r, y: b - ry },
    { op: 'C', x1: r, y1: b - ry + ky, x2: r - rx + kx, y2: b, x: r - rx, y: b },
    { op: 'L', x: x + rx, y: b },
    { op: 'C', x1: x + rx - kx, y1: b, x2: x, y2: b - ry + ky, x, y: b - ry },
    { op: 'L', x, y: y + ry },
    { op: 'C', x1: x, y1: y + ry - ky, x2: x + rx - kx, y2: y, x: x + rx, y },
    { op: 'Z' },
  ];
}

export function transformPath(path: Segment[], m: Matrix): Segment[] {
  if (isIdentity(m)) return path;
  return path.map((s) => {
    switch (s.op) {
      case 'M':
      case 'L': {
        const [x, y] = apply(m, s.x, s.y);
        return { op: s.op, x, y };
      }
      case 'C': {
        const [x1, y1] = apply(m, s.x1, s.y1);
        const [x2, y2] = apply(m, s.x2, s.y2);
        const [x, y] = apply(m, s.x, s.y);
        return { op: 'C', x1, y1, x2, y2, x, y };
      }
      default:
        return s;
    }
  });
}

/** Reverses the direction of every subpath (keeps each subpath's own fill region). */
export function reversePath(path: Segment[]): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < path.length) {
    if (path[i].op !== 'M') {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < path.length && path[j].op !== 'M') j++;
    const sub = path.slice(i, j);
    const closed = sub[sub.length - 1].op === 'Z';
    const pts: Segment[] = sub.filter((s) => s.op !== 'Z');
    const ends: [number, number][] = pts.map((s) => [(s as { x: number }).x, (s as { y: number }).y]);
    const last = ends[ends.length - 1];
    out.push({ op: 'M', x: last[0], y: last[1] });
    for (let k = pts.length - 1; k >= 1; k--) {
      const s = pts[k];
      const prev = ends[k - 1];
      if (s.op === 'C') out.push({ op: 'C', x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, x: prev[0], y: prev[1] });
      else out.push({ op: 'L', x: prev[0], y: prev[1] });
    }
    if (closed) out.push({ op: 'Z' });
    i = j;
  }
  return out;
}

/** The signed area of a path's polygon of on-curve and control points (sign gives the winding direction). */
export function signedArea(path: Segment[]): number {
  let area = 0;
  let sx = 0;
  let sy = 0;
  let px = 0;
  let py = 0;
  const edge = (x: number, y: number): void => {
    area += px * y - x * py;
    px = x;
    py = y;
  };
  for (const s of path) {
    if (s.op === 'M') {
      area += px * sy - sx * py;
      sx = px = s.x;
      sy = py = s.y;
    } else if (s.op === 'L') edge(s.x, s.y);
    else if (s.op === 'C') {
      edge(s.x1, s.y1);
      edge(s.x2, s.y2);
      edge(s.x, s.y);
    } else {
      edge(sx, sy);
    }
  }
  area += px * sy - sx * py;
  return area / 2;
}

/** A box [x0, y0, x1, y1]; empty when x0 > x1. */
export type Box = [number, number, number, number];

export function emptyBox(): Box {
  return [Infinity, Infinity, -Infinity, -Infinity];
}

export function isEmptyBox(b: Box): boolean {
  return !(b[0] <= b[2] && b[1] <= b[3]);
}

export function addPoint(b: Box, x: number, y: number): void {
  if (x < b[0]) b[0] = x;
  if (y < b[1]) b[1] = y;
  if (x > b[2]) b[2] = x;
  if (y > b[3]) b[3] = y;
}

export function unionBox(a: Box, b: Box): void {
  if (isEmptyBox(b)) return;
  addPoint(a, b[0], b[1]);
  addPoint(a, b[2], b[3]);
}

export function intersectBox(a: Box, b: Box): Box {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

/** The tight box of a path after the matrix m (curve extrema solved exactly). */
export function pathBox(path: Segment[], m: Matrix = IDENTITY): Box {
  const box = emptyBox();
  let px = 0;
  let py = 0;
  let sx = 0;
  let sy = 0;
  for (const s of path) {
    if (s.op === 'M' || s.op === 'L') {
      const [x, y] = apply(m, s.x, s.y);
      addPoint(box, x, y);
      px = x;
      py = y;
      if (s.op === 'M') {
        sx = x;
        sy = y;
      }
    } else if (s.op === 'C') {
      const [x1, y1] = apply(m, s.x1, s.y1);
      const [x2, y2] = apply(m, s.x2, s.y2);
      const [x, y] = apply(m, s.x, s.y);
      addPoint(box, x, y);
      for (const t of cubicExtrema(px, x1, x2, x)) addPoint(box, cubicAt(px, x1, x2, x, t), cubicAt(py, y1, y2, y, t));
      for (const t of cubicExtrema(py, y1, y2, y)) addPoint(box, cubicAt(px, x1, x2, x, t), cubicAt(py, y1, y2, y, t));
      px = x;
      py = y;
    } else {
      px = sx;
      py = sy;
    }
  }
  return box;
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function cubicExtrema(p0: number, p1: number, p2: number, p3: number): number[] {
  // Derivative: 3[(p1-p0)(1-t)^2 + 2(p2-p1)(1-t)t + (p3-p2)t^2] = a t^2 + b t + c.
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;
  const out: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) out.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const r = Math.sqrt(disc);
      out.push((-b + r) / (2 * a), (-b - r) / (2 * a));
    }
  }
  return out.filter((t) => t > 0 && t < 1);
}

/** The box of a box's four corners after the matrix m. */
export function transformBox(b: Box, m: Matrix): Box {
  if (isEmptyBox(b)) return emptyBox();
  const out = emptyBox();
  for (const [x, y] of [
    [b[0], b[1]],
    [b[2], b[1]],
    [b[0], b[3]],
    [b[2], b[3]],
  ]) {
    const [tx, ty] = apply(m, x, y);
    addPoint(out, tx, ty);
  }
  return out;
}
