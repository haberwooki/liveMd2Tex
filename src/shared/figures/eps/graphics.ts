// The graphics state and the drawing it produces (PLRM 4.2-4.5). Paths are kept in device space, which here is
// the figure's own space: PostScript's default user space is 1/72 inch with y up, the same as PDF's, so the
// default CTM is the identity and a filled path goes into the display list as it is. A stroke depends on the CTM
// when it is made (the pen is shaped by it), so it is emitted in user space under a `transform` unless the CTM is a
// plain rotation and scale, when the width is scaled instead.
//
// Clipping: the display list's save/restore only nests, while PostScript can drop a clip at any time (grestore,
// initclip, setgstate). So each paint first brings the emitted clips in line with the current clip list: it
// restores past the clips that are no longer in force and opens a save and clip for each new one.

import type { Color, Matrix, Op, Paint, Segment, StrokeStyle } from '../displayList';
import type { GraphicsHooks, Interp } from './interpreter';
import { IDENTITY, apply, applyDelta, invert, mul, similarityScale } from './matrix';
import { PSError, type PSDict, type PSObject } from './objects';

export type ColorSpace =
  | { fam: 'DeviceGray' }
  | { fam: 'DeviceRGB' }
  | { fam: 'DeviceCMYK' }
  | { fam: 'Indexed'; base: ColorSpace; hival: number; lookup: Uint8Array | null; proc: PSObject | null }
  | { fam: 'Separation'; alt: ColorSpace; tint: PSObject; none: boolean; obj: PSObject }
  | { fam: 'DeviceN'; alt: ColorSpace; tint: PSObject; n: number; obj: PSObject }
  | { fam: 'Pattern'; base: ColorSpace | null; obj: PSObject }
  | { fam: 'CIE'; n: number; approx: ColorSpace; obj: PSObject };

export const GRAY: ColorSpace = { fam: 'DeviceGray' };
export const RGB: ColorSpace = { fam: 'DeviceRGB' };
export const CMYK: ColorSpace = { fam: 'DeviceCMYK' };

export function components(cs: ColorSpace): number {
  switch (cs.fam) {
    case 'DeviceGray':
    case 'Indexed':
    case 'Separation':
      return 1;
    case 'DeviceRGB':
      return 3;
    case 'DeviceCMYK':
      return 4;
    case 'DeviceN':
      return cs.n;
    case 'Pattern':
      return cs.base ? components(cs.base) : 0;
    case 'CIE':
      return cs.n;
  }
}

/** The initial colour of a space (PLRM 4.8: black for device spaces, index 0, full tint). */
export function initialComps(cs: ColorSpace): number[] {
  switch (cs.fam) {
    case 'DeviceGray':
    case 'Indexed':
      return [0];
    case 'DeviceRGB':
      return [0, 0, 0];
    case 'DeviceCMYK':
      return [0, 0, 0, 1];
    case 'Separation':
      return [1];
    case 'DeviceN':
      return new Array<number>(cs.n).fill(1);
    case 'Pattern':
      return [];
    case 'CIE':
      return new Array<number>(cs.n).fill(0);
  }
}

export interface ClipEntry {
  path: Segment[];
  rule: 'nonzero' | 'evenodd';
}

export interface GState {
  ctm: Matrix;
  path: Segment[];
  cp: [number, number] | null;
  start: [number, number] | null;
  clip: ClipEntry[];
  cs: ColorSpace;
  comps: number[];
  pattern: PSDict | null;
  lineWidth: number;
  lineCap: 0 | 1 | 2;
  lineJoin: 0 | 1 | 2;
  miterLimit: number;
  dash: number[];
  dashPhase: number;
  font: PSDict | null;
  flat: number;
  strokeAdjust: boolean;
  /** Fill (and image) opacity from the transparency extensions some producers use (1 when none). */
  alpha: number;
  /** Stroke opacity from the same extensions. */
  strokeAlpha: number;
  /** After `nulldevice`: nothing is drawn (the device is part of the graphics state). */
  nullDevice: boolean;
  /** Clip paths kept by clipsave (LanguageLevel 3), newest last. */
  clipSaves: ClipEntry[][];
}

