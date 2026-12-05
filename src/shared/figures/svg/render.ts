// The SVG renderer: walks the element tree and writes display-list operations (displayList.ts). Coordinates in the
// operations are each element's own user space; a `transform` operation enters a child's space, and the first
// operation of the figure maps the root's user space (px, y down) to PDF points (y up), so 1 px = 0.75 bp.

import type { Color, Figure, Matrix, Op, Paint, Segment, Stop, StrokeStyle } from '../displayList';
import { Budget, InputError, LimitError } from './budget';
import { opsBox } from './bounds';
import { parseStyleSheet, type StyleSheet } from './css';
import type { Rgba } from './color';
import {
  IDENTITY,
  addPoint,
  apply,
  emptyBox,
  ellipsePath,
  invert,
  isEmptyBox,
  isIdentity,
  multiply,
  parseNumberList,
  parsePath,
  parseTransform,
  pathBox,
  rectPath,
  reversePath,
  scale,
  signedArea,
  transformPath,
  translate,
  type Box,
} from './geometry';
import { dropNonFinite, okAll, okPath } from './finite';
import { decodeBase64 } from '../codecs/inflate';
import { decodeJpeg, isJpeg } from '../codecs/jpeg';
import { decodePng, isPng } from './png';
import { computeStyle, diagonal, initialStyle, parseLength, parseUrlRef, specifiedValues, type ComputedStyle, type PaintSpec, type Viewport } from './style';
import { chunksOf, collectText, type TextChar } from './text';
import { decodeXmlBytes, parseXml, textContent, type XmlElement } from './xml';
import type { TextOutliner } from './outline';

/** px to PDF points: CSS fixes 96 px to the inch, and PDF has 72 points to the inch. */
export const PX_TO_PT = 0.75;
/** The largest page side PDF readers accept, in points (200 inches). */
export const MAX_PAGE_PT = 14400;
/** Elements drawn through <use> in one figure, at most. */
export const MAX_USE_ELEMENTS = 200_000;
/** Nested <use> references, at most. */
const MAX_USE_DEPTH = 32;
/** Operations one pattern fill may draw (tiles times the operations in a tile), at most. */
export const MAX_PATTERN_OPS = 2_000_000;
/** Tiles one pattern fill may draw, at most. */
export const MAX_PATTERN_TILES = 10_000;
/** href chains between gradients, at most. */
const MAX_HREF_CHAIN = 32;

export interface RenderOptions {
  /** `page`: the page box is the SVG's width and height. `drawing`: the box of what is drawn (Inkscape's -D). */
  area: 'page' | 'drawing';
  /** `outline`: text drawn as glyph outlines from the supplied fonts. `latex`: text left out of the drawing and returned for LaTeX. */
  text: 'outline' | 'latex';
  /** Reads a file an <image> names (a relative path, never a URL); undefined when it is not available. */
  resolveFile?: (href: string) => Uint8Array | undefined;
  /** Glyph outlines for text, when fonts were supplied. */
  outliner?: TextOutliner;
  /** How deep this document is inside SVG <image>s (0 for the file itself). */
  nesting?: number;
}

/** A text chunk set aside for LaTeX: its anchor in the PDF page and its runs. */
export interface LatexText {
  /** Anchor in PDF points, relative to the page box's lower left corner. */
  x: number;
  y: number;
  /** Counterclockwise rotation in degrees. */
  angle: number;
  anchor: 'start' | 'middle' | 'end';
  runs: { text: string; style: ComputedStyle }[];
  lineHeight: number;
  /** Rough size used for the drawing box (font size in points, character count). */
  fontSizePt: number;
  line: number;
}

interface PendingText {
  ctm: Matrix;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
  runs: { text: string; style: ComputedStyle }[];
  lineHeight: number;
  fontSize: number;
  line: number;
}

interface Ctx {
  style: ComputedStyle;
  vp: Viewport;
  /** Current user space to the root viewport's space (px, y down). */
  ctm: Matrix;
  useStack: XmlElement[];
  /** Inside a <use>: counts against the expansion budget. */
  inUse: boolean;
  /** Inside a marker: the style of the element it is drawn for (context-fill, context-stroke). */
  context?: ComputedStyle;
}

export interface RenderResult {
  figure: Figure;
  texts: LatexText[];
  /** How many text elements the drawing met (drawn, set aside, hidden or used as a clip). */
  textElements: number;
}

class Renderer {
  readonly ids = new Map<string, XmlElement>();
  sheet: StyleSheet = { rules: [], skipped: [] };
  readonly warnings: { message: string; line?: number }[] = [];
  private readonly warned = new Set<string>();
  private useElements = 0;
  /** Text elements met, in any role (RenderResult.textElements). */
  textElements = 0;
  readonly pending: PendingText[] = [];
  private readonly pathCache = new WeakMap<XmlElement, Segment[]>();

  constructor(
    readonly root: XmlElement,
    readonly budget: Budget,
    readonly options: RenderOptions,
  ) {}

  warn(message: string, line?: number): void {
    if (this.warnings.length < 200) this.warnings.push(line === undefined ? { message } : { message, line });
  }

