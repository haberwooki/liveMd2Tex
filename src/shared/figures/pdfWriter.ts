// Our own small PDF writer for one figure (docs/DESIGN.md, "Figures"). A converter turns an SVG or EPS file into a
// Figure (displayList.ts); this turns the Figure into a one-page PDF that pdfTeX and XeTeX include as a graphic.
//
// - PDF 1.4 with a classic cross-reference table, streams compressed with Flate. The caller gives the deflate
//   function (the converter thread passes Node's own zlib), so the writer runs anywhere, a browser included.
// - The same Figure gives the same bytes: no date, no /ID, numbers written with a fixed rule, objects in a fixed order.
// - No /Group on the page. pdfTeX warns ("multiple pdfs with page group included in a single page") when two figures
//   with a page group share a page, and that warning would reach the Problems panel. Transparency is drawn with an
//   ExtGState (constant alpha), soft masks (gradient stops with alpha, image alpha) and, for group opacity, a form
//   XObject with a transparency group of its own, which PDF allows inside a page that has none.
// - Gradients are shading patterns (types 2 and 3) with a stitching function of linear pieces. A gradient whose
//   stops carry alpha also gets a soft mask: a luminosity form that paints the same gradient in gray.
// - 16-bit images are written with 8 bits per component (16 bits needs PDF 1.5).
//
// The writer throws on input that cannot be a figure (a number that is not finite or too large, image data of the
// wrong size) and on a file over its size cap (PdfTooLargeError, checked while writing); the caller turns that into
// a placeholder and a warning that says why, as for any converter failure. An empty clip path clips everything away.

import { MAX_PAGE_SIDE } from '../figureFiles';
import type { Color, Figure, Image, Matrix, Op, Paint, Segment, Stop, StrokeStyle } from './displayList';

/**
 * The writer's options. `deflate`: Flate (zlib format, RFC 1950) for the streams; without it they are written as
 * they are (the tests read the content that way).
 */
export interface PdfWriteOptions {
  deflate?: (data: Uint8Array) => Uint8Array;
  /**
   * The largest file to write, bytes: the writer counts its streams (after Flate) as it goes, and the content text it
   * holds before Flate apart, and stops with a PdfTooLargeError as soon as either passes it, before the file is made.
   */
  maxBytes?: number;
}

