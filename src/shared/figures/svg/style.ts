// Computed style for SVG elements: presentation attributes, the CSS cascade (css.ts), inheritance and `inherit`,
// and the values the converter draws with (paints, opacities, stroke parameters, font properties).

import { cascade, type StyleSheet } from './css';
import { parseColor, type Rgba } from './color';
import type { XmlElement } from './xml';

export type PaintSpec =
  | { kind: 'none' }
  | { kind: 'color'; color: Rgba }
  | { kind: 'url'; id: string; fallback?: { kind: 'none' } | { kind: 'color'; color: Rgba } }
  /** SVG 2's context-fill and context-stroke: the paint of the element a marker is drawn for. */
  | { kind: 'context'; which: 'fill' | 'stroke' };

export interface ComputedStyle {
  // Inherited.
  fill: PaintSpec;
  fillOpacity: number;
  fillRule: 'nonzero' | 'evenodd';
  stroke: PaintSpec;
  strokeWidth: number;
  strokeLinecap: 0 | 1 | 2;
  strokeLinejoin: 0 | 1 | 2;
  strokeMiterlimit: number;
  strokeDasharray: number[];
  strokeDashoffset: number;
  strokeOpacity: number;
  color: Rgba;
  visible: boolean;
  clipRule: 'nonzero' | 'evenodd';
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  fontStyle: 'normal' | 'italic' | 'oblique';
  textAnchor: 'start' | 'middle' | 'end';
  lineHeight: number;
  letterSpacing: number;
  wordSpacing: number;
  paintOrderStrokeFirst: boolean;
  markerStart?: string;
  markerMid?: string;
  markerEnd?: string;
  imageSmooth: boolean;
  // Not inherited.
  display: boolean;
  opacity: number;
  clipPath?: string;
  mask?: string;
  filter?: string;
  stopColor: Rgba;
  stopOpacity: number;
  overflowVisible: boolean;
}

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

export function initialStyle(): ComputedStyle {
  return {
    fill: { kind: 'color', color: BLACK },
    fillOpacity: 1,
    fillRule: 'nonzero',
    stroke: { kind: 'none' },
    strokeWidth: 1,
    strokeLinecap: 0,
    strokeLinejoin: 0,
    strokeMiterlimit: 4,
    strokeDasharray: [],
    strokeDashoffset: 0,
    strokeOpacity: 1,
    color: BLACK,
    visible: true,
    clipRule: 'nonzero',
    fontFamily: 'serif',
    fontSize: 16,
    fontWeight: 400,
    fontStyle: 'normal',
    textAnchor: 'start',
    lineHeight: 1.25,
    letterSpacing: 0,
    wordSpacing: 0,
    paintOrderStrokeFirst: false,
    imageSmooth: true,
    display: true,
    opacity: 1,
    stopColor: BLACK,
    stopOpacity: 1,
    overflowVisible: false,
  };
}

/** Properties that can be given as presentation attributes. */
const PRESENTATION = new Set([
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity', 'opacity', 'color', 'display', 'visibility', 'clip-path',
  'clip-rule', 'mask', 'filter', 'stop-color', 'stop-opacity', 'font-family', 'font-size', 'font-weight', 'font-style',
  'text-anchor', 'paint-order', 'marker-start', 'marker-mid', 'marker-end', 'overflow', 'letter-spacing', 'word-spacing',
  'image-rendering', 'line-height', 'mix-blend-mode', 'vector-effect', 'font',
]);

/** The specified values for an element, lowest priority first resolved into one map. */
export function specifiedValues(el: XmlElement, sheet: StyleSheet | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of el.attrs) if (PRESENTATION.has(k) && k !== 'font') out.set(k, v.trim());
  for (const d of cascade(sheet, el.name, el.attrs.get('id'), el.attrs.get('class'), el.attrs.get('style'))) {
    if (d.name === 'marker') {
      out.set('marker-start', d.value);
      out.set('marker-mid', d.value);
      out.set('marker-end', d.value);
    } else if (d.name === 'font') applyFontShorthand(d.value, out);
    else out.set(d.name, d.value);
  }
  return out;
}