export function initialState(): GState {
  return {
    ctm: IDENTITY,
    path: [],
    cp: null,
    start: null,
    clip: [],
    cs: GRAY,
    comps: [0],
    pattern: null,
    lineWidth: 1,
    lineCap: 0,
    lineJoin: 0,
    miterLimit: 10,
    dash: [],
    dashPhase: 0,
    font: null,
    flat: 1,
    strokeAdjust: false,
    alpha: 1,
    strokeAlpha: 1,
    nullDevice: false,
    clipSaves: [],
  };
}

export function cloneState(g: GState): GState {
  return { ...g, path: g.path.slice(), comps: g.comps.slice(), dash: g.dash.slice(), clipSaves: g.clipSaves.slice() };
}

/** Paint for a fill or stroke that needs more than a colour (patterns): set by the shading module. */
export type PatternPainter = (g: Graphics, pattern: PSDict, path: Segment[] | null, rule: 'nonzero' | 'evenodd', stroke: boolean) => Paint | null;

export class Graphics implements GraphicsHooks {
  gs: GState = initialState();
  stack: GState[] = [];
  readonly ops: Op[] = [];
  /** Where ops go: the figure, or a group being built. */
  private out: Op[] = this.ops;
  private emittedClips: ClipEntry[] = [];
  /** Above 0, painting draws nothing (measuring glyph widths). */
  measuring = 0;
  /** Painting draws nothing: while measuring, or after `nulldevice` until the state is restored. */
  get nullDepth(): number {
    return this.measuring + (this.gs.nullDevice ? 1 : 0);
  }
  private tintCache = new Map<string, Color>();
  patternPainter: PatternPainter | null = null;
  /** Bytes of path data made, for the memory budget. */
  readonly ip: Interp;
  pageBox: [number, number, number, number] = [0, 0, 612, 792];

  constructor(ip: Interp) {
    this.ip = ip;
  }

  // ---- state stack ------------------------------------------------------------------------------------------

  gsave(): void {
    if (this.stack.length >= 1000) throw new PSError('limitcheck', 'gsave nested too deeply');
    this.stack.push(cloneState(this.gs));
    this.ip.alloc(64 + this.gs.path.length * 24);
  }

  grestore(): void {
    const g = this.stack.pop();
    if (g) this.gs = g;
  }

  grestoreAll(): void {
    if (this.stack.length > 0) {
      this.gs = this.stack[0];
      this.stack.length = 0;
    }
  }

  saveDepth(): number {
    this.gsave();
    return this.stack.length;
  }

  restoreDepth(depth: number): void {
    while (this.stack.length > depth) this.stack.pop();
    this.grestore();
  }

  // ---- paths -----------------------------------------------------------------------------------------------

  private addSeg(s: Segment): void {
    if (!segIsFinite(s)) throw new PSError('undefinedresult', 'a path point out of range');
    if (this.gs.path.length >= 5_000_000) throw new PSError('limitcheck', 'path too long');
    if ((this.gs.path.length & 255) === 0) this.ip.alloc(256 * 48);
    this.gs.path.push(s);
  }

  moveToDevice(x: number, y: number): void {
    const p = this.gs.path;
    const last = p[p.length - 1];
    if (last && last.op === 'M') p.pop(); // consecutive movetos: the last one counts
    this.addSeg({ op: 'M', x, y });
    this.gs.cp = [x, y];
    this.gs.start = [x, y];
  }

  lineToDevice(x: number, y: number): void {
    if (!this.gs.cp) throw new PSError('nocurrentpoint');
    this.ensureSubpath();
    this.addSeg({ op: 'L', x, y });
    this.gs.cp = [x, y];
  }