  warnOnce(key: string, message: string, line?: number): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warn(message, line);
  }

  // ---- Setup -------------------------------------------------------------------------------------------------

  index(): void {
    const stack: XmlElement[] = [this.root];
    let css = '';
    while (stack.length) {
      const el = stack.pop() as XmlElement;
      this.budget.tick();
      const id = el.attrs.get('id');
      if (id !== undefined && !this.ids.has(id)) this.ids.set(id, el);
      if (el.name === 'style') {
        const type = el.attrs.get('type');
        if (!type || type === 'text/css') css += textContent(el) + '\n';
      }
      for (let i = el.children.length - 1; i >= 0; i--) {
        const c = el.children[i];
        if (c.kind === 'element') stack.push(c);
      }
    }
    if (css) {
      this.sheet = parseStyleSheet(css);
      if (this.sheet.skipped.length) {
        this.warn(`these CSS rules in <style> are not supported and were skipped: ${[...new Set(this.sheet.skipped)].slice(0, 5).join(', ')}`);
      }
    }
  }

  styleOf(el: XmlElement, parent: ComputedStyle, vp: Viewport): ComputedStyle {
    return computeStyle(parent, specifiedValues(el, this.sheet), vp, (what) => {
      const msg: Record<string, string> = {
        mask: 'masks are not drawn; elements with a mask are drawn without it',
        filter: 'filters (blur, shadows and others) are not drawn; elements with a filter are drawn without it',
        'mix-blend-mode': 'blend modes are not supported; elements are drawn with normal blending',
        'vector-effect': 'non-scaling strokes are drawn as ordinary strokes',
      };
      this.warnOnce(what, msg[what] ?? `${what} is not supported`, el.line);
    });
  }

  // ---- The tree ----------------------------------------------------------------------------------------------

  renderChildren(el: XmlElement, ctx: Ctx, out: Op[]): void {
    for (const c of el.children) if (c.kind === 'element') this.renderNode(c, ctx, out);
  }

  renderNode(el: XmlElement, ctx: Ctx, out: Op[]): void {
    this.budget.tick();
    if (ctx.inUse && ++this.useElements > MAX_USE_ELEMENTS) {
      throw new LimitError(`the figure's <use> elements expand to more than ${MAX_USE_ELEMENTS} elements`, el.line);
    }
    const name = el.name;
    switch (name) {
      case 'g':
      case 'a':
        this.graphic(el, ctx, out, (c, content) => this.renderChildren(el, c, content));
        return;
      case 'switch':
        this.graphic(el, ctx, out, (c, content) => {
          for (const ch of el.children) {
            if (ch.kind !== 'element' || isNotSvg(ch.name)) continue;
            // The first child that does not ask for an extension (Inkscape and Illustrator put HTML first).
            if (ch.name === 'foreignObject' || ch.attrs.has('requiredExtensions')) continue;
            this.renderNode(ch, c, content);
            break;
          }
        });
        return;
      case 'svg':
        this.viewportElement(el, ctx, out);
        return;
      case 'path':
      case 'rect':
      case 'circle':
      case 'ellipse':
      case 'line':
      case 'polyline':
      case 'polygon':
        this.shape(el, ctx, out);
        return;
      case 'use':
        this.use(el, ctx, out);
        return;
      case 'image':
        this.image(el, ctx, out);
        return;
      case 'text':
        this.text(el, ctx, out);
        return;
      case 'defs':
      case 'symbol':
      case 'clipPath':
      case 'mask':
      case 'marker':
      case 'pattern':
      case 'linearGradient':
      case 'radialGradient':
      case 'style':
      case 'title':
      case 'desc':
      case 'metadata':
      case 'filter':
      case 'font':
      case 'font-face':
      case 'cursor':
      case 'view':
      case 'stop':
        return;
      case 'script':
        this.warnOnce('script', 'scripts are ignored', el.line);
        return;
      case 'foreignObject':
        this.warnOnce('foreignObject', '<foreignObject> (HTML inside SVG) is not drawn', el.line);
        return;
      case 'flowRoot':
        this.warnOnce('flowRoot', 'flowed text (<flowRoot>) is not drawn', el.line);
        return;
      case 'tspan':
      case 'textPath':
        return;
      default:
        if (/^(animate|animateMotion|animateTransform|animateColor|set)$/.test(name)) {
          this.warnOnce('animation', 'animation is ignored; the figure shows its static state', el.line);
        } else if (!isNotSvg(name)) {
          this.warnOnce(`element:${name}`, `the element <${name}> is not supported and is not drawn`, el.line);
        }
    }
  }

  /**
   * The common part of every drawn element: style, display, transform, clip-path and opacity around the content
   * `draw` writes (in the element's own user space).
   */
  graphic(el: XmlElement, ctx: Ctx, out: Op[], draw: (c: Ctx, content: Op[]) => void, style?: ComputedStyle): void {
    const st = style ?? this.styleOf(el, ctx.style, ctx.vp);
    if (!st.display) return;
    for (const ch of el.children) {
      if (ch.kind === 'element' && /^(animate|animateMotion|animateTransform|animateColor|set)$/.test(ch.name)) {
        this.warnOnce('animation', 'animation is ignored; the figure shows its static state', ch.line);
      }
    }
    let tf: Matrix = IDENTITY;
    const tAttr = el.attrs.get('transform');
    if (tAttr !== undefined) {
      const t = parseTransform(tAttr);
      if (t && !okAll(t)) {
        this.warnOnce(`hugetf:${el.line}`, `the transform on <${el.name}> has numbers too large to use; the element is left out`, el.line);
        return;
      }
      if (t) tf = t;
      else this.warnOnce(`transform:${el.line}`, `the transform "${tAttr.slice(0, 60)}" cannot be read; the element is drawn without it`, el.line);
    }
    const c: Ctx = { ...ctx, style: st, ctm: multiply(tf, ctx.ctm) };
    const content: Op[] = [];
    // Text set aside for LaTeX while drawing this element: kept only if the element is visible.
    const mark = this.pending.length;
    draw(c, content);
    if (st.opacity <= 0) {
      this.pending.length = mark;
      return;
    }
    let clipOps: Op[] = [];
    if (st.clipPath) {
      const id = parseUrlRef(st.clipPath);
      const ref = id !== undefined ? this.ids.get(id) : undefined;
      if (!ref || ref.name !== 'clipPath') {
        this.warnOnce(`clip:${st.clipPath}`, `the clip path ${st.clipPath} is not found; the element is drawn unclipped`, el.line);
      } else if (content.length || ref.attrs.get('clipPathUnits') !== 'objectBoundingBox') {
        const clip = this.clipOps(ref, c, () => opsBox(content, IDENTITY, false), 0);
        if (!clip) {
          this.pending.length = mark; // clipped away entirely
          return;
        }
        clipOps = clip;
        if (this.pending.length > mark) this.keepTextInside(mark, clipOps, c.ctm);
      }
    }
    if (!content.length) return;
    const inner: Op[] = [];
    if (!isIdentity(tf)) inner.push({ op: 'transform', m: tf });
    append(inner, clipOps);
    if (st.opacity < 1) {
      const single = singlePaintOp(content);
      if (single >= 0) {
        // One painting operation: its own alpha does what a group would.
        const one = { ...content[single] } as Op & { alpha?: number };
        one.alpha = (one.alpha ?? 1) * st.opacity;
        append(inner, content.slice(0, single));
        inner.push(one);
        append(inner, content.slice(single + 1));
      } else {
        append(inner, content);
        out.push({ op: 'group', ops: [{ op: 'save' }, ...inner, { op: 'restore' }], alpha: st.opacity });
        return;
      }
    } else append(inner, content);
    if (inner.length === content.length && st.opacity >= 1) append(out, content);
    else {
      out.push({ op: 'save' });
      append(out, inner);
      out.push({ op: 'restore' });
    }
  }

  /** Leaves out text set aside since `mark` whose anchor lies outside the clip (in the element's space `ctm`). */
  private keepTextInside(mark: number, clips: Op[], ctm: Matrix): void {
    let box: Box | undefined;
    for (const o of clips) {
      if (o.op !== 'clip') continue;
      const b = pathBox(o.path);
      box = box ? [Math.max(box[0], b[0]), Math.max(box[1], b[1]), Math.min(box[2], b[2]), Math.min(box[3], b[3])] : b;
    }
    const inv = invert(ctm);
    if (!box || !inv) return;
    const kept = this.pending.slice(0, mark);
    for (const t of this.pending.slice(mark)) {
      const [rx, ry] = apply(t.ctm, t.x, t.y);
      const [x, y] = apply(inv, rx, ry);
      if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) kept.push(t);
    }
    this.pending.length = 0;
    append(this.pending, kept);
  }

  // ---- Viewports ---------------------------------------------------------------------------------------------

  /** A nested <svg>, or a <symbol> or <svg> drawn by <use> (with the use's width and height, when given). */
  private viewportElement(el: XmlElement, ctx: Ctx, out: Op[], useSize?: { w?: number; h?: number }): void {
    this.graphic(el, ctx, out, (c, content) => {
      const fs = c.style.fontSize;
      const x = el.name === 'svg' ? (parseLength(el.attrs.get('x'), ctx.vp.w, fs) ?? 0) : 0;
      const y = el.name === 'svg' ? (parseLength(el.attrs.get('y'), ctx.vp.h, fs) ?? 0) : 0;
      const w = useSize?.w ?? parseLength(el.attrs.get('width') ?? '100%', ctx.vp.w, fs) ?? ctx.vp.w;
      const h = useSize?.h ?? parseLength(el.attrs.get('height') ?? '100%', ctx.vp.h, fs) ?? ctx.vp.h;
      if (!(w > 0 && h > 0)) return;
      const vb = parseViewBox(el.attrs.get('viewBox'));
      const m = multiply(viewBoxTransform(vb, el.attrs.get('preserveAspectRatio'), w, h), translate(x, y));
      const inner: Op[] = [];
      const c2: Ctx = { ...c, vp: vb ? { w: vb[2], h: vb[3] } : { w, h }, ctm: multiply(m, c.ctm) };
      this.renderChildren(el, c2, inner);
      if (!inner.length) return;
      content.push({ op: 'save' });
      if (!c.style.overflowVisible) content.push({ op: 'clip', path: rectPath(x, y, w, h, 0, 0), rule: 'nonzero' });
      if (!isIdentity(m)) content.push({ op: 'transform', m });
      append(content, inner);
      content.push({ op: 'restore' });
    });
  }

  // ---- <use> -------------------------------------------------------------------------------------------------

  private use(el: XmlElement, ctx: Ctx, out: Op[]): void {
    const href = el.attrs.get('href') ?? el.attrs.get('xlink:href');
    if (!href) return;
    if (!href.startsWith('#')) {
      this.warnOnce(`usefile:${href}`, `<use> of another file (${href.slice(0, 80)}) is not supported`, el.line);
      return;
    }
    const target = this.ids.get(href.slice(1));
    if (!target) {
      this.warnOnce(`use:${href}`, `<use> names ${href}, which is not in the file`, el.line);
      return;
    }
    if (ctx.useStack.includes(target) || isAncestorOrSelf(target, el, this.budget)) {
      this.warnOnce(`usecycle:${href}`, `<use> of ${href} refers to itself; it is not drawn`, el.line);
      return;
    }
    if (ctx.useStack.length >= MAX_USE_DEPTH) {
      throw new LimitError(`the figure nests <use> more than ${MAX_USE_DEPTH} deep`, el.line);
    }
    this.graphic(el, ctx, out, (c, content) => {
      const fs = c.style.fontSize;
      const x = parseLength(el.attrs.get('x'), ctx.vp.w, fs) ?? 0;
      const y = parseLength(el.attrs.get('y'), ctx.vp.h, fs) ?? 0;
      const t = translate(x, y);
      const c2: Ctx = { ...c, ctm: multiply(t, c.ctm), useStack: [...c.useStack, target], inUse: true };
      const inner: Op[] = [];
      if (target.name === 'symbol' || target.name === 'svg') {
        const w = parseLength(el.attrs.get('width'), ctx.vp.w, fs);
        const h = parseLength(el.attrs.get('height'), ctx.vp.h, fs);
        this.viewportElementForUse(target, c2, inner, { w, h });
      } else this.renderNode(target, c2, inner);
      if (!inner.length) return;
      if (x || y) {
        content.push({ op: 'save' }, { op: 'transform', m: t });
        append(content, inner);
        content.push({ op: 'restore' });
      } else append(content, inner);
    });
  }

  private viewportElementForUse(target: XmlElement, ctx: Ctx, out: Op[], size: { w?: number; h?: number }): void {
    if (ctx.inUse && ++this.useElements > MAX_USE_ELEMENTS) {
      throw new LimitError(`the figure's <use> elements expand to more than ${MAX_USE_ELEMENTS} elements`, target.line);
    }
    this.viewportElement(target, ctx, out, size);
  }

  // ---- Shapes ------------------------------------------------------------------------------------------------

  private shapePath(el: XmlElement, ctx: Ctx, fs: number): Segment[] | undefined {
    const len = (name: string, of: number): number => parseLength(el.attrs.get(name), of, fs) ?? 0;
    const vp = ctx.vp;
    switch (el.name) {
      case 'path': {
        const cached = this.pathCache.get(el);
        if (cached) return cached;
        const d = el.attrs.get('d');
        if (!d) return undefined;
        const r = parsePath(d, (n) => this.budget.tick(n));
        if (r.error) this.warnOnce(`path:${el.line}`, `${r.error}; the path is drawn up to there`, el.line);
        this.budget.charge(r.segments.length * 64);
        this.pathCache.set(el, r.segments);
        return r.segments;
      }
      case 'rect': {
        const w = len('width', vp.w);
        const h = len('height', vp.h);
        if (!(w > 0 && h > 0)) return undefined;
        let rx = parseLength(el.attrs.get('rx'), vp.w, fs);
        let ry = parseLength(el.attrs.get('ry'), vp.h, fs);
        if (rx !== undefined && rx < 0) rx = undefined;
        if (ry !== undefined && ry < 0) ry = undefined;
        if (rx === undefined) rx = ry ?? 0;
        if (ry === undefined) ry = rx;
        return rectPath(len('x', vp.w), len('y', vp.h), w, h, rx, ry);
      }
      case 'circle': {
        const r = len('r', diagonal(vp));
        if (!(r > 0)) return undefined;
        return ellipsePath(len('cx', vp.w), len('cy', vp.h), r, r);
      }
      case 'ellipse': {
        let rx = parseLength(el.attrs.get('rx'), vp.w, fs);
        let ry = parseLength(el.attrs.get('ry'), vp.h, fs);
        if (rx === undefined) rx = ry;
        if (ry === undefined) ry = rx;
        if (!(rx !== undefined && ry !== undefined && rx > 0 && ry > 0)) return undefined;
        return ellipsePath(len('cx', vp.w), len('cy', vp.h), rx, ry);
      }
      case 'line':
        return [
          { op: 'M', x: len('x1', vp.w), y: len('y1', vp.h) },
          { op: 'L', x: len('x2', vp.w), y: len('y2', vp.h) },
        ];
      case 'polyline':
      case 'polygon': {
        let pts = parseNumberList(el.attrs.get('points') ?? '') ?? readLeadingNumbers(el.attrs.get('points') ?? '');
        if (pts.length % 2) pts = pts.slice(0, -1);
        if (pts.length < 4) return undefined;
        const segs: Segment[] = [{ op: 'M', x: pts[0], y: pts[1] }];
        for (let i = 2; i + 1 < pts.length; i += 2) segs.push({ op: 'L', x: pts[i], y: pts[i + 1] });
        if (el.name === 'polygon') segs.push({ op: 'Z' });
        this.budget.charge(segs.length * 48);
        return segs;
      }
    }
    return undefined;
  }

  private shape(el: XmlElement, ctx: Ctx, out: Op[]): void {
    this.graphic(el, ctx, out, (c, content) => {
      const path = this.shapePath(el, c, c.style.fontSize);
      if (!path || !path.length) return;
      this.paintPath(path, c, content, el);
      if (c.style.markerStart || c.style.markerMid || c.style.markerEnd) {
        if (el.name === 'path' || el.name === 'line' || el.name === 'polyline' || el.name === 'polygon') this.markers(path, c, content, el);
      }
    });
  }

  /** Fill and stroke of a path in the current user space, with the element's style. */
  private paintPath(path: Segment[], c: Ctx, out: Op[], el: XmlElement): void {
    const st = c.style;
    if (!st.visible) return;
    if (!okPath(path)) {
      this.warnOnce(`huge:${el.line}`, `<${el.name}> has coordinates too large to draw; it is left out`, el.line);
      return;
    }
    const box = pathBox(path);
    const fillOp = (): void => {
      if (el.name === 'line') return; // a line has no inside
      if (st.fill.kind === 'url' && this.ids.get(st.fill.id)?.name === 'pattern') {
        const pat = this.ids.get(st.fill.id) as XmlElement;
        if (this.patternFill(pat, path, st.fillRule, box, c, st.fillOpacity, out)) return;
        if (st.fill.fallback) {
          const f = this.paint(st.fill.fallback, box, c, st.fillOpacity, el);
          if (f) out.push(f.alpha < 1 ? { op: 'fill', path, rule: st.fillRule, paint: f.paint, alpha: f.alpha } : { op: 'fill', path, rule: st.fillRule, paint: f.paint });
        }
        return;
      }
      const p = this.paint(st.fill, box, c, st.fillOpacity, el);
      if (p) {
        const op: Op = { op: 'fill', path, rule: st.fillRule, paint: p.paint };
        if (p.alpha < 1) op.alpha = p.alpha;
        out.push(op);
        this.budget.charge(64);
      }
    };
    const strokeOp = (): void => {
      if (!(st.strokeWidth > 0)) return;
      const p = this.paint(st.stroke, box, c, st.strokeOpacity, el);
      if (!p) return;
      const style: StrokeStyle = {
        width: st.strokeWidth,
        cap: st.strokeLinecap,
        join: st.strokeLinejoin,
        miterLimit: st.strokeMiterlimit,
        dash: st.strokeDasharray,
        dashPhase: st.strokeDasharray.length ? st.strokeDashoffset : 0,
      };
      const op: Op = { op: 'stroke', path, style, paint: p.paint };
      if (p.alpha < 1) op.alpha = p.alpha;
      out.push(op);
      this.budget.charge(96);
    };
    if (st.paintOrderStrokeFirst) {
      strokeOp();
      fillOp();
    } else {
      fillOp();
      strokeOp();
    }
  }

  // ---- Markers -----------------------------------------------------------------------------------------------

  private markers(path: Segment[], c: Ctx, out: Op[], el: XmlElement): void {
    const verts = markerVertices(path);
    if (!verts.length) return;
    const place = (ref: string | undefined, v: MarkerVertex): void => {
      if (!ref) return;
      const id = parseUrlRef(ref);
      const m = id !== undefined ? this.ids.get(id) : undefined;
      if (!m || m.name !== 'marker') {
        this.warnOnce(`marker:${ref}`, `the marker ${ref} is not found`, el.line);
        return;
      }
      if (c.useStack.includes(m)) return;
      this.marker(m, v, c, out);
    };
    place(c.style.markerStart, verts[0]);
    for (let i = 1; i < verts.length - 1; i++) place(c.style.markerMid, verts[i]);
    if (verts.length > 1) place(c.style.markerEnd, verts[verts.length - 1]);
  }

  private marker(m: XmlElement, v: MarkerVertex, c: Ctx, out: Op[]): void {
    const fs = c.style.fontSize;
    const mw = parseLength(m.attrs.get('markerWidth') ?? '3', c.vp.w, fs) ?? 3;
    const mh = parseLength(m.attrs.get('markerHeight') ?? '3', c.vp.h, fs) ?? 3;
    if (!(mw > 0 && mh > 0)) return;
    const units = m.attrs.get('markerUnits') ?? 'strokeWidth';
    const orient = (m.attrs.get('orient') ?? '0').trim();
    let angle = 0;
    if (orient === 'auto') angle = v.angle;
    else if (orient === 'auto-start-reverse') angle = v.start ? v.angle + 180 : v.angle;
    else {
      const a = parseFloat(orient);
      if (Number.isFinite(a)) angle = a;
    }
    const vb = parseViewBox(m.attrs.get('viewBox'));
    const refX = parseLength(m.attrs.get('refX'), vb ? vb[2] : mw, fs) ?? 0;
    const refY = parseLength(m.attrs.get('refY'), vb ? vb[3] : mh, fs) ?? 0;
    // marker space: translate to the vertex, rotate, scale by stroke width, then the viewBox, then -ref.
    const r = (angle * Math.PI) / 180;
    let mt: Matrix = multiply([Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0], translate(v.x, v.y));
    if (units === 'strokeWidth') mt = multiply(scale(c.style.strokeWidth, c.style.strokeWidth), mt);
    const vbm = viewBoxTransform(vb, m.attrs.get('preserveAspectRatio'), mw, mh);
    const [rx, ry] = apply(vbm, refX, refY);
    const contentM = multiply(vbm, translate(-rx, -ry));
    const total = multiply(contentM, mt);
    // Marker content inherits from the marker's own ancestors, not the path: start from the initial style.
    const st = this.styleOf(m, initialStyle(), c.vp);
    const c2: Ctx = { ...c, style: st, vp: vb ? { w: vb[2], h: vb[3] } : { w: mw, h: mh }, ctm: multiply(total, c.ctm), useStack: [...c.useStack, m], context: c.style };
    const inner: Op[] = [];
    this.renderChildren(m, c2, inner);
    if (!inner.length) return;
    out.push({ op: 'save' }, { op: 'transform', m: mt });
    if (!st.overflowVisible) {
      // The clip is the marker viewport, in the space after the stroke-width scale and rotation.
      out.push({ op: 'clip', path: rectPath(-rx, -ry, mw, mh, 0, 0), rule: 'nonzero' });
    }
    out.push({ op: 'transform', m: contentM });
    append(out, inner);
    out.push({ op: 'restore' });
  }

  // ---- Paint servers -----------------------------------------------------------------------------------------

  /** The paint and alpha for a fill or stroke, or undefined when nothing is painted. */
  private paint(spec: PaintSpec, box: Box, c: Ctx, opacity: number, el: XmlElement): { paint: Paint; alpha: number } | undefined {
    if (spec.kind === 'none') return undefined;
    if (spec.kind === 'context') {
      const from = c.context;
      if (!from) return undefined;
      const inner = spec.which === 'fill' ? from.fill : from.stroke;
      if (inner.kind === 'context') return undefined;
      const op = spec.which === 'fill' ? from.fillOpacity : from.strokeOpacity;
      return this.paint(inner, box, c, opacity * op, el);
    }
    if (spec.kind === 'color') {
      const alpha = opacity * spec.color.a;
      if (alpha <= 0) return undefined;
      return { paint: { kind: 'color', color: rgb(spec.color) }, alpha };
    }
    const ref = this.ids.get(spec.id);
    const fallback = (): { paint: Paint; alpha: number } | undefined => (spec.fallback ? this.paint(spec.fallback, box, c, opacity, el) : undefined);
    if (!ref) {
      this.warnOnce(`paint:${spec.id}`, `the paint url(#${spec.id}) is not found; ${spec.fallback ? 'its fallback is used' : 'nothing is painted'}`, el.line);
      return fallback();
    }
    if (ref.name === 'linearGradient' || ref.name === 'radialGradient') {
      const g = this.gradient(ref, box, c);
      if (g === undefined) return undefined;
      if (g.kind === 'color') {
        const alpha = opacity * g.alpha;
        return alpha > 0 ? { paint: { kind: 'color', color: g.color }, alpha } : undefined;
      }
      return opacity > 0 ? { paint: g.paint, alpha: opacity } : undefined;
    }
    if (ref.name === 'pattern') {
      // Patterns are drawn as fills (patternFill); here only strokes reach them.
      this.warnOnce('patternstroke', `strokes painted with a pattern are drawn ${spec.fallback ? 'in their fallback colour' : 'unpainted'}`, el.line);
      return fallback();
    }
    this.warnOnce(`paint:${spec.id}`, `url(#${spec.id}) is not a paint server`, el.line);
    return fallback();
  }

  private hrefChain(el: XmlElement): XmlElement[] {
    const chain = [el];
    let cur = el;
    while (chain.length < MAX_HREF_CHAIN) {
      const href = cur.attrs.get('href') ?? cur.attrs.get('xlink:href');
      if (!href || !href.startsWith('#')) break;
      const next = this.ids.get(href.slice(1));
      if (!next || chain.includes(next) || (next.name !== 'linearGradient' && next.name !== 'radialGradient')) break;
      chain.push(next);
      cur = next;
    }
    return chain;
  }

  private gradient(
    el: XmlElement,
    box: Box,
    c: Ctx,
  ): { kind: 'paint'; paint: Paint } | { kind: 'color'; color: Color; alpha: number } | undefined {
    const chain = this.hrefChain(el);
    const attr = (name: string): string | undefined => {
      for (const g of chain) {
        const v = g.attrs.get(name);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    const stopsEl = chain.find((g) => g.children.some((ch) => ch.kind === 'element' && ch.name === 'stop'));
    const stops: Stop[] = [];
    if (stopsEl) {
      const gStyle = this.styleOf(stopsEl, initialStyle(), c.vp);
      let last = 0;
      for (const ch of stopsEl.children) {
        if (ch.kind !== 'element' || ch.name !== 'stop') continue;
        const st = this.styleOf(ch, gStyle, c.vp);
        const offRaw = (ch.attrs.get('offset') ?? '0').trim();
        let off = offRaw.endsWith('%') ? parseFloat(offRaw) / 100 : parseFloat(offRaw);
        if (!Number.isFinite(off)) off = 0;
        off = Math.min(1, Math.max(last, off));
        last = off;
        const alpha = st.stopOpacity * st.stopColor.a;
        const s: Stop = { offset: off, color: rgb(st.stopColor) };
        if (alpha < 1) s.alpha = alpha;
        stops.push(s);
      }
    }
    if (!stops.length) return undefined;
    const solid = (s: Stop): { kind: 'color'; color: Color; alpha: number } => ({ kind: 'color', color: s.color, alpha: s.alpha ?? 1 });
    if (stops.length === 1) return solid(stops[0]);
    const spread = attr('spreadMethod');
    if (spread === 'reflect' || spread === 'repeat') {
      this.warnOnce('spread', `gradients with spreadMethod="${spread}" are drawn with "pad"`, el.line);
    }
    const obb = attr('gradientUnits') !== 'userSpaceOnUse';
    let m: Matrix = IDENTITY;
    const gt = attr('gradientTransform');
    if (gt) m = parseTransform(gt) ?? IDENTITY;
    if (obb) {
      if (isEmptyBox(box) || box[2] - box[0] <= 0 || box[3] - box[1] <= 0) return undefined;
      m = multiply(m, [box[2] - box[0], 0, 0, box[3] - box[1], box[0], box[1]]);
    }
    if (!invert(m)) return solid(stops[stops.length - 1]);
    const fs = c.style.fontSize;
    const len = (name: string, def: string, of: number): number => {
      const v = attr(name) ?? def;
      if (obb) {
        const t = v.trim();
        if (t.endsWith('%')) return parseFloat(t) / 100;
        const n = parseFloat(t);
        return Number.isFinite(n) ? n : parseFloat(def) / 100;
      }
      return parseLength(v, of, fs) ?? 0;
    };
    const vp = c.vp;
    if (el.name === 'linearGradient') {
      const x1 = len('x1', '0%', vp.w);
      const y1 = len('y1', '0%', vp.h);
      const x2 = len('x2', '100%', vp.w);
      const y2 = len('y2', '0%', vp.h);
      if (x1 === x2 && y1 === y2) return solid(stops[stops.length - 1]);
      return { kind: 'paint', paint: { kind: 'axial', coords: [x1, y1, x2, y2], matrix: m, stops, extend: [true, true] } };
    }
    const cx = len('cx', '50%', vp.w);
    const cy = len('cy', '50%', vp.h);
    const r = len('r', '50%', diagonal(vp));
    let fx = attr('fx') !== undefined ? len('fx', '50%', vp.w) : cx;
    let fy = attr('fy') !== undefined ? len('fy', '50%', vp.h) : cy;
    const fr = attr('fr') !== undefined ? len('fr', '0%', diagonal(vp)) : 0;
    if (!(r > 0)) return solid(stops[stops.length - 1]);
    // A focal point outside the circle moves onto it (SVG 1.1), just inside so the cone stays well defined.
    const d = Math.hypot(fx - cx, fy - cy);
    if (d > r * 0.999) {
      const k = (r * 0.999) / d;
      fx = cx + (fx - cx) * k;
      fy = cy + (fy - cy) * k;
    }
    return { kind: 'paint', paint: { kind: 'radial', coords: [fx, fy, Math.max(0, fr), cx, cy, r], matrix: m, stops, extend: [true, true] } };
  }

  // ---- Patterns ---------------------------------------------------------------------------------------------

  /**
   * A pattern fill: the shape as a clip, then copies of the pattern's tile over the shape's box. False when the
   * pattern cannot be drawn (the caller then uses the fallback colour).
   */
  private patternFill(pat: XmlElement, path: Segment[], rule: 'nonzero' | 'evenodd', box: Box, c: Ctx, opacity: number, out: Op[]): boolean {
    if (opacity <= 0) return true;
    if (c.useStack.includes(pat)) return false;
    // Attributes and content through the href chain.
    const chain: XmlElement[] = [pat];
    for (let cur = pat; chain.length < MAX_HREF_CHAIN; ) {
      const href = cur.attrs.get('href') ?? cur.attrs.get('xlink:href');
      const next = href?.startsWith('#') ? this.ids.get(href.slice(1)) : undefined;
      if (!next || next.name !== 'pattern' || chain.includes(next)) break;
      chain.push(next);
      cur = next;
    }
    const attr = (n: string): string | undefined => chain.find((p) => p.attrs.has(n))?.attrs.get(n);
    const contentEl = chain.find((p) => p.children.some((ch) => ch.kind === 'element')) ?? pat;
    const fs = c.style.fontSize;
    const obb = attr('patternUnits') !== 'userSpaceOnUse';
    const bw = box[2] - box[0];
    const bh = box[3] - box[1];
    if (isEmptyBox(box)) return true;
    const len = (n: string, of: number, bboxSide: number, bboxStart: number): number => {
      const v = attr(n);
      if (v === undefined) return obb ? bboxStart : 0;
      if (obb) {
        const t = v.trim();
        const f = t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
        return bboxStart + (Number.isFinite(f) ? f : 0) * bboxSide;
      }
      return parseLength(v, of, fs) ?? 0;
    };
    const tx = len('x', c.vp.w, bw, box[0]);
    const ty = len('y', c.vp.h, bh, box[1]);
    const tw = len('width', c.vp.w, bw, 0);
    const th = len('height', c.vp.h, bh, 0);
    if (!(tw > 0 && th > 0)) return true; // a zero-size tile paints nothing
    let pt: Matrix = IDENTITY;
    const ptAttr = attr('patternTransform');
    if (ptAttr) pt = parseTransform(ptAttr) ?? IDENTITY;
    const inv = invert(pt);
    if (!inv) return true;
    // The shape's box in pattern space gives the tiles needed.
    const pb = emptyBox();
    for (const [x, y] of [
      [box[0], box[1]],
      [box[2], box[1]],
      [box[0], box[3]],
      [box[2], box[3]],
    ]) {
      const [px, py] = apply(inv, x, y);
      addPoint(pb, px, py);
    }
    const i0 = Math.floor((pb[0] - tx) / tw);
    const i1 = Math.ceil((pb[2] - tx) / tw);
    const j0 = Math.floor((pb[1] - ty) / th);
    const j1 = Math.ceil((pb[3] - ty) / th);
    const tiles = (i1 - i0) * (j1 - j0);
    if (!Number.isFinite(tiles) || tiles > MAX_PATTERN_TILES) {
      this.warnOnce(`patterntiles:${pat.line}`, `a pattern would need more than ${MAX_PATTERN_TILES} tiles to fill its shape; its fallback colour is used`, pat.line);
      return false;
    }
    // The tile's content, once, in tile space.
    const vb = parseViewBox(attr('viewBox'));
    let contentM: Matrix = IDENTITY;
    if (vb) contentM = viewBoxTransform(vb, attr('preserveAspectRatio'), tw, th);
    else if (attr('patternContentUnits') === 'objectBoundingBox') contentM = [bw, 0, 0, bh, 0, 0];
    const st = this.styleOf(contentEl, initialStyle(), c.vp);
    const inner: Op[] = [];
    const c2: Ctx = { ...c, style: st, vp: vb ? { w: vb[2], h: vb[3] } : c.vp, useStack: [...c.useStack, pat] };
    this.renderChildren(contentEl, c2, inner);
    if (!inner.length) return true;
    // Every tile refers to the same content, and the PDF holds it once per tile: count it that way.
    const weight = tiles * deepCount(inner);
    if (weight > MAX_PATTERN_OPS) {
      this.warnOnce(`patternops:${pat.line}`, `a pattern would draw more than ${MAX_PATTERN_OPS} operations to fill its shape; its fallback colour is used`, pat.line);
      return false;
    }
    this.budget.charge(weight * 24);
    const ops: Op[] = [{ op: 'save' }, { op: 'clip', path, rule }];
    if (!isIdentity(pt)) ops.push({ op: 'transform', m: pt });
    const overflowVisible = st.overflowVisible;
    for (let j = j0; j < j1; j++) {
      for (let i = i0; i < i1; i++) {
        this.budget.tick();
        this.budget.charge(64);
        ops.push({ op: 'save' }, { op: 'transform', m: translate(tx + i * tw, ty + j * th) });
        if (!overflowVisible) ops.push({ op: 'clip', path: rectPath(0, 0, tw, th, 0, 0), rule: 'nonzero' });
        if (!isIdentity(contentM)) ops.push({ op: 'transform', m: contentM });
        append(ops, inner);
        ops.push({ op: 'restore' });
      }
    }
    ops.push({ op: 'restore' });
    if (opacity < 1) out.push({ op: 'group', ops, alpha: opacity });
    else append(out, ops);
    return true;
  }

  // ---- Clipping ----------------------------------------------------------------------------------------------

  /**
   * The clip operations for clip-path, in the referencing element's user space; undefined when nothing is left
   * visible. Several children are joined as one nonzero path with each child turned to the same direction, which is
   * their union except where one child's own winding cancels another's.
   */
  private clipOps(clip: XmlElement, c: Ctx, contentBox: () => Box, depth: number): Op[] | undefined {
    if (depth > 8) {
      this.warnOnce('clipdepth', 'clip paths nest more than 8 deep; the deeper ones are ignored', clip.line);
      return [];
    }
    let base: Matrix = IDENTITY;
    const ct = clip.attrs.get('transform');
    if (ct) base = parseTransform(ct) ?? IDENTITY;
    if (clip.attrs.get('clipPathUnits') === 'objectBoundingBox') {
      const b = contentBox();
      if (isEmptyBox(b) || b[2] <= b[0] || b[3] <= b[1]) return undefined;
      base = multiply(base, [b[2] - b[0], 0, 0, b[3] - b[1], b[0], b[1]]);
    }
    const clipStyle = this.styleOf(clip, initialStyle(), c.vp);
    const parts: { path: Segment[]; rule: 'nonzero' | 'evenodd' }[] = [];
    const addShape = (el: XmlElement, parentStyle: ComputedStyle, m: Matrix): void => {
      const st = this.styleOf(el, parentStyle, c.vp);
      if (!st.display || !st.visible) return;
      let tf: Matrix = IDENTITY;
      const t = el.attrs.get('transform');
      if (t) tf = parseTransform(t) ?? IDENTITY;
      const mm = multiply(tf, m);
      if (st.clipPath) this.warnOnce('clipchildclip', 'clip-path on a child of a clip path is ignored', el.line);
      if (el.name === 'use') {
        const href = el.attrs.get('href') ?? el.attrs.get('xlink:href');
        const target = href?.startsWith('#') ? this.ids.get(href.slice(1)) : undefined;
        if (!target || target === clip || target.name === 'use') return;
        const fs = st.fontSize;
        const x = parseLength(el.attrs.get('x'), c.vp.w, fs) ?? 0;
        const y = parseLength(el.attrs.get('y'), c.vp.h, fs) ?? 0;
        addShape(target, st, multiply(translate(x, y), mm));
        return;
      }
      if (el.name === 'text') {
        const glyphs = this.textOutlines(el, { ...c, style: st }, true);
        if (glyphs) for (const g of glyphs) parts.push({ path: transformPath(g.path, mm), rule: st.clipRule });
        return;
      }
      const path = this.shapePath(el, { ...c, style: st }, st.fontSize);
      if (path && path.length) parts.push({ path: transformPath(path, mm), rule: st.clipRule });
    };
    for (const ch of clip.children) {
      if (ch.kind !== 'element') continue;
      if (['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'use', 'text'].includes(ch.name)) addShape(ch, clipStyle, base);
    }
    if (!parts.length) return undefined;
    const ops: Op[] = [];
    if (parts.length === 1) ops.push({ op: 'clip', path: parts[0].path, rule: parts[0].rule });
    else {
      const joined: Segment[] = [];
      for (const p of parts) {
        if (p.rule === 'evenodd' && p.path.filter((s) => s.op === 'M').length > 1) {
          this.warnOnce('clipevenodd', 'a clip path joins several shapes and one has holes (evenodd); the holes may be filled', clip.line);
        }
        append(joined, signedArea(p.path) < 0 ? reversePath(p.path) : p.path);
      }
      ops.push({ op: 'clip', path: joined, rule: 'nonzero' });
    }
    const nested = parseUrlRef(clip.attrs.get('clip-path') ?? undefined) ?? parseUrlRef(clipStyle.clipPath);
    if (nested !== undefined) {
      const ref = this.ids.get(nested);
      if (ref && ref.name === 'clipPath' && ref !== clip) {
        const more = this.clipOps(ref, c, contentBox, depth + 1);
        if (!more) return undefined;
        append(ops, more);
      }
    }
    return ops;
  }

  // ---- Images ------------------------------------------------------------------------------------------------

  private image(el: XmlElement, ctx: Ctx, out: Op[]): void {
    this.graphic(el, ctx, out, (c, content) => {
      if (!c.style.visible) return;
      const href = (el.attrs.get('href') ?? el.attrs.get('xlink:href') ?? '').trim();
      if (!href) return;
      const bytes = this.imageBytes(href, el);
      if (!bytes) return;
      let img;
      try {
        if (isPng(bytes)) img = decodePng(bytes, this.budget);
        else if (isJpeg(bytes)) img = decodeJpeg(bytes, this.budget);
        else if (/<(svg:)?svg[\s>/]/.test(new TextDecoder().decode(bytes.subarray(0, 4096)))) {
          this.svgImage(el, bytes, href, c, content);
          return;
        } else {
          this.warn(`the image ${describeHref(href)} is not a PNG, JPEG or SVG file; it is not drawn`, el.line);
          return;
        }
      } catch (e) {
        if (e instanceof InputError) {
          this.warn(`the image ${describeHref(href)} is not drawn: ${e.message.replace(/^the (PNG|JPEG) image /, 'it ')}`, el.line);
          return;
        }
        throw e;
      }
      const place = this.imageBox(el, c, img.width, img.height);
      if (!place) return;
      // The image fills the unit square with its first row at the top: in SVG's y-down space that is the matrix
      // below, then the placement in the rectangle.
      const unit: Matrix = [img.width, 0, 0, -img.height, 0, img.height];
      const m = multiply(unit, place.m);
      const op: Op = { op: 'image', image: { ...img, interpolate: c.style.imageSmooth } };
      const slice = /\bslice\b/.test(place.par ?? '');
      content.push({ op: 'save' });
      if (slice) content.push({ op: 'clip', path: rectPath(place.x, place.y, place.w, place.h, 0, 0), rule: 'nonzero' });
      content.push({ op: 'transform', m }, op, { op: 'restore' });
    });
  }

  /** Placement of an <image>'s content of intrinsic size iw x ih: x, y, the rectangle and its matrix. */
  private imageBox(el: XmlElement, c: Ctx, iw: number, ih: number): { x: number; y: number; w: number; h: number; m: Matrix; par?: string } | undefined {
    const fs = c.style.fontSize;
    const x = parseLength(el.attrs.get('x'), c.vp.w, fs) ?? 0;
    const y = parseLength(el.attrs.get('y'), c.vp.h, fs) ?? 0;
    const wAttr = el.attrs.get('width');
    const hAttr = el.attrs.get('height');
    let w = wAttr === undefined || wAttr === 'auto' ? undefined : parseLength(wAttr, c.vp.w, fs);
    let h = hAttr === undefined || hAttr === 'auto' ? undefined : parseLength(hAttr, c.vp.h, fs);
    if (w === undefined && h === undefined) {
      w = iw;
      h = ih;
    } else if (w === undefined) w = ((h as number) * iw) / ih;
    else if (h === undefined) h = (w * ih) / iw;
    if (!(w > 0 && (h as number) > 0)) return undefined;
    const par = el.attrs.get('preserveAspectRatio');
    const m = multiply(viewBoxTransform([0, 0, iw, ih], par, w, h as number), translate(x, y));
    return { x, y, w, h: h as number, m, par };
  }

  /** An SVG document drawn by <image>: its own document, ids and styles, in the image's rectangle, clipped. */
  private svgImage(el: XmlElement, bytes: Uint8Array, href: string, c: Ctx, content: Op[]): void {
    const nesting = (this.options.nesting ?? 0) + 1;
    if (nesting > 3) {
      this.warnOnce('svgimagedepth', 'SVG images inside SVG images nest more than 3 deep; the inner ones are not drawn', el.line);
      return;
    }
    let doc: DocumentContent;
    try {
      doc = renderDocument(bytes, this.budget, { ...this.options, text: 'outline', nesting });
    } catch (e) {
      if (e instanceof InputError) {
        this.warn(`the SVG image ${describeHref(href)} is not drawn: ${e.message}`, el.line);
        return;
      }
      throw e;
    }
    this.budget.charge(deepCount(doc.content) * 24);
    this.textElements += doc.renderer.textElements;
    for (const w of doc.renderer.warnings) this.warnOnce(`svgimage:${w.message}`, `in the SVG image ${describeHref(href)}: ${w.message}`, el.line);
    if (!doc.content.length) return;
    const place = this.imageBox(el, c, doc.width, doc.height);
    if (!place) return;
    content.push(
      { op: 'save' },
      { op: 'clip', path: rectPath(place.x, place.y, place.w, place.h, 0, 0), rule: 'nonzero' },
      { op: 'transform', m: multiply(doc.viewBox, place.m) },
    );
    append(content, doc.content);
    content.push({ op: 'restore' });
  }

  private imageBytes(href: string, el: XmlElement): Uint8Array | undefined {
    if (/^data:/i.test(href)) {
      const comma = href.indexOf(',');
      if (comma < 0) {
        this.warn('an image data: URL has no data', el.line);
        return undefined;
      }
      const meta = href.slice(5, comma).toLowerCase();
      const payload = href.slice(comma + 1);
      if (/;base64$/.test(meta) || meta.includes(';base64;')) {
        this.budget.charge(payload.length);
        const decoded = decodeBase64(payload);
        if (!decoded) this.warn('an image data: URL has characters that are not base64', el.line);
        return decoded;
      }
      // %XX escapes stand for bytes (a PNG's bytes above 0x7F too); other characters are UTF-8.
      const out: number[] = [];
      const enc = new TextEncoder();
      for (let i = 0; i < payload.length; i++) {
        const ch = payload[i];
        if (ch === '%' && /^[0-9A-Fa-f]{2}$/.test(payload.slice(i + 1, i + 3))) {
          out.push(parseInt(payload.slice(i + 1, i + 3), 16));
          i += 2;
        } else for (const b of enc.encode(ch)) out.push(b);
      }
      this.budget.charge(out.length * 8);
      return new Uint8Array(out);
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href)) {
      this.warnOnce(`imageurl:${href}`, `the image ${describeHref(href)} is a URL; only embedded images and files beside the SVG are read`, el.line);
      return undefined;
    }
    if (/^([\\/]|[a-z]:)/i.test(href)) {
      this.warnOnce(`imageabs:${href}`, `the image ${describeHref(href)} has an absolute path; only files given relative to the SVG are read`, el.line);
      return undefined;
    }
    // The part before any query or fragment, URL escapes decoded when they are well formed.
    const path = href.split(/[?#]/)[0];
    let rel: string;
    try {
      rel = decodeURIComponent(path);
    } catch {
      rel = path;
    }
    const bytes = this.options.resolveFile?.(rel);
    if (!bytes) {
      this.warnOnce(`imagefile:${rel}`, `the image file ${describeHref(rel)} is not available; it is not drawn`, el.line);
      return undefined;
    }
    this.budget.charge(bytes.length);
    return bytes;
  }

  // ---- Text --------------------------------------------------------------------------------------------------

  private textChars(el: XmlElement, c: Ctx): TextChar[] {
    return collectText(el, c.style, c.vp, {
      styleOf: (child, parent) => this.styleOf(child, parent, c.vp),
      warnOnce: (k, m, l) => this.warnOnce(k, m, l),
      tick: () => this.budget.tick(),
      charge: (n) => this.budget.charge(n),
    });
  }

  private text(el: XmlElement, ctx: Ctx, out: Op[]): void {
    this.textElements++;
    this.graphic(el, ctx, out, (c, content) => {
      if (this.options.text === 'latex') {
        this.latexText(el, c);
        return;
      }
      const glyphs = this.textOutlines(el, c, false);
      if (!glyphs) return;
      for (const g of glyphs) {
        const gc: Ctx = { ...c, style: g.style };
        this.paintPath(g.path, gc, content, el);
      }
    });
  }

  /** Text as glyph outlines in the text element's user space, or undefined (with a warning) without fonts. */
  private textOutlines(el: XmlElement, c: Ctx, forClip: boolean): { path: Segment[]; style: ComputedStyle }[] | undefined {
    if (forClip) this.textElements++;
    const chars = this.textChars(el, c);
    if (!chars.length) return [];
    // In LaTeX mode the outliner is there only for SVG images inside this one; text in a clip path is not used.
    const outliner = forClip && this.options.text === 'latex' ? undefined : this.options.outliner;
    if (!outliner) {
      if (forClip && this.options.text === 'latex') {
        this.warnOnce('latexclip', 'text in a clip path is not used when the text is set by LaTeX', el.line);
      } else {
        this.warnOnce(
          'nofonts',
          forClip ? 'text in a clip path is left out: no font was supplied to draw it' : 'text is not drawn: no font was supplied to draw its outlines',
          el.line,
        );
      }
      return undefined;
    }
    const out: { path: Segment[]; style: ComputedStyle }[] = [];
    let penX = 0;
    let penY = 0;
    for (const chunk of chunksOf(chars)) {
      if (chunk.x !== undefined) penX = chunk.x;
      if (chunk.y !== undefined) penY = chunk.y;
      // Lay the chunk out from 0, then shift it for text-anchor.
      const placed: { path: Segment[]; style: ComputedStyle }[] = [];
      let x = 0;
      let y = 0;
      let first = true;
      let minX = 0;
      for (const ch of chunk.chars) {
        this.budget.tick();
        if (!first && ch.x !== undefined) x = ch.x - penX;
        if (!first && ch.y !== undefined) y = ch.y - penY;
        first = false;
        x += ch.dx ?? 0;
        y += ch.dy ?? 0;
        const g = outliner.glyph(ch.ch, ch.style, (k, m) => this.warnOnce(k, m, el.line));
        if (g && g.path.length) {
          let m: Matrix = scale(ch.style.fontSize, ch.style.fontSize);
          if (ch.rotate) {
            const r = (ch.rotate * Math.PI) / 180;
            m = multiply(m, [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]);
          }
          m = multiply(m, translate(x, y));
          const p = transformPath(g.path, m);
          this.budget.charge(p.length * 64);
          placed.push({ path: p, style: ch.style });
        }
        x += (g ? g.advance : 0.5) * ch.style.fontSize + ch.style.letterSpacing + (ch.ch === ' ' ? ch.style.wordSpacing : 0);
        minX = Math.min(minX, x);
      }
      const anchor = chunk.chars[0].style.textAnchor;
      const shift = anchor === 'middle' ? -x / 2 : anchor === 'end' ? -x : 0;
      for (const p of placed) out.push({ path: transformPath(p.path, translate(penX + shift, penY)), style: p.style });
      penX += x;
      penY += y;
    }
    return out;
  }

  private latexText(el: XmlElement, c: Ctx): void {
    const chars = this.textChars(el, c);
    if (!chars.length) return;
    let penX = 0;
    let penY = 0;
    let warnedPos = false;
    for (const chunk of chunksOf(chars)) {
      if (chunk.x !== undefined) penX = chunk.x;
      if (chunk.y !== undefined) penY = chunk.y;
      const f = chunk.chars[0];
      const x = penX + (f.dx ?? 0);
      const y = penY + (f.dy ?? 0);
      const runs: { text: string; style: ComputedStyle }[] = [];
      for (let i = 0; i < chunk.chars.length; i++) {
        const ch = chunk.chars[i];
        if (i > 0 && !warnedPos && (ch.dx || ch.dy || ch.rotate)) {
          warnedPos = true;
          this.warnOnce('latexpos', 'text moved character by character (dx, dy, rotate) is set by LaTeX as one line', el.line);
        }
        const last = runs[runs.length - 1];
        if (last && last.style === ch.style) last.text += ch.ch;
        else runs.push({ text: ch.ch, style: ch.style });
      }
      const paints = (p: PaintSpec, o: number): boolean => p.kind !== 'none' && o > 0 && !(p.kind === 'color' && p.color.a <= 0);
      if (!f.style.visible || !(paints(f.style.fill, f.style.fillOpacity) || paints(f.style.stroke, f.style.strokeOpacity))) continue;
      this.pending.push({ ctm: c.ctm, x, y, anchor: f.style.textAnchor, runs, lineHeight: f.style.lineHeight, fontSize: f.style.fontSize, line: el.line });
      penX = x;
      penY = y;
    }
  }
}

// ---- Helpers ---------------------------------------------------------------------------------------------------

/** The number of operations in a list, groups counted with their content. */
export function deepCount(ops: readonly Op[]): number {
  let n = 0;
  for (const o of ops) n += o.op === 'group' ? 1 + deepCount(o.ops) : 1;
  return n;
}

/** Appends one array to another. `dst.push(...src)` passes every item as an argument and overflows the stack for
 * arrays of about 125,000 items, which a flat SVG easily has. */
export function append<T>(dst: T[], src: readonly T[]): void {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

/** The index of the only fill, stroke or image operation in a flat list, or -1. */
function singlePaintOp(ops: Op[]): number {
  let found = -1;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i].op;
    if (o === 'group') return -1;
    if (o === 'fill' || o === 'stroke' || o === 'image') {
      if (found >= 0) return -1;
      found = i;
    }
  }
  return found;
}

function isNotSvg(name: string): boolean {
  return name.includes(':') || name.startsWith('{');
}

function isAncestorOrSelf(target: XmlElement, el: XmlElement, budget: Budget): boolean {
  if (target === el) return true;
  // Is el inside target? Walk target's subtree (bounded by the tree's size, done once per <use>).
  const stack: XmlElement[] = [target];
  let n = 0;
  while (stack.length && n++ < 100000) {
    const cur = stack.pop() as XmlElement;
    budget.tick();
    if (cur === el) return true;
    for (const c of cur.children) if (c.kind === 'element') stack.push(c);
  }
  return false;
}

function describeHref(href: string): string {
  if (/^data:/i.test(href)) return `(${href.slice(0, Math.min(href.indexOf(',') + 1 || 30, 40))}...)`;
  return `"${href.length > 80 ? href.slice(0, 77) + '...' : href}"`;
}

function rgb(c: Rgba): Color {
  return { space: 'rgb', v: [c.r, c.g, c.b] };
}

function readLeadingNumbers(s: string): number[] {
  // Points with an error: use the pairs before it.
  const out: number[] = [];
  const re = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  let i = 0;
  for (;;) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) break;
    out.push(parseFloat(m[0]));
    i = re.lastIndex;
  }
  return out.length % 2 ? out.slice(0, -1) : out;
}

export function parseViewBox(v: string | undefined): [number, number, number, number] | undefined {
  if (!v) return undefined;
  const n = parseNumberList(v);
  if (!n || n.length !== 4 || !(n[2] > 0) || !(n[3] > 0)) return undefined;
  return [n[0], n[1], n[2], n[3]];
}

/** The viewBox to viewport matrix (SVG 1.1, 7.8), for a viewport of size w x h at the origin. */
export function viewBoxTransform(vb: [number, number, number, number] | undefined, par: string | undefined, w: number, h: number): Matrix {
  if (!vb) return IDENTITY;
  const [minX, minY, vw, vh] = vb;
  const sx = w / vw;
  const sy = h / vh;
  const words = (par ?? 'xMidYMid meet').trim().split(/\s+/);
  if (words[0] === 'defer') words.shift();
  const align = words[0] ?? 'xMidYMid';
  if (align === 'none') return [sx, 0, 0, sy, -minX * sx, -minY * sy];
  const slice = words[1] === 'slice';
  const s = slice ? Math.max(sx, sy) : Math.min(sx, sy);
  const ax = /^xMid/.test(align) ? 0.5 : /^xMax/.test(align) ? 1 : 0;
  const ay = /YMid$/.test(align) ? 0.5 : /YMax$/.test(align) ? 1 : 0;
  return [s, 0, 0, s, -minX * s + (w - vw * s) * ax, -minY * s + (h - vh * s) * ay];
}

interface MarkerVertex {
  x: number;
  y: number;
  angle: number;
  start: boolean;
}

/** The vertices markers go on, with the direction (degrees) the path has there (SVG 1.1, 11.6.2). */
function markerVertices(path: Segment[]): MarkerVertex[] {
  const out: MarkerVertex[] = [];
  const deg = (dx: number, dy: number): number => (Math.atan2(dy, dx) * 180) / Math.PI;
  const bisect = (a: number, b: number): number => {
    let d = b - a;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return a + d / 2;
  };
  let px = 0;
  let py = 0;
  let sx = 0;
  let sy = 0;
  let inDir: number | undefined;
  let startIndex = -1;
  let firstOutDir: number | undefined;
  for (let i = 0; i < path.length; i++) {
    const s = path[i];
    if (s.op === 'M') {
      out.push({ x: s.x, y: s.y, angle: 0, start: out.length === 0 });
      startIndex = out.length - 1;
      sx = px = s.x;
      sy = py = s.y;
      inDir = undefined;
      firstOutDir = undefined;
      continue;
    }
    let outDir: number;
    let endDir: number;
    let x: number;
    let y: number;
    if (s.op === 'L') {
      x = s.x;
      y = s.y;
      outDir = endDir = deg(x - px, y - py);
    } else if (s.op === 'C') {
      x = s.x;
      y = s.y;
      outDir = s.x1 !== px || s.y1 !== py ? deg(s.x1 - px, s.y1 - py) : s.x2 !== px || s.y2 !== py ? deg(s.x2 - px, s.y2 - py) : deg(x - px, y - py);
      endDir = s.x2 !== x || s.y2 !== y ? deg(x - s.x2, y - s.y2) : s.x1 !== x || s.y1 !== y ? deg(x - s.x1, y - s.y1) : deg(x - px, y - py);
    } else {
      x = sx;
      y = sy;
      outDir = endDir = deg(x - px, y - py);
    }
    // The vertex we leave from gets its direction now.
    const v = out[out.length - 1];
    v.angle = inDir === undefined ? outDir : bisect(inDir, outDir);
    if (firstOutDir === undefined) firstOutDir = outDir;
    out.push({ x, y, angle: endDir, start: false });
    inDir = endDir;
    px = x;
    py = y;
    if (s.op === 'Z' && startIndex >= 0 && firstOutDir !== undefined) {
      // A closed subpath: its start and end vertices take the bisector of the closing and first segments.
      const a = bisect(endDir, firstOutDir);
      out[startIndex].angle = a;
      out[out.length - 1].angle = a;
    }
  }
  return out;
}

// ---- The document ----------------------------------------------------------------------------------------------

/** A document's drawing in its root's user space, with its viewport size (px) and the viewBox matrix. */
interface DocumentContent {
  renderer: Renderer;
  content: Op[];
  viewBox: Matrix;
  width: number;
  height: number;
  sized: boolean;
}

function renderDocument(bytes: Uint8Array, budget: Budget, options: RenderOptions): DocumentContent {
  if (bytes.length > 20 * 1024 * 1024) throw new LimitError('the SVG file is larger than 20 MB');
  budget.charge(bytes.length * 2);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    throw new InputError('the file is compressed SVG (.svgz), which is not supported; save it as plain .svg');
  }
  const warnings: { message: string; line?: number }[] = [];
  const root = parseXml(decodeXmlBytes(bytes), budget, (message, line) => warnings.push(line === undefined ? { message } : { message, line }));
  if (root.name !== 'svg') throw new InputError(`the file's root element is <${root.name}>, not <svg>`, root.line);
  const r = new Renderer(root, budget, options);
  append(r.warnings, warnings);
  r.index();

  const vb = parseViewBox(root.attrs.get('viewBox'));
  const initial = initialStyle();
  const fs = initial.fontSize;
  const readSide = (name: 'width' | 'height', vbSide: number | undefined): number | undefined => {
    const v = root.attrs.get(name)?.trim();
    if (v === undefined || v === 'auto' || v === '') return undefined;
    if (v.endsWith('%')) return vbSide !== undefined ? (vbSide * parseFloat(v)) / 100 : undefined;
    const n = parseLength(v, 0, fs);
    return n !== undefined && n > 0 ? n : undefined;
  };
  let w = readSide('width', vb?.[2]);
  let h = readSide('height', vb?.[3]);
  if (vb) {
    if (w === undefined && h === undefined) {
      w = vb[2];
      h = vb[3];
    } else if (w === undefined) w = ((h as number) * vb[2]) / vb[3];
    else if (h === undefined) h = (w * vb[3]) / vb[2];
  }
  const sized = w !== undefined && h !== undefined;
  const vpW = w ?? 300;
  const vpH = h ?? 150;
  const rootStyle = r.styleOf(root, initial, { w: vb ? vb[2] : vpW, h: vb ? vb[3] : vpH });
  const vbm = viewBoxTransform(vb, root.attrs.get('preserveAspectRatio'), vpW, vpH);
  const ctx: Ctx = { style: rootStyle, vp: vb ? { w: vb[2], h: vb[3] } : { w: vpW, h: vpH }, ctm: vbm, useStack: [], inUse: false };
  const content: Op[] = [];
  if (rootStyle.display) {
    // The root's own transform (SVG 2) and clip-path apply as on any group.
    const rootCtx: Ctx = { ...ctx, style: initial };
    const tmp: Op[] = [];
    r.graphic(root, rootCtx, tmp, (c, inner) => r.renderChildren(root, { ...c, vp: ctx.vp }, inner), rootStyle);
    append(content, tmp);
  }
  return { renderer: r, content, viewBox: vbm, width: vpW, height: vpH, sized };
}