/** The PDF would be larger than PdfWriteOptions.maxBytes. */
export class PdfTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the PDF would be larger than ${maxBytes} bytes`);
  }
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The figure holds a number a PDF cannot hold: not finite, or too large. */
export class PdfNumberError extends Error {
  constructor(readonly value: number) {
    super(Number.isFinite(value) ? `the figure holds a number too large for a PDF (${value})` : `the figure holds a number that is not finite (${value})`);
  }
}

/** A number as PDF text: at most 6 decimals, no exponent, no "-0", no trailing zeros. Not finite: an error. */
export function num(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e15) {
    throw new PdfNumberError(n);
  }
  let s = n.toFixed(6);
  if (s.includes('.')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s === '-0' ? '0' : s;
}

/** a × b, as PDF composes matrices (apply a, then b). */
export function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

/** The inverse of `m`, or null when it has none. */
export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return null;
  }
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** The box [x0 y0 x1 y1] that holds `box` after `m`. */
function mapBox(m: Matrix, box: [number, number, number, number]): [number, number, number, number] {
  const pts = [apply(m, box[0], box[1]), apply(m, box[2], box[1]), apply(m, box[0], box[3]), apply(m, box[2], box[3])];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The box of a path's points (control points included, which hold the curve). Null for an empty path. */
function pathBox(path: Segment[]): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  const add = (x: number, y: number) => {
    box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
  };
  for (const s of path) {
    if (s.op === 'C') {
      add(s.x1, s.y1);
      add(s.x2, s.y2);
      add(s.x, s.y);
    } else if (s.op !== 'Z') {
      add(s.x, s.y);
    }
  }
  return box;
}

/**
 * A path from its first move: segments before it have no current point to start from, so they are dropped (a path
 * with no move is empty).
 */
function fromMove(path: Segment[]): Segment[] {
  const first = path.findIndex((s) => s.op === 'M');
  return first < 0 ? [] : first === 0 ? path : path.slice(first);
}

/** A gradient with no stops paints nothing (SVG's rule for such a paint). */
const noPaint = (paint: Paint): boolean => paint.kind !== 'color' && paint.stops.length === 0;

const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** The number of components of a colour space. */
function components(space: Color['space']): number {
  return space === 'gray' ? 1 : space === 'rgb' ? 3 : 4;
}

const DEVICE: Record<Color['space'], string> = { gray: '/DeviceGray', rgb: '/DeviceRGB', cmyk: '/DeviceCMYK' };

/** The operator that sets a colour: g, rg, k (fill) or G, RG, K (stroke). */
function colorOp(color: Color, stroke: boolean): string {
  const op = color.space === 'gray' ? 'g' : color.space === 'rgb' ? 'rg' : 'k';
  return `${color.v.map((v) => num(clamp01(v))).join(' ')} ${stroke ? op.toUpperCase() : op}`;
}

/** One indirect object as it will be written: its dictionary (or other body) and, for a stream, its bytes. */
interface PdfObject {
  body: string;
  stream?: Uint8Array;
}

/**
 * Builds the objects of one figure's PDF. Objects are numbered in the order they are made, which depends only on the
 * figure, so the same figure gives the same file.
 */
class Builder {
  readonly objects: (PdfObject | null)[] = [];
  /** Resources shared by the page and every form (a resource dictionary may serve several content streams). */
  private readonly extGStates = new Map<string, string>();
  private readonly patterns: [string, number][] = [];
  private readonly shadings: [string, number][] = [];
  private readonly xobjects: [string, number][] = [];
  private readonly shadingKeys = new Map<string, number>();
  readonly resourcesRef: number;

  /** Bytes of streams written so far (after Flate), and of content text made so far (before), each against `maxBytes`. */
  private size = 0;
  private textSize = 0;

  constructor(
    private readonly deflate: ((data: Uint8Array) => Uint8Array) | undefined,
    private readonly maxBytes = Infinity,
  ) {
    this.resourcesRef = this.reserve();
  }

  /** Counts `n` bytes of stream output; past the cap, the writer stops. */
  count(n: number): void {
    this.size += n;
    if (this.size > this.maxBytes) {
      throw new PdfTooLargeError(this.maxBytes);
    }
  }

  /** Counts `n` bytes of content text, which is held whole before Flate; past the cap, the writer stops. */
  countText(n: number): void {
    this.textSize += n;
    if (this.textSize > this.maxBytes) {
      throw new PdfTooLargeError(this.maxBytes);
    }
  }

  /** A new object number, filled later. */
  reserve(): number {
    this.objects.push(null);
    return this.objects.length;
  }

  set(ref: number, object: PdfObject): void {
    this.objects[ref - 1] = object;
  }

  add(object: PdfObject): number {
    this.objects.push(object);
    return this.objects.length;
  }

  /** A stream object: its dictionary entries (without /Length and /Filter) and its bytes, compressed when asked. */
  streamObject(dict: string, data: Uint8Array): PdfObject {
    const bytes = this.deflate ? this.deflate(data) : data;
    this.count(bytes.length);
    const filter = this.deflate ? ' /Filter /FlateDecode' : '';
    return { body: `<<${dict}${filter} /Length ${bytes.length}>>`, stream: bytes };
  }

  /** The name of an ExtGState with these entries (one object for each distinct set). */
  extGState(entries: string): string {
    let name = this.extGStates.get(entries);
    if (name === undefined) {
      name = `GS${this.extGStates.size}`;
      this.extGStates.set(entries, name);
    }
    return name;
  }

  private extGStateRefs = new Map<string, number>();

  /** A shading dictionary object, shared by identical gradients. */
  shading(dict: string): number {
    let ref = this.shadingKeys.get(dict);
    if (ref === undefined) {
      ref = this.add({ body: dict });
      this.shadingKeys.set(dict, ref);
    }
    return ref;
  }

  /** A named shading for the `sh` operator (soft masks use it). */
  shadingName(ref: number): string {
    const found = this.shadings.find(([, r]) => r === ref);
    if (found) {
      return found[0];
    }
    const name = `Sh${this.shadings.length}`;
    this.shadings.push([name, ref]);
    return name;
  }

  pattern(ref: number): string {
    const name = `P${this.patterns.length}`;
    this.patterns.push([name, ref]);
    return name;
  }

  xobject(ref: number, prefix: 'Im' | 'Fm'): string {
    const name = `${prefix}${this.xobjects.filter(([n]) => n.startsWith(prefix)).length}`;
    this.xobjects.push([name, ref]);
    return name;
  }

  /** Writes the ExtGState objects and the shared resource dictionary; called once, after all content is made. */
  finishResources(): void {
    const gs: string[] = [];
    for (const [entries, name] of this.extGStates) {
      let ref = this.extGStateRefs.get(entries);
      if (ref === undefined) {
        ref = this.add({ body: `<< /Type /ExtGState${entries}>>` });
        this.extGStateRefs.set(entries, ref);
      }
      gs.push(`/${name} ${ref} 0 R`);
    }
    const parts: string[] = [];
    if (gs.length > 0) {
      parts.push(`/ExtGState << ${gs.join(' ')} >>`);
    }
    if (this.patterns.length > 0) {
      parts.push(`/Pattern << ${this.patterns.map(([n, r]) => `/${n} ${r} 0 R`).join(' ')} >>`);
    }
    if (this.shadings.length > 0) {
      parts.push(`/Shading << ${this.shadings.map(([n, r]) => `/${n} ${r} 0 R`).join(' ')} >>`);
    }
    if (this.xobjects.length > 0) {
      parts.push(`/XObject << ${this.xobjects.map(([n, r]) => `/${n} ${r} 0 R`).join(' ')} >>`);
    }
    this.set(this.resourcesRef, { body: `<< ${parts.join(' ')}${parts.length > 0 ? ' ' : ''}>>` });
  }
}

/** The function of a gradient: a stitching function of linear pieces between stops, or one piece. */
function gradientFunction(stops: { offset: number; v: number[] }[], n: number): string {
  const piece = (a: number[], b: number[]) => `<< /FunctionType 2 /Domain [0 1] /C0 [${a.map(num).join(' ')}] /C1 [${b.map(num).join(' ')}] /N 1 >>`;
  if (stops.length === 0) {
    const zero = new Array<number>(n).fill(0);
    return piece(zero, zero);
  }
  // Offsets clamped to 0..1 and never going back (SVG's rule); a stop at 0 and at 1 are added from the ends.
  const sorted: { offset: number; v: number[] }[] = [];
  let last = 0;
  for (const s of stops) {
    last = Math.max(last, clamp01(s.offset));
    sorted.push({ offset: last, v: s.v });
  }
  if (sorted[0].offset > 0) {
    sorted.unshift({ offset: 0, v: sorted[0].v });
  }
  if (sorted[sorted.length - 1].offset < 1) {
    sorted.push({ offset: 1, v: sorted[sorted.length - 1].v });
  }
  // A piece between two stops at the same offset has no width: the colour jumps there, between the pieces around it.
  // Two pieces that start at the same written offset (closer than the 6 decimals a number keeps): the first has no
  // width once written, so the later one takes its place.
  const pieces: { from: number; to: number; a: number[]; b: number[] }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i + 1].offset > sorted[i].offset) {
      const p = { from: sorted[i].offset, to: sorted[i + 1].offset, a: sorted[i].v, b: sorted[i + 1].v };
      if (pieces.length > 0 && num(pieces[pieces.length - 1].from) === num(p.from)) {
        pieces[pieces.length - 1] = p;
      } else {
        pieces.push(p);
      }
    }
  }
  if (pieces.length === 0) {
    const v = sorted[sorted.length - 1].v;
    return piece(v, v);
  }
  if (pieces.length === 1) {
    return piece(pieces[0].a, pieces[0].b);
  }
  const bounds = pieces.slice(1).map((p) => num(p.from));
  return `<< /FunctionType 3 /Domain [0 1] /Functions [${pieces.map((p) => piece(p.a, p.b)).join(' ')}] /Bounds [${bounds.join(' ')}] /Encode [${pieces.map(() => '0 1').join(' ')}] >>`;
}

type Gradient = Extract<Paint, { kind: 'axial' | 'radial' }>;

/** A shading dictionary for a gradient: its colours, or (alpha) its stops' alpha as gray. */
function shadingDict(g: Gradient, alpha: boolean): string {
  const space: Color['space'] = alpha ? 'gray' : (g.stops[0]?.color.space ?? 'gray');
  const n = components(space);
  const stops = g.stops.map((s: Stop) => {
    if (alpha) {
      return { offset: s.offset, v: [clamp01(s.alpha ?? 1)] };
    }
    if (s.color.space !== space) {
      throw new Error('a gradient mixes colour spaces');
    }
    return { offset: s.offset, v: s.color.v.map(clamp01) };
  });
  const type = g.kind === 'axial' ? 2 : 3;
  return `<< /ShadingType ${type} /ColorSpace ${DEVICE[space]} /Coords [${g.coords.map(num).join(' ')}] /Function ${gradientFunction(stops, n)} /Extend [${g.extend[0]} ${g.extend[1]}] >>`;
}

const hasAlphaStops = (g: Gradient): boolean => g.stops.some((s) => (s.alpha ?? 1) < 1);

/** Writes one content stream (the page's, or a form's), tracking the CTM from the stream's own start. */
class ContentWriter {
  private readonly out: string[] = [];
  private ctm: Matrix = IDENTITY;
  private readonly stack: Matrix[] = [];

  constructor(
    private readonly b: Builder,
    /** The figure's page box in this stream's own space (for a group's bounding box). */
    private readonly pageBox: [number, number, number, number],
    /** Maps this stream's space to the page (identity for the page itself). */
    private readonly toPage: Matrix,
  ) {}

  text(): string {
    return this.out.join('\n');
  }

  private emit(line: string): void {
    this.b.countText(line.length + 1);
    this.out.push(line);
  }

  private path(path: Segment[]): string {
    return path
      .map((s) => {
        switch (s.op) {
          case 'M':
            return `${num(s.x)} ${num(s.y)} m`;
          case 'L':
            return `${num(s.x)} ${num(s.y)} l`;
          case 'C':
            return `${num(s.x1)} ${num(s.y1)} ${num(s.x2)} ${num(s.y2)} ${num(s.x)} ${num(s.y)} c`;
          case 'Z':
            return 'h';
        }
      })
      .join(' ');
  }

  private strokeStyle(s: StrokeStyle): string {
    const dash = s.dash.length > 0 && s.dash.some((d) => d > 0) && s.dash.every((d) => d >= 0) ? `[${s.dash.map(num).join(' ')}] ${num(s.dashPhase)} d` : '[] 0 d';
    return `${num(Math.max(0, s.width))} w ${s.cap} J ${s.join} j ${num(Math.max(1, s.miterLimit))} M ${dash}`;
  }

  /** The pattern for a gradient used here: its matrix maps the gradient's space to this stream's base space. */
  private gradientPattern(g: Gradient): string {
    const shading = this.b.shading(shadingDict(g, false));
    const matrix = multiply(g.matrix, this.ctm);
    const ref = this.b.add({ body: `<< /Type /Pattern /PatternType 2 /Shading ${shading} 0 R /Matrix [${matrix.map(num).join(' ')}] >>` });
    return this.b.pattern(ref);
  }

  /**
   * A soft mask for a gradient's alpha stops, set in the current user space: a luminosity form, over `box` (the
   * painted area here), that paints the stops' alpha as a gray gradient.
   */
  private alphaMask(g: Gradient, box: [number, number, number, number]): string {
    const gray = this.b.shadingName(this.b.shading(shadingDict(g, true)));
    const content = latin1(`q ${g.matrix.map(num).join(' ')} cm /${gray} sh Q`);
    const form = this.b.add(
      this.b.streamObject(
        ` /Type /XObject /Subtype /Form /BBox [${box.map(num).join(' ')}] /Group << /S /Transparency /CS /DeviceGray >> /Resources ${this.b.resourcesRef} 0 R`,
        content,
      ),
    );
    return ` /SMask << /S /Luminosity /G ${form} 0 R >>`;
  }

  /** Sets the paint for a fill or a stroke, with the op's alpha; returns the ExtGState entries the op needs. */
  private paint(paint: Paint, stroke: boolean, alpha: number | undefined, box: [number, number, number, number] | null): { setup: string; gs: string } {
    let gs = '';
    if (alpha !== undefined) {
      num(alpha); // a NaN alpha is an error, as any number that is not finite
    }
    if (alpha !== undefined && alpha < 1) {
      gs += stroke ? ` /CA ${num(clamp01(alpha))}` : ` /ca ${num(clamp01(alpha))}`;
    }
    if (paint.kind === 'color') {
      return { setup: colorOp(paint.color, stroke), gs };
    }
    if (paint.stops.length === 0) {
      return { setup: colorOp({ space: 'gray', v: [0] }, stroke), gs };
    }
    if (hasAlphaStops(paint) && box) {
      gs += this.alphaMask(paint, box);
    }
    const name = this.gradientPattern(paint);
    return { setup: stroke ? `/Pattern CS /${name} SCN` : `/Pattern cs /${name} scn`, gs };
  }

  /** Writes `ops` into this stream. */
  ops(ops: Op[]): void {
    for (const op of ops) {
      this.op(op);
    }
  }

  private op(op: Op): void {
    switch (op.op) {
      case 'save':
        this.stack.push(this.ctm);
        this.emit('q');
        return;
      case 'restore':
        // An unbalanced restore would pop the stream's own state: it is dropped.
        if (this.stack.length > 0) {
          this.ctm = this.stack.pop() as Matrix;
          this.emit('Q');
        }
        return;
      case 'transform':
        op.m.forEach((v) => num(v));
        this.ctm = multiply(op.m, this.ctm);
        this.emit(`${op.m.map(num).join(' ')} cm`);
        return;
      case 'clip': {
        const path = fromMove(op.path);
        // An empty clip path leaves no area: nothing after it shows, until its restore.
        this.emit(path.length > 0 ? `${this.path(path)} ${op.rule === 'evenodd' ? 'W*' : 'W'} n` : '0 0 0 0 re W n');
        return;
      }
      case 'fill': {
        const path = fromMove(op.path);
        if (path.length === 0 || noPaint(op.paint)) {
          return;
        }
        const { setup, gs } = this.paint(op.paint, false, op.alpha, pathBox(path));
        this.wrapped(gs, `${setup} ${this.path(path)} ${op.rule === 'evenodd' ? 'f*' : 'f'}`);
        return;
      }
      case 'stroke': {
        const path = fromMove(op.path);
        if (path.length === 0 || noPaint(op.paint)) {
          return;
        }
        const box = pathBox(path);
        // The stroke reaches out from the path by half its width, or by the miter length at a sharp corner.
        const reach = (Math.max(0, op.style.width) / 2) * Math.max(1, op.style.miterLimit, op.style.cap === 2 ? Math.SQRT2 : 1);
        const grown = box ? ([box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach] as [number, number, number, number]) : null;
        const { setup, gs } = this.paint(op.paint, true, op.alpha, grown);
        this.wrapped(gs, `${setup} ${this.strokeStyle(op.style)} ${this.path(path)} S`);
        return;
      }
      case 'image': {
        const name = this.b.xobject(imageObject(this.b, op.image), 'Im');
        let gs = '';
        if (op.alpha !== undefined) {
          num(op.alpha);
        }
        if (op.alpha !== undefined && op.alpha < 1) {
          gs += ` /ca ${num(clamp01(op.alpha))}`;
        }
        const fill = op.image.stencil ? `${colorOp(op.image.stencil.color, false)} ` : '';
        this.wrapped(gs, `${fill}/${name} Do`);
        return;
      }
      case 'group': {
        this.group(op.ops, op.alpha);
        return;
      }
    }
  }

  /** `body` in its own q/Q, with an ExtGState first when it needs one. */
  private wrapped(gs: string, body: string): void {
    if (gs === '') {
      this.emit(`q ${body} Q`);
    } else {
      this.emit(`q /${this.b.extGState(gs)} gs ${body} Q`);
    }
  }

  /**
   * A group drawn with one opacity: a form XObject with an isolated transparency group of its own, drawn with the alpha as
   * constant alpha. Its bounding box is the page box in the current user space. Under a matrix with no inverse
   * nothing of it can show, so it is left out.
   */
  private group(ops: Op[], alpha: number): void {
    num(alpha);
    const back = invert(multiply(this.ctm, this.toPage));
    if (!back || alpha <= 0) {
      return;
    }
    const bbox = mapBox(back, this.figureBox());
    const inner = new ContentWriter(this.b, bbox, multiply(this.ctm, this.toPage));
    inner.ops(ops);
    inner.balance();
    const form = this.b.add(
      this.b.streamObject(
        ` /Type /XObject /Subtype /Form /BBox [${bbox.map(num).join(' ')}] /Group << /S /Transparency /I true >> /Resources ${this.b.resourcesRef} 0 R`,
        latin1(inner.text()),
      ),
    );
    const name = this.b.xobject(form, 'Fm');
    const gs = alpha < 1 ? ` /ca ${num(clamp01(alpha))} /CA ${num(clamp01(alpha))}` : '';
    this.wrapped(gs, `/${name} Do`);
  }

  /** The figure's page box, in page space. */
  private figureBox(): [number, number, number, number] {
    return mapBox(this.toPage, this.pageBox);
  }

  /** Closes every save the ops left open, so the stream ends in the state it began with. */
  balance(): void {
    while (this.stack.length > 0) {
      this.stack.pop();
      this.emit('Q');
    }
  }
}

/** The bytes of one image row, padded to a whole byte. */
const rowBytes = (width: number, comps: number, bits: number): number => Math.ceil((width * comps * bits) / 8);

/** 16-bit samples as 8-bit ones (the high byte of each), since PDF 1.4 has no 16-bit images. */
function to8bit(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = data[i * 2];
  }
  return out;
}

/** An image XObject (with its soft mask), as an object number. */
function imageObject(b: Builder, image: Image): number {
  const { width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`an image has no valid size (${width} × ${height})`);
  }
  const interpolate = image.interpolate ? ' /Interpolate true' : '';
  if (image.stencil) {
    const need = rowBytes(width, 1, 1) * height;
    if (image.data.length < need) {
      throw new Error(`a mask image holds ${image.data.length} bytes, not ${need}`);
    }
    const decode = image.stencil.invert ? ' /Decode [1 0]' : '';
    return b.add(b.streamObject(` /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ImageMask true /BitsPerComponent 1${decode}${interpolate}`, image.data.subarray(0, need)));
  }
  const comps = components(image.space);
  let bits: number = image.bitsPerComponent;
  let data = image.data;
  const need = rowBytes(width, comps, bits) * height;
  if (data.length < need) {
    throw new Error(`an image holds ${data.length} bytes, not ${need}`);
  }
  data = data.subarray(0, need);
  if (bits === 16) {
    data = to8bit(data);
    bits = 8;
  }
  let smask = '';
  if (image.alpha) {
    if (image.alpha.length < width * height) {
      throw new Error(`an image's alpha holds ${image.alpha.length} bytes, not ${width * height}`);
    }
    const mask = b.add(b.streamObject(` /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8${interpolate}`, image.alpha.subarray(0, width * height)));
    smask = ` /SMask ${mask} 0 R`;
  }
  return b.add(b.streamObject(` /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${DEVICE[image.space]} /BitsPerComponent ${bits}${smask}${interpolate}`, data));
}