/** The CSS `font` shorthand, enough of it for Inkscape and Illustrator: [style] [weight] size[/line-height] family. */
function applyFontShorthand(v: string, out: Map<string, string>): void {
  const m = /^\s*((?:(?:italic|oblique|normal|bold|bolder|lighter|[1-9]00|small-caps)\s+)*)([\d.]+[a-z%]*)(?:\s*\/\s*([\d.]+[a-z%]*))?\s+(.+)$/i.exec(v);
  if (!m) return;
  for (const w of m[1].trim().split(/\s+/).filter(Boolean)) {
    if (w === 'italic' || w === 'oblique') out.set('font-style', w);
    else if (/^(bold|bolder|lighter|[1-9]00)$/.test(w)) out.set('font-weight', w);
  }
  out.set('font-size', m[2]);
  if (m[3]) out.set('line-height', m[3]);
  out.set('font-family', m[4]);
}

/** Viewport size for percentages, in user units. */
export interface Viewport {
  w: number;
  h: number;
}

const UNIT_PX: Record<string, number> = { px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, q: 96 / 101.6 };

/**
 * Reads a length into user units (px). `percentOf` is what 100% is; em and ex use `fontSize`. Undefined for
 * anything that is not a length.
 */
export function parseLength(text: string | undefined, percentOf: number, fontSize = 16): number | undefined {
  if (text === undefined) return undefined;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(px|pt|pc|mm|cm|in|q|em|ex|rem|%)?\s*$/i.exec(text);
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  let out: number;
  if (!unit) out = v;
  else if (unit === '%') out = (v / 100) * percentOf;
  else if (unit === 'em') out = v * fontSize;
  else if (unit === 'rem') out = v * 16;
  else if (unit === 'ex') out = v * fontSize * 0.5;
  else out = v * UNIT_PX[unit];
  // 1e400 reads as Infinity: not a length.
  return Number.isFinite(out) ? out : undefined;
}

/** The diagonal used for percentages that are neither horizontal nor vertical. */
export function diagonal(vp: Viewport): number {
  return Math.sqrt((vp.w * vp.w + vp.h * vp.h) / 2);
}