export function renderSvg(bytes: Uint8Array, budget: Budget, options: RenderOptions): RenderResult {
  const doc = renderDocument(bytes, budget, options);
  const { renderer: r, viewBox: vbm, width: vpW, height: vpH, sized } = doc;
  if (!okAll(vbm)) throw new InputError('the SVG viewBox has numbers too large to use');
  const clean = dropNonFinite(doc.content);
  const content = clean.ops;
  if (clean.dropped) r.warn(`${clean.dropped} drawing operation${clean.dropped === 1 ? '' : 's'} with numbers too large to draw (an overflowing transform or size) were left out`);

  // The page: px to points, y up.
  let boxW = vpW * PX_TO_PT;
  let boxH = vpH * PX_TO_PT;
  // Viewport px (y down) to PDF points (y up); `place` then moves the drawing's box to the origin.
  const flip: Matrix = [PX_TO_PT, 0, 0, -PX_TO_PT, 0, boxH];
  let place: Matrix = IDENTITY;
  let page: Matrix = multiply(vbm, flip);
  if (options.area === 'drawing' || !sized) {
    const b = opsBox([{ op: 'transform', m: page }, ...content], IDENTITY, true, () => budget.tick());
    for (const t of r.pending) {
      const tb = estimateTextBox(t, multiply(t.ctm, flip));
      if (!isEmptyBox(tb)) {
        addPoint(b, tb[0], tb[1]);
        addPoint(b, tb[2], tb[3]);
      }
    }
    if (!isEmptyBox(b) && b[2] - b[0] > 0 && b[3] - b[1] > 0) {
      place = translate(-b[0], -b[1]);
      page = multiply(page, place);
      boxW = b[2] - b[0];
      boxH = b[3] - b[1];
    } else if (!sized) {
      throw new InputError('the SVG has no width, height or viewBox, and draws nothing');
    }
    if (!sized && options.area === 'page') r.warn('the SVG has no width and height; the page is the box of what it draws');
  }
  if (!(boxW > 0 && boxH > 0) || !Number.isFinite(boxW) || !Number.isFinite(boxH)) throw new InputError('the SVG has no usable size');
  if (boxW > MAX_PAGE_PT || boxH > MAX_PAGE_PT) {
    throw new InputError(`the figure is ${Math.round(boxW)} x ${Math.round(boxH)} pt, larger than PDF's limit of ${MAX_PAGE_PT} pt a side`);
  }
  const texts: LatexText[] = r.pending.map((t) => {
    const m = multiply(multiply(t.ctm, flip), place);
    const [x, y] = apply(m, t.x, t.y);
    const sx = Math.hypot(m[0], m[1]);
    const sy = Math.hypot(m[2], m[3]);
    const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(sx - sy) > 1e-6 * Math.max(sx, sy) || Math.abs(m[0] * m[2] + m[1] * m[3]) > 1e-6 * sx * sy) {
      r.warnOnce('latexskew', 'text that is stretched or skewed is set by LaTeX unstretched', t.line);
    }
    if (det > 0) r.warnOnce('latexmirror', 'mirrored text is set by LaTeX unmirrored', t.line);
    return {
      x,
      y,
      angle: (Math.atan2(m[1], m[0]) * 180) / Math.PI,
      anchor: t.anchor,
      runs: t.runs,
      lineHeight: t.lineHeight,
      fontSizePt: t.fontSize * sx,
      line: t.line,
    };
  });
  const ops: Op[] = content.length ? [{ op: 'transform', m: page }, ...content] : [];
  return { figure: { box: [0, 0, boxW, boxH], ops, warnings: r.warnings }, texts, textElements: r.textElements };
}

/** A rough box for text LaTeX will set (its size is not known here): 0.55 em a character, 0.75 em up, 0.25 em down. */
function estimateTextBox(t: PendingText, m: Matrix): Box {
  const n = t.runs.reduce((a, r) => a + [...r.text].length, 0);
  const wdt = n * 0.55 * t.fontSize;
  const x0 = t.anchor === 'middle' ? t.x - wdt / 2 : t.anchor === 'end' ? t.x - wdt : t.x;
  const b = emptyBox();
  for (const [x, y] of [
    [x0, t.y - 0.75 * t.fontSize],
    [x0 + wdt, t.y - 0.75 * t.fontSize],
    [x0, t.y + 0.25 * t.fontSize],
    [x0 + wdt, t.y + 0.25 * t.fontSize],
  ]) {
    const [px, py] = apply(m, x, y);
    addPoint(b, px, py);
  }
  return b;
}