/** The figure as a one-page PDF 1.4 file. The same figure always gives the same bytes. */
export function writeFigurePdf(figure: Figure, options: PdfWriteOptions = {}): Uint8Array {
  const box = figure.box.map((v) => Number(num(v))) as [number, number, number, number];
  const page: [number, number, number, number] = [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])];
  if (page[2] - page[0] <= 0 || page[3] - page[1] <= 0) {
    throw new Error('the figure has an empty page box');
  }
  if (page[2] - page[0] > MAX_PAGE_SIDE || page[3] - page[1] > MAX_PAGE_SIDE) {
    throw new Error(`the figure is larger than ${MAX_PAGE_SIDE} points on a side, more than a PDF page or TeX can take`);
  }
  const b = new Builder(options.deflate, options.maxBytes);
  const catalog = b.reserve();
  const pages = b.reserve();
  const pageRef = b.reserve();
  const contents = b.reserve();
  const writer = new ContentWriter(b, page, IDENTITY);
  writer.ops(figure.ops);
  writer.balance();
  b.set(contents, b.streamObject('', latin1(writer.text())));
  b.finishResources();
  b.set(catalog, { body: `<< /Type /Catalog /Pages ${pages} 0 R >>` });
  b.set(pages, { body: `<< /Type /Pages /Kids [${pageRef} 0 R] /Count 1 >>` });
  b.set(pageRef, { body: `<< /Type /Page /Parent ${pages} 0 R /MediaBox [${page.map(num).join(' ')}] /Resources ${b.resourcesRef} 0 R /Contents ${contents} 0 R >>` });
  const pdf = serialise(b.objects, catalog);
  if (options.maxBytes !== undefined && pdf.length > options.maxBytes) {
    throw new PdfTooLargeError(options.maxBytes);
  }
  return pdf;
}

/** The file: header, objects in number order, the cross-reference table and the trailer. */
function serialise(objects: (PdfObject | null)[], root: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const push = (bytes: Uint8Array) => {
    chunks.push(bytes);
    length += bytes.length;
  };
  // The second line's bytes above 127 mark the file as binary.
  push(latin1('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'));
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    if (!object) {
      throw new Error(`object ${i + 1} was never written`);
    }
    offsets.push(length);
    push(latin1(`${i + 1} 0 obj\n${object.body}\n`));
    if (object.stream) {
      push(latin1('stream\n'));
      push(object.stream);
      push(latin1('\nendstream\n'));
    }
    push(latin1('endobj\n'));
  });
  const xref = length;
  const entries = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  push(latin1(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