function parsePaint(v: string, current: Rgba): PaintSpec | undefined {
  const s = v.trim();
  if (s === 'none') return { kind: 'none' };
  if (s === 'context-fill') return { kind: 'context', which: 'fill' };
  if (s === 'context-stroke') return { kind: 'context', which: 'stroke' };
  const url = /^url\(\s*['"]?#([^'")]+)['"]?\s*\)\s*(.*)$/.exec(s);
  if (url) {
    const rest = url[2].trim();
    let fallback: { kind: 'none' } | { kind: 'color'; color: Rgba } | undefined;
    if (rest === 'none') fallback = { kind: 'none' };
    else if (rest) {
      const c = parseColor(rest);
      if (c) fallback = { kind: 'color', color: c === 'currentColor' ? current : c };
    }
    return { kind: 'url', id: decodeURIComponentSafe(url[1]), fallback };
  }
  if (/^url\(/.test(s)) return { kind: 'none' }; // a reference to another file
  const c = parseColor(s);
  if (!c) return undefined;
  return { kind: 'color', color: c === 'currentColor' ? current : c };
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Reads `url(#id)` into the id. */
export function parseUrlRef(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const m = /^\s*url\(\s*['"]?#([^'")]+)['"]?\s*\)\s*$/.exec(v);
  return m ? decodeURIComponentSafe(m[1]) : undefined;
}

function parseOpacity(v: string): number | undefined {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(%?)\s*$/.exec(v);
  if (!m) return undefined;
  const n = parseFloat(m[1]) / (m[2] ? 100 : 1);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

function parseFontSize(v: string, parent: number): number | undefined {
  const named: Record<string, number> = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32 };
  if (v in named) return named[v];
  if (v === 'larger') return parent * 1.2;
  if (v === 'smaller') return parent / 1.2;
  const n = parseLength(v, parent, parent);
  return n !== undefined && n >= 0 ? n : undefined;
}

/**
 * The computed style of an element from its parent's and its specified values. `warn` reports properties the
 * converter does not draw (once per property, by the caller).
 */
export function computeStyle(parent: ComputedStyle, spec: Map<string, string>, vp: Viewport, warn: (what: string) => void): ComputedStyle {
  const s: ComputedStyle = {
    ...parent,
    display: true,
    opacity: 1,
    clipPath: undefined,
    mask: undefined,
    filter: undefined,
    stopColor: BLACK,
    stopOpacity: 1,
    overflowVisible: false,
  };
  // color first: currentColor in other properties needs it.
  const color = spec.get('color');
  if (color !== undefined) {
    if (color === 'inherit') s.color = parent.color;
    else {
      const c = parseColor(color);
      if (c && c !== 'currentColor') s.color = c;
    }
  }
  for (const [name, raw] of spec) {
    const v = raw.trim();
    if (v === 'inherit') {
      inherit(s, parent, name);
      continue;
    }
    switch (name) {
      case 'fill': {
        const p = parsePaint(v, s.color);
        if (p) s.fill = p;
        break;
      }
      case 'stroke': {
        const p = parsePaint(v, s.color);
        if (p) s.stroke = p;
        break;
      }
      case 'fill-opacity': {
        const o = parseOpacity(v);
        if (o !== undefined) s.fillOpacity = o;
        break;
      }
      case 'stroke-opacity': {
        const o = parseOpacity(v);
        if (o !== undefined) s.strokeOpacity = o;
        break;
      }
      case 'opacity': {
        const o = parseOpacity(v);
        if (o !== undefined) s.opacity = o;
        break;
      }
      case 'stop-opacity': {
        const o = parseOpacity(v);
        if (o !== undefined) s.stopOpacity = o;
        break;
      }
      case 'stop-color': {
        const c = parseColor(v);
        if (c) s.stopColor = c === 'currentColor' ? s.color : c;
        break;
      }
      case 'fill-rule':
        if (v === 'evenodd' || v === 'nonzero') s.fillRule = v;
        break;
      case 'clip-rule':
        if (v === 'evenodd' || v === 'nonzero') s.clipRule = v;
        break;
      case 'stroke-width': {
        const w = parseLength(v, diagonal(vp), s.fontSize);
        if (w !== undefined && w >= 0) s.strokeWidth = w;
        break;
      }
      case 'stroke-linecap':
        if (v === 'butt') s.strokeLinecap = 0;
        else if (v === 'round') s.strokeLinecap = 1;
        else if (v === 'square') s.strokeLinecap = 2;
        break;
      case 'stroke-linejoin':
        if (v === 'miter' || v === 'miter-clip' || v === 'arcs') s.strokeLinejoin = 0;
        else if (v === 'round') s.strokeLinejoin = 1;
        else if (v === 'bevel') s.strokeLinejoin = 2;
        break;
      case 'stroke-miterlimit': {
        const n = parseFloat(v);
        if (Number.isFinite(n) && n >= 1) s.strokeMiterlimit = n;
        break;
      }
      case 'stroke-dasharray': {
        if (v === 'none') {
          s.strokeDasharray = [];
          break;
        }
        const parts = v.split(/[\s,]+/).filter(Boolean);
        const nums = parts.map((p) => parseLength(p, diagonal(vp), s.fontSize));
        if (nums.some((n) => n === undefined || n < 0)) {
          s.strokeDasharray = [];
          break;
        }
        let arr = nums as number[];
        if (arr.length % 2) arr = arr.concat(arr);
        s.strokeDasharray = arr.every((n) => n === 0) ? [] : arr;
        break;
      }
      case 'stroke-dashoffset': {
        const n = parseLength(v, diagonal(vp), s.fontSize);
        if (n !== undefined) s.strokeDashoffset = n;
        break;
      }
      case 'display':
        s.display = v !== 'none';
        break;
      case 'visibility':
        s.visible = v === 'visible';
        break;
      case 'clip-path':
        s.clipPath = v === 'none' ? undefined : v;
        break;
      case 'mask':
        if (v !== 'none') {
          s.mask = v;
          warn('mask');
        }
        break;
      case 'filter':
        if (v !== 'none') {
          s.filter = v;
          warn('filter');
        }
        break;
      case 'mix-blend-mode':
        if (v !== 'normal') warn('mix-blend-mode');
        break;
      case 'vector-effect':
        if (v === 'non-scaling-stroke') warn('vector-effect');
        break;
      case 'font-family':
        s.fontFamily = v;
        break;
      case 'font-size': {
        const n = parseFontSize(v, parent.fontSize);
        if (n !== undefined) s.fontSize = n;
        break;
      }
      case 'font-weight':
        if (v === 'bold') s.fontWeight = 700;
        else if (v === 'normal') s.fontWeight = 400;
        else if (v === 'bolder') s.fontWeight = Math.min(900, parent.fontWeight + 300);
        else if (v === 'lighter') s.fontWeight = Math.max(100, parent.fontWeight - 300);
        else if (/^\d+$/.test(v)) s.fontWeight = parseInt(v, 10);
        break;
      case 'font-style':
        if (v === 'normal' || v === 'italic' || v === 'oblique') s.fontStyle = v;
        break;
      case 'text-anchor':
        if (v === 'start' || v === 'middle' || v === 'end') s.textAnchor = v;
        break;
      case 'line-height': {
        if (v === 'normal') s.lineHeight = 1.25;
        else if (/%$/.test(v)) {
          const n = parseFloat(v);
          if (Number.isFinite(n)) s.lineHeight = n / 100;
        } else if (/^[\d.]+$/.test(v)) s.lineHeight = parseFloat(v);
        else {
          const n = parseLength(v, s.fontSize, s.fontSize);
          if (n !== undefined && s.fontSize > 0) s.lineHeight = n / s.fontSize;
        }
        break;
      }
      case 'letter-spacing': {
        const n = v === 'normal' ? 0 : parseLength(v, s.fontSize, s.fontSize);
        if (n !== undefined) s.letterSpacing = n;
        break;
      }
      case 'word-spacing': {
        const n = v === 'normal' ? 0 : parseLength(v, s.fontSize, s.fontSize);
        if (n !== undefined) s.wordSpacing = n;
        break;
      }
      case 'paint-order': {
        const words = v.split(/\s+/);
        const fi = words.indexOf('fill');
        const st = words.indexOf('stroke');
        s.paintOrderStrokeFirst = st >= 0 && (fi < 0 || st < fi);
        break;
      }
      case 'marker-start':
        s.markerStart = v === 'none' ? undefined : v;
        break;
      case 'marker-mid':
        s.markerMid = v === 'none' ? undefined : v;
        break;
      case 'marker-end':
        s.markerEnd = v === 'none' ? undefined : v;
        break;
      case 'overflow':
        s.overflowVisible = v === 'visible' || v === 'auto';
        break;
      case 'image-rendering':
        s.imageSmooth = !(v === 'optimizeSpeed' || v === 'pixelated' || v === 'crisp-edges');
        break;
    }
  }
  return s;
}

function inherit(s: ComputedStyle, parent: ComputedStyle, name: string): void {
  const map: Record<string, keyof ComputedStyle> = {
    fill: 'fill',
    stroke: 'stroke',
    'fill-opacity': 'fillOpacity',
    'stroke-opacity': 'strokeOpacity',
    opacity: 'opacity',
    'stop-color': 'stopColor',
    'stop-opacity': 'stopOpacity',
    'fill-rule': 'fillRule',
    'clip-rule': 'clipRule',
    'stroke-width': 'strokeWidth',
    'stroke-linecap': 'strokeLinecap',
    'stroke-linejoin': 'strokeLinejoin',
    'stroke-miterlimit': 'strokeMiterlimit',
    'stroke-dasharray': 'strokeDasharray',
    'stroke-dashoffset': 'strokeDashoffset',
    'clip-path': 'clipPath',
    'font-family': 'fontFamily',
    'font-size': 'fontSize',
    'font-weight': 'fontWeight',
    'font-style': 'fontStyle',
    'text-anchor': 'textAnchor',
    display: 'display',
    visibility: 'visible',
    overflow: 'overflowVisible',
  };
  const key = map[name];
  if (key) (s as unknown as Record<string, unknown>)[key] = parent[key];
}
