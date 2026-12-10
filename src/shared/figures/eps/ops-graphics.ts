// Graphics operators (PLRM 8.2: "Graphics State", "Coordinate System and Matrix", "Path Construction", "Painting",
// "Device Setup"), colour spaces and colours. Images, shading and text are in their own modules.

import type { Matrix } from '../displayList';
import { type ColorSpace, CMYK, GRAY, Graphics, RGB, cloneState, components, initialComps } from './graphics';
import type { Interp } from './interpreter';
import { IDENTITY, apply, applyDelta, invert, mul, rotate, scale, translate } from './matrix';
import { FALSE, PSError, QuitSignal, TRUE, type PSArray, type PSObject, int, isNumber, litName, real, strBytes, strText, typeName } from './objects';
import { arrayGet, arrayPut, cosDeg, items, numbers, sinDeg } from './ops-core';

type Ops = Record<string, (ip: Interp) => void>;

export function gfx(ip: Interp): Graphics {
  return ip.ext.graphics as Graphics;
}

/** Set the CTM, refusing one with a number out of range (it would put Infinity in the drawing). */
function setCtm(g: Graphics, m: Matrix): void {
  if (!m.every(Number.isFinite)) throw new PSError('undefinedresult', 'a transformation out of range');
  g.gs.ctm = m;
}

function isMatrix(o: PSObject): o is PSArray {
  return o.t === 'array' && o.len === 6;
}

function popMatrix(ip: Interp): { arr: PSArray; m: Matrix } {
  const a = ip.popArray();
  return { arr: a, m: numbers(a, 6) as Matrix };
}

function writeMatrix(ip: Interp, arr: PSArray, m: Matrix): void {
  if (arr.len !== 6) throw new PSError('rangecheck', 'a matrix has 6 numbers');
  for (let i = 0; i < 6; i++) arrayPut(ip, arr, i, real(m[i]));
}

function pushPoint(ip: Interp, p: [number, number]): void {
  ip.push(real(p[0]));
  ip.push(real(p[1]));
}

/** A colour space operand (a name or an array) as a ColorSpace. */
export function parseColorSpace(ip: Interp, o: PSObject): ColorSpace {
  let fam: string;
  let arr: PSObject[] = [];
  if (o.t === 'name') fam = o.v;
  else if (o.t === 'array' && o.len > 0) {
    arr = items(o);
    const f = arr[0];
    if (f.t !== 'name') throw new PSError('typecheck', 'a colour space family must be a name');
    fam = f.v;
  } else throw new PSError('typecheck', `a colour space cannot be ${typeName(o)}`);
  switch (fam) {
    case 'DeviceGray':
    case 'CalGray':
      return GRAY;
    case 'DeviceRGB':
    case 'CalRGB':
      return RGB;
    case 'DeviceCMYK':
      return CMYK;
    case 'Indexed': {
      if (arr.length < 4) throw new PSError('rangecheck', 'Indexed needs base, hival and lookup');
      const base = parseColorSpace(ip, arr[1]);
      const hi = arr[2];
      if (hi.t !== 'int') throw new PSError('typecheck', 'Indexed hival');
      const lk = arr[3];
      if (lk.t === 'string') return { fam: 'Indexed', base, hival: hi.v, lookup: strBytes(lk).slice(), proc: null };
      return { fam: 'Indexed', base, hival: hi.v, lookup: null, proc: lk };
    }
    case 'Separation': {
      if (arr.length < 4) throw new PSError('rangecheck', 'Separation needs name, alternate and tint transform');
      const name = arr[1].t === 'name' ? arr[1].v : arr[1].t === 'string' ? strText(arr[1]) : '';
      const alt = parseColorSpace(ip, arr[2]);
      if (name === 'All') return { fam: 'Separation', alt: GRAY, tint: allTint(), none: false, obj: o };
      if (name !== 'None' && !['Cyan', 'Magenta', 'Yellow', 'Black'].includes(name)) {
        ip.warn('spot colours were drawn in their alternate (process) colours');
      }
      return { fam: 'Separation', alt, tint: arr[3], none: name === 'None', obj: o };
    }
    case 'DeviceN': {
      if (arr.length < 4 || arr[1].t !== 'array') throw new PSError('rangecheck', 'DeviceN needs names, alternate and tint transform');
      const alt = parseColorSpace(ip, arr[2]);
      ip.warn('a DeviceN colour was drawn in its alternate colour space');
      return { fam: 'DeviceN', alt, tint: arr[3], n: arr[1].len, obj: o };
    }
    case 'Pattern':
      return { fam: 'Pattern', base: arr.length > 1 ? parseColorSpace(ip, arr[1]) : null, obj: o };
    case 'CIEBasedABC':
    case 'CIEBasedDEF':
      ip.warn('a CIE-based colour space was drawn as RGB');
      return { fam: 'CIE', n: 3, approx: RGB, obj: o };
    case 'CIEBasedA':
      ip.warn('a CIE-based colour space was drawn as gray');
      return { fam: 'CIE', n: 1, approx: GRAY, obj: o };
    case 'CIEBasedDEFG':
      ip.warn('a CIE-based colour space was drawn as CMYK');
      return { fam: 'CIE', n: 4, approx: CMYK, obj: o };
    case 'ICCBased': {
      const d = arr[1];
      const n = d && d.t === 'dict' ? ip.dictGet(d, 'N') : undefined;
      const nn = n && n.t === 'int' ? n.v : 3;
      return nn === 1 ? GRAY : nn === 4 ? CMYK : RGB;
    }
    default:
      throw new PSError('undefined', `colour space ${fam}`);
  }
}