  curveToDevice(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    if (!this.gs.cp) throw new PSError('nocurrentpoint');
    this.ensureSubpath();
    this.addSeg({ op: 'C', x1, y1, x2, y2, x, y });
    this.gs.cp = [x, y];
  }

  /** After closepath, a segment starts a new subpath at the current point (PLRM: closepath). */
  private ensureSubpath(): void {
    const p = this.gs.path;
    const last = p[p.length - 1];
    if (last && last.op === 'Z' && this.gs.cp) {
      this.addSeg({ op: 'M', x: this.gs.cp[0], y: this.gs.cp[1] });
      this.gs.start = [this.gs.cp[0], this.gs.cp[1]];
    }
  }

  closePath(): void {
    const p = this.gs.path;
    const last = p[p.length - 1];
    if (!last || last.op === 'Z') return;
    if (last.op === 'M') return; // a lone moveto: nothing to close
    this.addSeg({ op: 'Z' });
    if (this.gs.start) this.gs.cp = [this.gs.start[0], this.gs.start[1]];
  }

  newPath(): void {
    this.gs.path = [];
    this.gs.cp = null;
    this.gs.start = null;
  }

  moveTo(x: number, y: number): void {
    const [dx, dy] = apply(this.gs.ctm, x, y);
    this.moveToDevice(dx, dy);
  }

  lineTo(x: number, y: number): void {
    const [dx, dy] = apply(this.gs.ctm, x, y);
    this.lineToDevice(dx, dy);
  }

  curveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    const m = this.gs.ctm;
    const a = apply(m, x1, y1);
    const b = apply(m, x2, y2);
    const c = apply(m, x, y);
    this.curveToDevice(a[0], a[1], b[0], b[1], c[0], c[1]);
  }

  /** The current point in user space. */
  currentPoint(): [number, number] {
    if (!this.gs.cp) throw new PSError('nocurrentpoint');
    const inv = invert(this.gs.ctm);
    if (!inv) throw new PSError('undefinedresult', 'the CTM cannot be inverted');
    return apply(inv, this.gs.cp[0], this.gs.cp[1]);
  }

  relative(dx: number, dy: number): [number, number] {
    if (!this.gs.cp) throw new PSError('nocurrentpoint');
    const [ddx, ddy] = applyDelta(this.gs.ctm, dx, dy);
    return [this.gs.cp[0] + ddx, this.gs.cp[1] + ddy];
  }

  /** An arc in user space, as Beziers of at most 90 degrees each (PLRM: arc, arcn). */
  arc(cx: number, cy: number, r: number, a1: number, a2: number, ccw: boolean): void {
    if (![cx, cy, r, a1, a2].every(Number.isFinite)) throw new PSError('undefinedresult', 'an arc with a number out of range');
    // PLRM: arc adds 360 to the end angle until it is not below the start (arcn the mirror image). Done in one step,
    // so a huge angle cannot loop; then more than 64 full turns is refused.
    if (ccw) {
      if (a2 < a1) a2 = a1 + ((((a2 - a1) % 360) + 360) % 360);
    } else if (a2 > a1) a2 = a1 - ((((a1 - a2) % 360) + 360) % 360);
    const sweep = a2 - a1;
    if (Math.abs(sweep) > 360 * 64) throw new PSError('limitcheck', 'an arc of more than 64 turns');
    const rad = (d: number): number => (d * Math.PI) / 180;
    const x0 = cx + r * Math.cos(rad(a1));
    const y0 = cy + r * Math.sin(rad(a1));
    if (this.gs.cp) this.lineTo(x0, y0);
    else this.moveTo(x0, y0);
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / 90 - 1e-9));
    const step = sweep / n;
    const k = (4 / 3) * Math.tan(rad(step) / 4);
    let a = a1;
    for (let i = 0; i < n; i++) {
      const b = a + step;
      const ca = Math.cos(rad(a));
      const sa = Math.sin(rad(a));
      const cb = Math.cos(rad(b));
      const sb = Math.sin(rad(b));
      this.curveTo(cx + r * (ca - k * sa), cy + r * (sa + k * ca), cx + r * (cb + k * sb), cy + r * (sb - k * cb), cx + r * cb, cy + r * sb);
      a = b;
    }
  }

  /** arct/arcto: the tangent points of an arc of radius r fitted between two lines. */
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): [number, number, number, number] {
    const [x0, y0] = this.currentPoint();
    const ux = x0 - x1;
    const uy = y0 - y1;
    const vx = x2 - x1;
    const vy = y2 - y1;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    const cross = ux * vy - uy * vx;
    if (lu === 0 || lv === 0 || Math.abs(cross) < 1e-12 * lu * lv || r === 0) {
      this.lineTo(x1, y1);
      return [x1, y1, x1, y1];
    }
    const cosT = (ux * vx + uy * vy) / (lu * lv);
    const half = Math.acos(Math.max(-1, Math.min(1, cosT))) / 2;
    const d = r / Math.tan(half);
    const t1x = x1 + (ux / lu) * d;
    const t1y = y1 + (uy / lu) * d;
    const t2x = x1 + (vx / lv) * d;
    const t2y = y1 + (vy / lv) * d;
    // Centre: along the bisector, at r / sin(half) from the corner.
    const bx = ux / lu + vx / lv;
    const by = uy / lu + vy / lv;
    const lb = Math.hypot(bx, by);
    const dc = r / Math.sin(half);
    const cx = x1 + (bx / lb) * dc;
    const cy = y1 + (by / lb) * dc;
    const a1 = (Math.atan2(t1y - cy, t1x - cx) * 180) / Math.PI;
    const a2 = (Math.atan2(t2y - cy, t2x - cx) * 180) / Math.PI;
    this.arc(cx, cy, r, a1, a2, cross < 0);
    return [t1x, t1y, t2x, t2y];
  }

  /** Bounding box of the path in user space (pathbbox). */
  pathBBox(): [number, number, number, number] {
    if (!this.gs.cp && this.gs.path.length === 0) throw new PSError('nocurrentpoint');
    const inv = invert(this.gs.ctm);
    if (!inv) throw new PSError('undefinedresult');
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const add = (x: number, y: number): void => {
      const [ux, uy] = apply(inv, x, y);
      if (ux < x0) x0 = ux;
      if (uy < y0) y0 = uy;
      if (ux > x1) x1 = ux;
      if (uy > y1) y1 = uy;
    };
    for (const s of this.gs.path) {
      if (s.op === 'Z') continue;
      if (s.op === 'C') {
        add(s.x1, s.y1);
        add(s.x2, s.y2);
      }
      add(s.x, s.y);
    }
    if (x0 === Infinity && this.gs.cp) add(this.gs.cp[0], this.gs.cp[1]);
    return [x0, y0, x1, y1];
  }

  /** flattenpath: curves to line segments (device space). */
  flatten(): void {
    const out: Segment[] = [];
    let cx = 0;
    let cy = 0;
    for (const s of this.gs.path) {
      if (s.op === 'C') {
        this.ip.tick();
        const n = Math.min(64, Math.max(2, Math.ceil(Math.hypot(s.x - cx, s.y - cy) / Math.max(0.2, this.gs.flat))));
        for (let i = 1; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          out.push({
            op: 'L',
            x: u * u * u * cx + 3 * u * u * t * s.x1 + 3 * u * t * t * s.x2 + t * t * t * s.x,
            y: u * u * u * cy + 3 * u * u * t * s.y1 + 3 * u * t * t * s.y2 + t * t * t * s.y,
          });
        }
        cx = s.x;
        cy = s.y;
      } else {
        out.push(s);
        if (s.op !== 'Z') {
          cx = s.x;
          cy = s.y;
        }
      }
    }
    this.ip.alloc(out.length * 48);
    this.gs.path = out;
  }

  /** reversepath: each subpath backwards. */
  reverse(): void {
    const subs: Segment[][] = [];
    for (const s of this.gs.path) {
      if (s.op === 'M') subs.push([s]);
      else if (subs.length) subs[subs.length - 1].push(s);
    }
    const out: Segment[] = [];
    for (const sub of subs) {
      const closed = sub[sub.length - 1].op === 'Z';
      const segs = sub.filter((s): s is Exclude<Segment, { op: 'Z' }> => s.op !== 'Z');
      const pts = segs.map((s) => [s.x, s.y]);
      const last = pts[pts.length - 1];
      out.push({ op: 'M', x: last[0], y: last[1] });
      for (let i = segs.length - 1; i >= 1; i--) {
        const s = segs[i];
        const p = pts[i - 1];
        if (s.op === 'C') out.push({ op: 'C', x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, x: p[0], y: p[1] });
        else out.push({ op: 'L', x: p[0], y: p[1] });
      }
      if (closed) out.push({ op: 'Z' });
    }
    this.gs.path = out;
  }

  // ---- colour ----------------------------------------------------------------------------------------------

  /** The device colour of components in a space (runs tint transforms; Indexed looks up its table). */
  deviceColor(cs: ColorSpace, comps: number[]): Color {
    const clamp = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
    switch (cs.fam) {
      case 'DeviceGray':
        return { space: 'gray', v: [clamp(comps[0] ?? 0)] };
      case 'DeviceRGB':
        return { space: 'rgb', v: [clamp(comps[0] ?? 0), clamp(comps[1] ?? 0), clamp(comps[2] ?? 0)] };
      case 'DeviceCMYK':
        return { space: 'cmyk', v: [clamp(comps[0] ?? 0), clamp(comps[1] ?? 0), clamp(comps[2] ?? 0), clamp(comps[3] ?? 0)] };
      case 'Indexed': {
        const n = components(cs.base);
        const i = Math.max(0, Math.min(cs.hival, Math.round(comps[0] ?? 0)));
        if (cs.lookup) {
          const vals: number[] = [];
          for (let k = 0; k < n; k++) vals.push((cs.lookup[i * n + k] ?? 0) / 255);
          return this.deviceColor(cs.base, vals);
        }
        if (cs.proc) return this.deviceColor(cs.base, this.runTint(cs.proc, [i], n));
        return this.deviceColor(cs.base, new Array<number>(n).fill(0));
      }
      case 'Separation':
      case 'DeviceN': {
        const key = `${cs.fam}:${comps.join(',')}`;
        const cached = this.tintCache.get(key);
        if (cached && this.tintCache.size < 100000) return cached;
        const n = components(cs.alt);
        const c = this.deviceColor(cs.alt, this.runTint(cs.tint, comps, n));
        this.tintCache.set(key, c);
        return c;
      }
      case 'CIE':
        return this.deviceColor(cs.approx, comps);
      case 'Pattern':
        return { space: 'gray', v: [0] };
    }
  }

  /** Run a tint transform (or an Indexed lookup procedure): components in, `n` numbers out. */
  runTint(proc: PSObject, comps: number[], n: number): number[] {
    const ip = this.ip;
    const base = ip.sp;
    for (const c of comps) ip.push({ t: 'real', v: c });
    ip.runNested(proc);
    if (ip.sp < base + n) throw new PSError('stackunderflow', 'a tint transform left too few numbers');
    const out = ip.popNums(n);
    ip.sp = base;
    return out;
  }

  /** The paint for the current colour; null when nothing should be painted (a /None separation). */
  currentPaint(path: Segment[] | null, rule: 'nonzero' | 'evenodd', stroke: boolean): Paint | null {
    const g = this.gs;
    if (g.cs.fam === 'Pattern') {
      if (!g.pattern) return null;
      if (!this.patternPainter) {
        this.ip.warn('a pattern fill was drawn in gray: patterns are not supported here');
        return { kind: 'color', color: { space: 'gray', v: [0.5] } };
      }
      return this.patternPainter(this, g.pattern, path, rule, stroke);
    }
    if (g.cs.fam === 'Separation' && g.cs.none) return null;
    return { kind: 'color', color: this.deviceColor(g.cs, g.comps) };
  }

  // ---- output ----------------------------------------------------------------------------------------------

  /** Begin collecting ops into a separate list (a pattern cell, a group); returns the list. */
  withOutput<T>(list: Op[], fn: () => T): T {
    const saveOut = this.out;
    const saveClips = this.emittedClips;
    this.out = list;
    this.emittedClips = [];
    try {
      return fn();
    } finally {
      this.closeClips();
      this.out = saveOut;
      this.emittedClips = saveClips;
    }
  }

  /** Bring the emitted clips in line with the current clip list. */
  private syncClips(): void {
    const want = this.gs.clip;
    const have = this.emittedClips;
    let k = 0;
    while (k < want.length && k < have.length && want[k] === have[k]) k++;
    for (let i = have.length; i > k; i--) this.out.push({ op: 'restore' });
    for (let i = k; i < want.length; i++) {
      this.out.push({ op: 'save' });
      this.out.push({ op: 'clip', path: want[i].path, rule: want[i].rule });
    }
    this.emittedClips = want.slice();
  }

  closeClips(): void {
    for (let i = 0; i < this.emittedClips.length; i++) this.out.push({ op: 'restore' });
    this.emittedClips = [];
  }

  /** Add a drawing op under the current clip. */
  emit(op: Op): void {
    if (this.nullDepth > 0) return;
    this.syncClips();
    if (this.out.length >= 2_000_000) throw new PSError('limitcheck', 'too many drawing operations');
    // The last guard: a number out of range never reaches the display list (the PDF writer cannot write it).
    if (!opIsFinite(op)) {
      this.ip.warn('a drawing operation with a number out of range was left out');
      return;
    }
    this.ip.alloc(64 + opSegments(op) * 48);
    this.out.push(op);
  }

  /** Several ops that belong together (a stroke under a transform), all under the current clip. */
  emitAll(ops: Op[]): void {
    if (this.nullDepth > 0) return;
    for (const op of ops) this.emit(op);
  }

  fill(rule: 'nonzero' | 'evenodd', keepPath = false): void {
    const path = this.gs.path;
    if (path.length > 0 && this.nullDepth === 0) {
      const paint = this.currentPaint(path, rule, false);
      if (paint) this.emit(this.withAlpha({ op: 'fill', path: path.slice(), rule, paint }));
    }
    if (!keepPath) this.newPath();
  }

  private withAlpha<T extends Op>(op: T): T {
    const a = op.op === 'stroke' ? this.gs.strokeAlpha : this.gs.alpha;
    if (a < 1 && (op.op === 'fill' || op.op === 'stroke' || op.op === 'image')) (op as { alpha?: number }).alpha = a;
    return op;
  }

  strokeStyle(scaleBy = 1): StrokeStyle {
    const g = this.gs;
    return {
      width: g.lineWidth * scaleBy,
      cap: g.lineCap,
      join: g.lineJoin,
      miterLimit: g.miterLimit,
      dash: g.dash.map((d) => d * scaleBy),
      dashPhase: g.dashPhase * scaleBy,
    };
  }

  stroke(keepPath = false): void {
    const g = this.gs;
    const path = g.path;
    if (path.length > 0 && this.nullDepth === 0) {
      const paint = this.currentPaint(path, 'nonzero', true);
      if (paint) {
        const s = similarityScale(g.ctm);
        if (s !== null) {
          this.emit(this.withAlpha({ op: 'stroke', path: path.slice(), style: this.strokeStyle(s), paint }));
        } else {
          const inv = invert(g.ctm);
          if (inv) {
            const userPath = transformPath(path, inv);
            const userPaint = paint.kind === 'color' ? paint : { ...paint, matrix: mul(paint.matrix, inv) };
            this.emitAll([
              { op: 'save' },
              { op: 'transform', m: g.ctm },
              this.withAlpha({ op: 'stroke', path: userPath, style: this.strokeStyle(), paint: userPaint }),
              { op: 'restore' },
            ]);
          }
        }
      }
    }
    if (!keepPath) this.newPath();
  }

  clip(rule: 'nonzero' | 'evenodd'): void {
    // A clip to an empty path clips everything away: keep it as an empty clip entry.
    if (!pathIsFinite(this.gs.path)) throw new PSError('undefinedresult', 'a clip path with a number out of range');
    this.ip.alloc(64 + this.gs.path.length * 48 + this.gs.clip.length * 8);
    this.gs.clip = [...this.gs.clip, { path: this.gs.path.slice(), rule }];
    if (this.gs.clip.length > 10000) throw new PSError('limitcheck', 'too many nested clips');
  }

  initClip(): void {
    this.gs.clip = [];
  }

  /** clippath: the current path becomes the clip (the last clip entry, or the page when there is none). */
  clipPath(): void {
    const c = this.gs.clip;
    if (c.length === 0) {
      const [x0, y0, x1, y1] = this.pageBox;
      this.gs.path = rectPath(x0, y0, x1 - x0, y1 - y0);
    } else this.gs.path = c[c.length - 1].path.slice();
    const last = this.gs.path[0];
    this.gs.cp = last && last.op === 'M' ? [last.x, last.y] : null;
    this.gs.start = this.gs.cp;
  }

  finish(): Op[] {
    this.out = this.ops;
    this.closeClips();
    return this.ops;
  }
}