/** The /All separation paints every colorant: a tint t is gray 1 - t. */
function allTint(): PSObject {
  return {
    t: 'op',
    name: 'alltint',
    fn: (ip: Interp) => {
      const t = ip.popNum();
      ip.push(real(1 - t));
    },
  };
}

/** The colour space as an object for currentcolorspace. */
function colorSpaceObject(ip: Interp, cs: ColorSpace): PSObject {
  switch (cs.fam) {
    case 'DeviceGray':
    case 'DeviceRGB':
    case 'DeviceCMYK':
      return ip.newArray([litName(cs.fam)]);
    case 'Indexed':
      return ip.newArray([litName('Indexed'), colorSpaceObject(ip, cs.base), int(cs.hival), cs.lookup ? ip.newString(cs.lookup.slice()) : (cs.proc as PSObject)]);
    default:
      return cs.obj;
  }
}

function setSpace(g: Graphics, cs: ColorSpace, comps?: number[]): void {
  g.gs.cs = cs;
  g.gs.comps = comps ?? initialComps(cs);
  g.gs.pattern = null;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function hsbToRgb(h: number, s: number, b: number): [number, number, number] {
  h = ((h % 1) + 1) % 1;
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = b * (1 - s);
  const q = b * (1 - s * f);
  const t = b * (1 - s * (1 - f));
  switch (i % 6) {
    case 0:
      return [b, t, p];
    case 1:
      return [q, b, p];
    case 2:
      return [p, b, t];
    case 3:
      return [p, q, b];
    case 4:
      return [t, p, b];
    default:
      return [b, p, q];
  }
}

function rgbToHsb(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  return [h, max === 0 ? 0 : d / max, max];
}

function currentRgb(g: Graphics): [number, number, number] {
  const c = g.deviceColor(g.gs.cs, g.gs.comps);
  if (c.space === 'gray') return [c.v[0], c.v[0], c.v[0]];
  if (c.space === 'rgb') return c.v;
  const [cy, m, y, k] = c.v;
  return [1 - Math.min(1, cy + k), 1 - Math.min(1, m + k), 1 - Math.min(1, y + k)];
}

/** rectfill/rectstroke/rectclip operands: x y w h, or an array or string of numbers. Returns the rectangles. */
function popRects(ip: Interp): number[][] {
  const top = ip.peek();
  if (isNumber(top)) {
    const [x, y, w, h] = ip.popNums(4);
    return [[x, y, w, h]];
  }
  const o = ip.pop();
  let vals: number[];
  if (o.t === 'array') vals = numbers(o);
  else if (o.t === 'string') throw new PSError('unsupported', 'encoded number strings for rectangle operators');
  else throw new PSError('typecheck', 'rectangles');
  const out: number[][] = [];
  for (let i = 0; i + 3 < vals.length; i += 4) out.push(vals.slice(i, i + 4));
  return out;
}

function userRectPath(g: Graphics, rects: number[][]): void {
  g.newPath();
  for (const [x, y, w, h] of rects) {
    // PLRM: rectangles are drawn counterclockwise when w and h are positive.
    g.moveTo(x, y);
    g.lineTo(x + w, y);
    g.lineTo(x + w, y + h);
    g.lineTo(x, y + h);
    g.closePath();
  }
}

export function graphicsOperators(): Ops {
  return {
    // Graphics state
    gsave: (ip) => gfx(ip).gsave(),
    grestore: (ip) => gfx(ip).grestore(),
    grestoreall: (ip) => gfx(ip).grestoreAll(),
    initgraphics: (ip) => {
      const g = gfx(ip);
      const clip = g.gs.clip;
      g.gs = { ...cloneState(g.gs), ctm: IDENTITY, path: [], cp: null, start: null, clip, lineWidth: 1, lineCap: 0, lineJoin: 0, miterLimit: 10, dash: [], dashPhase: 0 };
      g.initClip();
      setSpace(g, GRAY);
    },
    gstate: (ip) => ip.push({ t: 'gstate', g: cloneState(gfx(ip).gs) }),
    currentgstate: (ip) => {
      const o = ip.pop();
      if (o.t !== 'gstate') throw new PSError('typecheck', 'currentgstate');
      o.g = cloneState(gfx(ip).gs);
      ip.push(o);
    },
    setgstate: (ip) => {
      const o = ip.pop();
      if (o.t !== 'gstate') throw new PSError('typecheck', 'setgstate');
      gfx(ip).gs = cloneState(o.g as ReturnType<typeof cloneState>);
    },
    setlinewidth: (ip) => {
      const w = Math.abs(ip.popNum());
      if (!Number.isFinite(w)) throw new PSError('undefinedresult', 'a line width out of range');
      gfx(ip).gs.lineWidth = w;
    },
    currentlinewidth: (ip) => ip.push(real(gfx(ip).gs.lineWidth)),
    setlinecap: (ip) => {
      const v = ip.popInt();
      if (v < 0 || v > 2) throw new PSError('rangecheck', 'line cap');
      gfx(ip).gs.lineCap = v as 0 | 1 | 2;
    },
    currentlinecap: (ip) => ip.push(int(gfx(ip).gs.lineCap)),
    setlinejoin: (ip) => {
      const v = ip.popInt();
      if (v < 0 || v > 2) throw new PSError('rangecheck', 'line join');
      gfx(ip).gs.lineJoin = v as 0 | 1 | 2;
    },
    currentlinejoin: (ip) => ip.push(int(gfx(ip).gs.lineJoin)),
    setmiterlimit: (ip) => {
      const v = ip.popNum();
      if (v < 1) throw new PSError('rangecheck', 'miter limit below 1');
      gfx(ip).gs.miterLimit = v;
    },
    currentmiterlimit: (ip) => ip.push(real(gfx(ip).gs.miterLimit)),
    setdash: (ip) => {
      const phase = ip.popNum();
      const a = ip.popArray();
      const d = numbers(a);
      if (d.some((v) => v < 0)) throw new PSError('rangecheck', 'negative dash length');
      const g = gfx(ip);
      // All zeros: solid (PLRM: an all-zero array is an error on some devices; drawing solid is kinder).
      g.gs.dash = d.every((v) => v === 0) ? [] : d;
      g.gs.dashPhase = phase;
    },
    currentdash: (ip) => {
      const g = gfx(ip);
      ip.push(ip.newArray(g.gs.dash.map((v) => real(v))));
      ip.push(real(g.gs.dashPhase));
    },
    setflat: (ip) => {
      gfx(ip).gs.flat = Math.max(0.2, Math.min(100, ip.popNum()));
    },
    currentflat: (ip) => ip.push(real(gfx(ip).gs.flat)),
    setstrokeadjust: (ip) => {
      gfx(ip).gs.strokeAdjust = ip.popBool();
    },
    currentstrokeadjust: (ip) => ip.push(gfx(ip).gs.strokeAdjust ? TRUE : FALSE),
    setoverprint: (ip) => void ip.popBool(),
    currentoverprint: (ip) => ip.push(FALSE),
    setsmoothness: (ip) => void ip.popNum(),
    currentsmoothness: (ip) => ip.push(real(0.02)),
    sethalftone: (ip) => void ip.popDict(),
    currenthalftone: (ip) => {
      // A plain screen, as a device with no halftone of interest would report it.
      const d = ip.newDict(4);
      ip.dictPut(d, 'HalftoneType', int(1));
      ip.dictPut(d, 'Frequency', real(60));
      ip.dictPut(d, 'Angle', real(45));
      ip.dictPut(d, 'SpotFunction', ip.newArray([], true));
      ip.push(d);
    },
    setscreen: (ip) => {
      ip.pop();
      ip.popNums(2);
    },
    currentscreen: (ip) => {
      ip.push(real(60));
      ip.push(real(45));
      ip.push(ip.newArray([], true));
    },
    setcolorscreen: (ip) => {
      for (let i = 0; i < 12; i++) ip.pop();
    },
    settransfer: (ip) => void ip.pop(),
    currenttransfer: (ip) => ip.push(ip.newArray([], true)),
    setcolortransfer: (ip) => {
      for (let i = 0; i < 4; i++) ip.pop();
    },
    currentcolortransfer: (ip) => {
      for (let i = 0; i < 4; i++) ip.push(ip.newArray([], true));
    },
    setblackgeneration: (ip) => void ip.pop(),
    currentblackgeneration: (ip) => ip.push(ip.newArray([], true)),
    setundercolorremoval: (ip) => void ip.pop(),
    currentundercolorremoval: (ip) => ip.push(ip.newArray([], true)),
    setcolorrendering: (ip) => void ip.popDict(),
    currentcolorrendering: (ip) => ip.push(ip.newDict(4)),

    // Transparency extensions some producers write (guarded by `where`): constant opacity only.
    '.setopacityalpha': (ip) => {
      const a = clamp01(ip.popNum());
      gfx(ip).gs.alpha = a;
      gfx(ip).gs.strokeAlpha = a;
    },
    '.setfillconstantalpha': (ip) => {
      gfx(ip).gs.alpha = clamp01(ip.popNum());
    },
    '.setstrokeconstantalpha': (ip) => {
      gfx(ip).gs.strokeAlpha = clamp01(ip.popNum());
    },
    '.currentopacityalpha': (ip) => ip.push(real(gfx(ip).gs.alpha)),
    '.currentfillconstantalpha': (ip) => ip.push(real(gfx(ip).gs.alpha)),
    '.currentstrokeconstantalpha': (ip) => ip.push(real(gfx(ip).gs.strokeAlpha)),
    '.setshapealpha': (ip) => void ip.popNum(),
    '.setblendmode': (ip) => {
      const m = ip.popName();
      if (m !== 'Normal' && m !== 'Compatible') ip.warn(`the blend mode ${m} was drawn as Normal`);
    },

    // Forms (PLRM 4.7): the PaintProc under the form's Matrix, clipped to its BBox.
    execform: (ip) => {
      const d = ip.popDict();
      const g = gfx(ip);
      const proc = ip.dictGet(d, 'PaintProc');
      if (!proc) throw new PSError('undefined', 'a form needs /PaintProc');
      const mObj = ip.dictGet(d, 'Matrix');
      const bbObj = ip.dictGet(d, 'BBox');
      g.gsave();
      try {
        if (mObj) setCtm(g, mul(numbers(mObj, 6) as Matrix, g.gs.ctm));
        if (bbObj) {
          const [x0, y0, x1, y1] = numbers(bbObj, 4);
          g.newPath();
          userRectPath(g, [[x0, y0, x1 - x0, y1 - y0]]);
          g.clip('nonzero');
        }
        g.newPath();
        ip.push(d);
        ip.runNested(proc);
      } finally {
        g.grestore();
      }
    },

    // Matrices and coordinates
    matrix: (ip) => ip.push(ip.newArray(IDENTITY.map((v) => real(v)))),
    initmatrix: (ip) => {
      gfx(ip).gs.ctm = IDENTITY;
    },
    identmatrix: (ip) => {
      const a = ip.popArray();
      writeMatrix(ip, a, IDENTITY);
      ip.push(a);
    },
    defaultmatrix: (ip) => {
      const a = ip.popArray();
      writeMatrix(ip, a, IDENTITY);
      ip.push(a);
    },
    currentmatrix: (ip) => {
      const a = ip.popArray();
      writeMatrix(ip, a, gfx(ip).gs.ctm);
      ip.push(a);
    },
    setmatrix: (ip) => {
      setCtm(gfx(ip), popMatrix(ip).m);
    },
    translate: (ip) => {
      if (isMatrix(ip.peek())) {
        const { arr } = popMatrix(ip);
        const [tx, ty] = ip.popNums(2);
        writeMatrix(ip, arr, translate(tx, ty));
        ip.push(arr);
        return;
      }
      const [tx, ty] = ip.popNums(2);
      const g = gfx(ip);
      setCtm(g, mul(translate(tx, ty), g.gs.ctm));
    },
    scale: (ip) => {
      if (isMatrix(ip.peek())) {
        const { arr } = popMatrix(ip);
        const [sx, sy] = ip.popNums(2);
        writeMatrix(ip, arr, scale(sx, sy));
        ip.push(arr);
        return;
      }
      const [sx, sy] = ip.popNums(2);
      const g = gfx(ip);
      setCtm(g, mul(scale(sx, sy), g.gs.ctm));
    },
    rotate: (ip) => {
      if (isMatrix(ip.peek())) {
        const { arr } = popMatrix(ip);
        const a = ip.popNum();
        writeMatrix(ip, arr, rotate(a, cosDeg, sinDeg));
        ip.push(arr);
        return;
      }
      const a = ip.popNum();
      const g = gfx(ip);
      setCtm(g, mul(rotate(a, cosDeg, sinDeg), g.gs.ctm));
    },
    concat: (ip) => {
      const { m } = popMatrix(ip);
      const g = gfx(ip);
      setCtm(g, mul(m, g.gs.ctm));
    },
    concatmatrix: (ip) => {
      const r = ip.popArray();
      const { m: m2 } = popMatrix(ip);
      const { m: m1 } = popMatrix(ip);
      writeMatrix(ip, r, mul(m1, m2));
      ip.push(r);
    },
    invertmatrix: (ip) => {
      const r = ip.popArray();
      const { m } = popMatrix(ip);
      const inv = invert(m);
      if (!inv) throw new PSError('undefinedresult', 'the matrix cannot be inverted');
      writeMatrix(ip, r, inv);
      ip.push(r);
    },
    transform: (ip) => {
      const m = isMatrix(ip.peek()) ? popMatrix(ip).m : gfx(ip).gs.ctm;
      const [x, y] = ip.popNums(2);
      pushPoint(ip, apply(m, x, y));
    },
    dtransform: (ip) => {
      const m = isMatrix(ip.peek()) ? popMatrix(ip).m : gfx(ip).gs.ctm;
      const [x, y] = ip.popNums(2);
      pushPoint(ip, applyDelta(m, x, y));
    },
    itransform: (ip) => {
      const m = isMatrix(ip.peek()) ? popMatrix(ip).m : gfx(ip).gs.ctm;
      const [x, y] = ip.popNums(2);
      const inv = invert(m);
      if (!inv) throw new PSError('undefinedresult', 'the matrix cannot be inverted');
      pushPoint(ip, apply(inv, x, y));
    },
    idtransform: (ip) => {
      const m = isMatrix(ip.peek()) ? popMatrix(ip).m : gfx(ip).gs.ctm;
      const [x, y] = ip.popNums(2);
      const inv = invert(m);
      if (!inv) throw new PSError('undefinedresult', 'the matrix cannot be inverted');
      pushPoint(ip, applyDelta(inv, x, y));
    },

    // Path construction
    newpath: (ip) => gfx(ip).newPath(),
    currentpoint: (ip) => pushPoint(ip, gfx(ip).currentPoint()),
    moveto: (ip) => {
      const [x, y] = ip.popNums(2);
      gfx(ip).moveTo(x, y);
    },
    rmoveto: (ip) => {
      const [dx, dy] = ip.popNums(2);
      const g = gfx(ip);
      const [x, y] = g.relative(dx, dy);
      g.moveToDevice(x, y);
    },
    lineto: (ip) => {
      const [x, y] = ip.popNums(2);
      gfx(ip).lineTo(x, y);
    },
    rlineto: (ip) => {
      const [dx, dy] = ip.popNums(2);
      const g = gfx(ip);
      const [x, y] = g.relative(dx, dy);
      g.lineToDevice(x, y);
    },
    curveto: (ip) => {
      const v = ip.popNums(6);
      gfx(ip).curveTo(v[0], v[1], v[2], v[3], v[4], v[5]);
    },
    rcurveto: (ip) => {
      const v = ip.popNums(6);
      const g = gfx(ip);
      const a = g.relative(v[0], v[1]);
      const b = g.relative(v[2], v[3]);
      const c = g.relative(v[4], v[5]);
      g.curveToDevice(a[0], a[1], b[0], b[1], c[0], c[1]);
    },
    arc: (ip) => {
      const [x, y, r, a1, a2] = ip.popNums(5);
      gfx(ip).arc(x, y, r, a1, a2, true);
    },
    arcn: (ip) => {
      const [x, y, r, a1, a2] = ip.popNums(5);
      gfx(ip).arc(x, y, r, a1, a2, false);
    },
    arct: (ip) => {
      const [x1, y1, x2, y2, r] = ip.popNums(5);
      gfx(ip).arcTo(x1, y1, x2, y2, r);
    },
    arcto: (ip) => {
      const [x1, y1, x2, y2, r] = ip.popNums(5);
      for (const v of gfx(ip).arcTo(x1, y1, x2, y2, r)) ip.push(real(v));
    },
    closepath: (ip) => gfx(ip).closePath(),
    flattenpath: (ip) => gfx(ip).flatten(),
    reversepath: (ip) => gfx(ip).reverse(),
    strokepath: (ip) => {
      ip.warn('strokepath was approximated by the path itself');
    },
    clippath: (ip) => gfx(ip).clipPath(),
    pathbbox: (ip) => {
      for (const v of gfx(ip).pathBBox()) ip.push(real(v));
    },
    pathforall: (ip) => {
      const close = ip.pop();
      const curve = ip.pop();
      const line = ip.pop();
      const move = ip.pop();
      const g = gfx(ip);
      const inv = invert(g.gs.ctm);
      if (!inv) throw new PSError('undefinedresult');
      const path = g.gs.path.slice();
      let i = 0;
      ip.pushLoop('pathforall', (ip2) => {
        if (i >= path.length) return false;
        const s = path[i++];
        const pt = (x: number, y: number): void => {
          const [ux, uy] = apply(inv, x, y);
          ip2.push(real(ux));
          ip2.push(real(uy));
        };
        if (s.op === 'M') {
          pt(s.x, s.y);
          ip2.execObj(move);
        } else if (s.op === 'L') {
          pt(s.x, s.y);
          ip2.execObj(line);
        } else if (s.op === 'C') {
          pt(s.x1, s.y1);
          pt(s.x2, s.y2);
          pt(s.x, s.y);
          ip2.execObj(curve);
        } else ip2.execObj(close);
        return true;
      });
    },
    initclip: (ip) => gfx(ip).initClip(),
    clipsave: (ip) => {
      const g = gfx(ip);
      if (g.gs.clipSaves.length >= 1000) throw new PSError('limitcheck', 'clipsave nested too deeply');
      g.gs.clipSaves = [...g.gs.clipSaves, g.gs.clip];
    },
    cliprestore: (ip) => {
      const g = gfx(ip);
      const saves = g.gs.clipSaves;
      if (saves.length === 0) return;
      g.gs.clip = saves[saves.length - 1];
      g.gs.clipSaves = saves.slice(0, -1);
    },
    clip: (ip) => gfx(ip).clip('nonzero'),
    eoclip: (ip) => gfx(ip).clip('evenodd'),
    rectclip: (ip) => {
      const g = gfx(ip);
      userRectPath(g, popRects(ip));
      g.clip('nonzero');
      g.newPath();
    },
    setbbox: (ip) => void ip.popNums(4),
    ucache: () => undefined,

    // Painting
    fill: (ip) => gfx(ip).fill('nonzero'),
    eofill: (ip) => gfx(ip).fill('evenodd'),
    stroke: (ip) => gfx(ip).stroke(),
    rectfill: (ip) => {
      const g = gfx(ip);
      const rects = popRects(ip);
      const saved = { path: g.gs.path, cp: g.gs.cp, start: g.gs.start };
      userRectPath(g, rects);
      g.fill('nonzero');
      g.gs.path = saved.path;
      g.gs.cp = saved.cp;
      g.gs.start = saved.start;
    },
    rectstroke: (ip) => {
      const g = gfx(ip);
      let m: Matrix | null = null;
      // A 6-number array on top is a matrix (a rectangle array has a multiple of 4 numbers).
      if (isMatrix(ip.peek()) && ip.sp >= 2) m = popMatrix(ip).m;
      const rects = popRects(ip);
      const saved = { path: g.gs.path, cp: g.gs.cp, start: g.gs.start, ctm: g.gs.ctm };
      userRectPath(g, rects);
      if (m) setCtm(g, mul(m, g.gs.ctm));
      g.stroke();
      g.gs.ctm = saved.ctm;
      g.gs.path = saved.path;
      g.gs.cp = saved.cp;
      g.gs.start = saved.start;
    },
    erasepage: (ip) => ip.warn('erasepage was ignored'),
    // The first page ends the figure: TeX includes the first page of a converted file, and a later page would be
    // drawn over it here (a .ps file may have many).
    showpage: () => {
      throw new QuitSignal();
    },
    copypage: () => undefined,
    nulldevice: (ip) => {
      // Drawing stops until the graphics state that had the real device is restored.
      gfx(ip).gs.nullDevice = true;
    },
    setpagedevice: (ip) => void ip.popDict(),
    currentpagedevice: (ip) => {
      const d = ip.newDict(8);
      const b = gfx(ip).pageBox;
      ip.dictPut(d, 'PageSize', ip.newArray([real(b[2] - b[0]), real(b[3] - b[1])]));
      ip.dictPut(d, 'HWResolution', ip.newArray([real(72), real(72)]));
      ip.push(d);
    },
    banddevice: (ip) => void ip.popNums(4),
    framedevice: (ip) => void ip.popNums(4),
    renderbands: (ip) => void ip.pop(),

    // Colour
    setgray: (ip) => setSpace(gfx(ip), GRAY, [ip.popNum()]),
    currentgray: (ip) => {
      const [r, g, b] = currentRgb(gfx(ip));
      ip.push(real(0.3 * r + 0.59 * g + 0.11 * b));
    },
    setrgbcolor: (ip) => setSpace(gfx(ip), RGB, ip.popNums(3)),
    currentrgbcolor: (ip) => {
      for (const v of currentRgb(gfx(ip))) ip.push(real(v));
    },
    sethsbcolor: (ip) => {
      const [h, s, b] = ip.popNums(3);
      setSpace(gfx(ip), RGB, hsbToRgb(h, s, b));
    },
    currenthsbcolor: (ip) => {
      const [r, g, b] = currentRgb(gfx(ip));
      for (const v of rgbToHsb(r, g, b)) ip.push(real(v));
    },
    setcmykcolor: (ip) => setSpace(gfx(ip), CMYK, ip.popNums(4)),
    currentcmykcolor: (ip) => {
      const g = gfx(ip);
      const c = g.deviceColor(g.gs.cs, g.gs.comps);
      if (c.space === 'cmyk') for (const v of c.v) ip.push(real(v));
      else {
        const [r, gg, b] = currentRgb(g);
        const k = 1 - Math.max(r, gg, b);
        const d = 1 - k || 1;
        for (const v of [(1 - r - k) / d, (1 - gg - k) / d, (1 - b - k) / d, k]) ip.push(real(v));
      }
    },
    setcolorspace: (ip) => setSpace(gfx(ip), parseColorSpace(ip, ip.pop())),
    currentcolorspace: (ip) => {
      const o = colorSpaceObject(ip, gfx(ip).gs.cs);
      ip.push(o.t === 'array' ? o : ip.newArray([o]));
    },
    setcolor: (ip) => {
      const g = gfx(ip);
      const cs = g.gs.cs;
      if (cs.fam === 'Pattern') {
        const n = cs.base ? components(cs.base) : 0;
        const p = ip.popDict();
        const comps = ip.popNums(n);
        g.gs.pattern = p;
        g.gs.comps = comps;
        return;
      }
      g.gs.comps = ip.popNums(components(cs));
    },
    currentcolor: (ip) => {
      const g = gfx(ip);
      for (const v of g.gs.comps) ip.push(real(v));
      if (g.gs.cs.fam === 'Pattern' && g.gs.pattern) ip.push(g.gs.pattern);
    },
    setpattern: (ip) => {
      const g = gfx(ip);
      const p = ip.popDict();
      const pt = ip.dictGet(p, 'PaintType');
      if (pt && pt.t === 'int' && pt.v === 2) {
        // Uncoloured: the components come first, in the current space.
        const base = g.gs.cs.fam === 'Pattern' ? g.gs.cs.base : g.gs.cs;
        const comps = base ? ip.popNums(components(base)) : [];
        g.gs.cs = { fam: 'Pattern', base, obj: ip.newArray([litName('Pattern')]) };
        g.gs.comps = comps;
      } else {
        g.gs.cs = { fam: 'Pattern', base: null, obj: ip.newArray([litName('Pattern')]) };
        g.gs.comps = [];
      }
      g.gs.pattern = p;
    },
  };
}

export { arrayGet };