function segIsFinite(s: Segment): boolean {
  if (s.op === 'Z') return true;
  if (s.op === 'C') return Number.isFinite(s.x1 + s.y1 + s.x2 + s.y2 + s.x + s.y);
  return Number.isFinite(s.x + s.y);
}

export function pathIsFinite(path: Segment[]): boolean {
  for (const s of path) if (!segIsFinite(s)) return false;
  return true;
}

const finiteList = (v: number[]): boolean => v.every(Number.isFinite);

function paintIsFinite(p: Paint): boolean {
  if (p.kind === 'color') return finiteList(p.color.v);
  return finiteList(p.coords) && finiteList(p.matrix) && p.stops.every((st) => Number.isFinite(st.offset) && finiteList(st.color.v));
}

/** Every number of an op is finite (no Infinity or NaN). */
export function opIsFinite(op: Op): boolean {
  switch (op.op) {
    case 'transform':
      return finiteList(op.m);
    case 'clip':
      return pathIsFinite(op.path);
    case 'fill':
      return pathIsFinite(op.path) && paintIsFinite(op.paint) && (op.alpha === undefined || Number.isFinite(op.alpha));
    case 'stroke': {
      const st = op.style;
      return pathIsFinite(op.path) && paintIsFinite(op.paint) && finiteList([st.width, st.miterLimit, st.dashPhase, ...st.dash]) && (op.alpha === undefined || Number.isFinite(op.alpha));
    }
    case 'image':
      return !op.image.stencil || finiteList(op.image.stencil.color.v);
    case 'group':
      return op.ops.every(opIsFinite);
    default:
      return true;
  }
}

function opSegments(op: Op): number {
  return op.op === 'fill' || op.op === 'stroke' || op.op === 'clip' ? op.path.length : 0;
}

export function transformPath(path: Segment[], m: Matrix): Segment[] {
  return path.map((s): Segment => {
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
      case 'Z':
        return s;
    }
  });
}

export function rectPath(x: number, y: number, w: number, h: number): Segment[] {
  return [{ op: 'M', x, y }, { op: 'L', x: x + w, y }, { op: 'L', x: x + w, y: y + h }, { op: 'L', x, y: y + h }, { op: 'Z' }];
}
