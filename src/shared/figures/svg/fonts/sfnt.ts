// An OpenType and TrueType font reader (OpenType specification 1.9): the table directory (and the first font of a
// collection), cmap formats 0, 4, 6 and 12, head, hhea, hmtx, maxp, name and OS/2, TrueType outlines (glyf and
// loca, composite glyphs included) and CFF outlines (Type 2 charstrings with local and global subroutines, flex,
// hint masks and CID-keyed fonts). Hints and instructions are ignored; CFF2 (variable) fonts are refused.

import type { Matrix, Segment } from '../../displayList';
import { FontError, weightFromName, type FontGlyph, type OutlineFont } from './font';

export function isSfnt(b: Uint8Array): boolean {
  if (b.length < 12) return false;
  const tag = String.fromCharCode(b[0], b[1], b[2], b[3]);
  return tag === 'OTTO' || tag === 'true' || tag === 'ttcf' || (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0);
}

class Reader {
  readonly dv: DataView;
  constructor(readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8(o: number): number {
    return this.dv.getUint8(o);
  }
  u16(o: number): number {
    return this.dv.getUint16(o);
  }
  i16(o: number): number {
    return this.dv.getInt16(o);
  }
  u32(o: number): number {
    return this.dv.getUint32(o);
  }
  i32(o: number): number {
    return this.dv.getInt32(o);
  }
  f2dot14(o: number): number {
    return this.dv.getInt16(o) / 16384;
  }
  tag(o: number): string {
    return String.fromCharCode(this.u8(o), this.u8(o + 1), this.u8(o + 2), this.u8(o + 3));
  }
}

interface Table {
  offset: number;
  length: number;
}

export function readSfnt(file: Uint8Array): OutlineFont {
  try {
    return read(file);
  } catch (e) {
    if (e instanceof FontError) throw e;
    throw new FontError(`the font file is damaged (${e instanceof Error ? e.message : String(e)})`);
  }
}

function read(file: Uint8Array): OutlineFont {
  const r = new Reader(file);
  let base = 0;
  if (r.tag(0) === 'ttcf') base = r.u32(12);
  const numTables = r.u16(base + 4);
  const tables = new Map<string, Table>();
  for (let i = 0; i < numTables; i++) {
    const rec = base + 12 + i * 16;
    const t = { offset: r.u32(rec + 8), length: r.u32(rec + 12) };
    if (t.offset + t.length > file.length) throw new FontError('a font table lies outside the file');
    tables.set(r.tag(rec), t);
  }
  const need = (tag: string): Table => {
    const t = tables.get(tag);
    if (!t) throw new FontError(`the font has no ${tag.trim()} table`);
    return t;
  };
  const head = need('head');
  const unitsPerEm = r.u16(head.offset + 18) || 1000;
  const macStyle = r.u16(head.offset + 44);
  const locFormat = r.i16(head.offset + 50);
  const numGlyphs = r.u16(need('maxp').offset + 4);
  const numHMetrics = r.u16(need('hhea').offset + 34);
  const hmtx = need('hmtx');
  const advance = (gid: number): number => {
    const i = Math.min(gid, numHMetrics - 1);
    if (i < 0) return 0;
    return r.u16(hmtx.offset + i * 4);
  };
  const names = readNames(r, tables.get('name'));
  let weight = macStyle & 1 ? 700 : 400;
  let italic = (macStyle & 2) !== 0;
  const os2 = tables.get('OS/2');
  if (os2 && os2.length >= 64) {
    weight = r.u16(os2.offset + 4) || weight;
    italic = italic || (r.u16(os2.offset + 62) & 1) !== 0;
  } else if (names.subfamily) weight = weightFromName(names.subfamily);
  if (/italic|oblique/i.test(names.subfamily)) italic = true;
  const cmap = readCmap(r, need('cmap'));

  let outline: (gid: number) => Segment[] | undefined;
  if (tables.has('glyf')) outline = glyfOutlines(r, need('glyf'), need('loca'), locFormat, numGlyphs);
  else if (tables.has('CFF ')) outline = cffOutlines(r, need('CFF '));
  else if (tables.has('CFF2')) throw new FontError('variable CFF2 fonts are not supported');
  else throw new FontError('the font has no outlines (no glyf or CFF table)');

  const cache = new Map<number, FontGlyph | null>();
  return {
    family: names.family,
    fullName: names.full,
    postscriptName: names.postscript,
    weight,
    italic,
    unitsPerEm,
    glyph(cp: number): FontGlyph | undefined {
      const gid = cmap(cp);
      if (!gid || gid >= numGlyphs) return undefined;
      const hit = cache.get(gid);
      if (hit !== undefined) return hit ?? undefined;
      const path = outline(gid);
      const g = path ? { path, advance: advance(gid) } : undefined;
      cache.set(gid, g ?? null);
      return g;
    },
  };
}

function readNames(r: Reader, t: Table | undefined): { family: string; subfamily: string; full: string; postscript: string } {
  const out = { family: '', subfamily: '', full: '', postscript: '' };
  if (!t) return out;
  const count = r.u16(t.offset + 2);
  const strings = t.offset + r.u16(t.offset + 4);
  const found = new Map<number, { score: number; value: string }>();
  for (let i = 0; i < count; i++) {
    const rec = t.offset + 6 + i * 12;
    const platform = r.u16(rec);
    const encoding = r.u16(rec + 2);
    const lang = r.u16(rec + 4);
    const id = r.u16(rec + 6);
    const len = r.u16(rec + 8);
    const off = strings + r.u16(rec + 10);
    if (![1, 2, 4, 6, 16, 17].includes(id) || off + len > r.b.length) continue;
    let value = '';
    let score: number;
    if (platform === 3 || platform === 0) {
      for (let k = 0; k + 1 < len; k += 2) value += String.fromCharCode(r.u16(off + k));
      score = platform === 3 && lang === 0x409 ? 3 : 2;
    } else if (platform === 1 && encoding === 0) {
      for (let k = 0; k < len; k++) value += String.fromCharCode(r.u8(off + k));
      score = 1;
    } else continue;
    const prev = found.get(id);
    if (!prev || prev.score < score) found.set(id, { score, value });
  }
  const get = (id: number): string => found.get(id)?.value ?? '';
  out.family = get(16) || get(1);
  out.subfamily = get(17) || get(2);
  out.full = get(4);
  out.postscript = get(6);
  return out;
}

function readCmap(r: Reader, t: Table): (cp: number) => number {
  const n = r.u16(t.offset + 2);
  let best: { off: number; score: number } | undefined;
  for (let i = 0; i < n; i++) {
    const rec = t.offset + 4 + i * 8;
    const platform = r.u16(rec);
    const enc = r.u16(rec + 2);
    const off = t.offset + r.u32(rec + 4);
    const format = r.u16(off);
    let score = 0;
    if (platform === 3 && enc === 10 && format === 12) score = 6;
    else if (platform === 0 && format === 12) score = 5;
    else if (platform === 3 && enc === 1) score = 4;
    else if (platform === 0) score = 3;
    else if (platform === 3 && enc === 0) score = 2;
    else if (platform === 1 && enc === 0) score = 1;
    if (score && (!best || score > best.score)) best = { off, score };
  }
  if (!best) throw new FontError('the font has no usable cmap');
  const off = best.off;
  const symbol = best.score === 2;
  const format = r.u16(off);
  let lookup: (cp: number) => number;
  if (format === 4) {
    const segX2 = r.u16(off + 6);
    const ends = off + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    lookup = (cp: number): number => {
      if (cp > 0xffff) return 0;
      let lo = 0;
      let hi = segX2 / 2 - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const end = r.u16(ends + mid * 2);
        if (cp > end) lo = mid + 1;
        else {
          const start = r.u16(starts + mid * 2);
          if (cp < start) hi = mid - 1;
          else {
            const delta = r.u16(deltas + mid * 2);
            const ro = r.u16(ranges + mid * 2);
            if (!ro) return (cp + delta) & 0xffff;
            const at = ranges + mid * 2 + ro + (cp - start) * 2;
            if (at + 2 > r.b.length) return 0;
            const g = r.u16(at);
            return g ? (g + delta) & 0xffff : 0;
          }
        }
      }
      return 0;
    };
  } else if (format === 12) {
    const groups = r.u32(off + 12);
    lookup = (cp: number): number => {
      let lo = 0;
      let hi = groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = off + 16 + mid * 12;
        const start = r.u32(g);
        const end = r.u32(g + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return r.u32(g + 8) + (cp - start);
      }
      return 0;
    };
  } else if (format === 6) {
    const first = r.u16(off + 6);
    const count = r.u16(off + 8);
    lookup = (cp: number): number => (cp >= first && cp < first + count ? r.u16(off + 10 + (cp - first) * 2) : 0);
  } else if (format === 0) {
    lookup = (cp: number): number => (cp < 256 ? r.u8(off + 6 + cp) : 0);
  } else throw new FontError(`cmap format ${format} is not supported`);
  // A symbol font maps its characters at U+F000 + code.
  return symbol ? (cp: number): number => lookup(cp) || (cp < 256 ? lookup(0xf000 + cp) : 0) : lookup;
}

// ---- TrueType outlines -----------------------------------------------------------------------------------------

function glyfOutlines(r: Reader, glyf: Table, loca: Table, locFormat: number, numGlyphs: number): (gid: number) => Segment[] | undefined {
  const where = (gid: number): [number, number] => {
    if (locFormat === 0) return [r.u16(loca.offset + gid * 2) * 2, r.u16(loca.offset + gid * 2 + 2) * 2];
    return [r.u32(loca.offset + gid * 4), r.u32(loca.offset + gid * 4 + 4)];
  };
  // Work for one glyph, counted across composite levels: components and points (a composite of 100 parts on
  // each of 8 levels would otherwise mean 100^8 outlines).
  let parts = 0;
  let points = 0;
  const glyph = (gid: number, depth: number, out: Segment[], m: Matrix): void => {
    if (depth > 8 || gid >= numGlyphs) return;
    if (++parts > 1000) throw new FontError('a composite glyph has more than 1000 parts');
    const [start, end] = where(gid);
    if (end <= start) return; // empty: a space
    const o = glyf.offset + start;
    if (start + 10 > glyf.length) throw new FontError('a glyph lies outside the glyf table');
    const contours = r.i16(o);
    if (contours >= 0) simple(o, contours, out, m);
    else composite(o + 10, depth, out, m);
  };
  const simple = (o: number, nContours: number, out: Segment[], m: Matrix): void => {
    const endPts: number[] = [];
    for (let i = 0; i < nContours; i++) endPts.push(r.u16(o + 10 + i * 2));
    const nPts = nContours ? endPts[nContours - 1] + 1 : 0;
    points += nPts;
    if (nPts > 65535 || points > 200_000) throw new FontError('a glyph has too many points');
    let p = o + 10 + nContours * 2;
    const insLen = r.u16(p);
    p += 2 + insLen;
    const flags = new Uint8Array(nPts);
    for (let i = 0; i < nPts; ) {
      const f = r.u8(p++);
      flags[i++] = f;
      if (f & 8) {
        let rep = r.u8(p++);
        while (rep-- > 0 && i < nPts) flags[i++] = f;
      }
    }
    const xs = new Float64Array(nPts);
    const ys = new Float64Array(nPts);
    let v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 2) {
        const d = r.u8(p++);
        v += f & 16 ? d : -d;
      } else if (!(f & 16)) {
        v += r.i16(p);
        p += 2;
      }
      xs[i] = v;
    }
    v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 4) {
        const d = r.u8(p++);
        v += f & 32 ? d : -d;
      } else if (!(f & 32)) {
        v += r.i16(p);
        p += 2;
      }
      ys[i] = v;
    }
    let first = 0;
    for (const last of endPts) {
      contour(first, last, flags, xs, ys, out, m);
      first = last + 1;
    }
  };
  const composite = (p: number, depth: number, out: Segment[], m: Matrix): void => {
    for (;;) {
      const flags = r.u16(p);
      const gid = r.u16(p + 2);
      p += 4;
      let a1: number;
      let a2: number;
      if (flags & 1) {
        a1 = flags & 2 ? r.i16(p) : r.u16(p);
        a2 = flags & 2 ? r.i16(p + 2) : r.u16(p + 2);
        p += 4;
      } else {
        a1 = flags & 2 ? (r.u8(p) << 24) >> 24 : r.u8(p);
        a2 = flags & 2 ? (r.u8(p + 1) << 24) >> 24 : r.u8(p + 1);
        p += 2;
      }
      let a = 1;
      let b = 0;
      let c = 0;
      let d = 1;
      if (flags & 8) {
        a = d = r.f2dot14(p);
        p += 2;
      } else if (flags & 0x40) {
        a = r.f2dot14(p);
        d = r.f2dot14(p + 2);
        p += 4;
      } else if (flags & 0x80) {
        a = r.f2dot14(p);
        b = r.f2dot14(p + 2);
        c = r.f2dot14(p + 4);
        d = r.f2dot14(p + 6);
        p += 8;
      }
      // Offsets by matched points (args that are not x, y values) are not supported: placed at 0, 0.
      const e = flags & 2 ? a1 : 0;
      const f = flags & 2 ? a2 : 0;
      const local: Matrix = [a, b, c, d, e, f];
      glyph(gid, depth + 1, out, mul(local, m));
      if (!(flags & 0x20)) break;
    }
  };
  return (gid: number): Segment[] => {
    parts = 0;
    points = 0;
    const out: Segment[] = [];
    glyph(gid, 0, out, [1, 0, 0, 1, 0, 0]);
    return out;
  };
}

function mul(a: Matrix, b: Matrix): Matrix {
  return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
}

/** One TrueType contour of on- and off-curve points as M, L and cubic C segments. */
function contour(first: number, last: number, flags: Uint8Array, xs: Float64Array, ys: Float64Array, out: Segment[], m: Matrix): void {
  const n = last - first + 1;
  if (n <= 0) return;
  const pts: [number, number, boolean][] = [];
  for (let k = first; k <= last; k++) pts.push([m[0] * xs[k] + m[2] * ys[k] + m[4], m[1] * xs[k] + m[3] * ys[k] + m[5], (flags[k] & 1) !== 0]);
  // Start at an on-curve point; with none, at the midpoint of the first two (off-curve) points.
  const s = pts.findIndex((p) => p[2]);
  let start: [number, number];
  const seq: [number, number, boolean][] = [];
  if (s >= 0) {
    start = [pts[s][0], pts[s][1]];
    for (let k = 1; k < n; k++) seq.push(pts[(s + k) % n]);
  } else {
    start = [(pts[0][0] + pts[1 % n][0]) / 2, (pts[0][1] + pts[1 % n][1]) / 2];
    for (let k = 1; k <= n; k++) seq.push(pts[k % n]);
  }
  out.push({ op: 'M', x: start[0], y: start[1] });
  let cx = start[0];
  let cy = start[1];
  const quad = (qx: number, qy: number, x: number, y: number): void => {
    out.push({ op: 'C', x1: cx + (2 / 3) * (qx - cx), y1: cy + (2 / 3) * (qy - cy), x2: x + (2 / 3) * (qx - x), y2: y + (2 / 3) * (qy - y), x, y });
    cx = x;
    cy = y;
  };
  let off: [number, number] | undefined;
  for (const [x, y, on] of seq) {
    if (on) {
      if (off) quad(off[0], off[1], x, y);
      else if (x !== cx || y !== cy) {
        out.push({ op: 'L', x, y });
        cx = x;
        cy = y;
      }
      off = undefined;
    } else {
      if (off) quad(off[0], off[1], (off[0] + x) / 2, (off[1] + y) / 2);
      off = [x, y];
    }
  }
  if (off) quad(off[0], off[1], start[0], start[1]);
  out.push({ op: 'Z' });
}

// ---- CFF outlines ----------------------------------------------------------------------------------------------

interface Index {
  count: number;
  item(i: number): Uint8Array;
  end: number;
}

function readIndex(b: Uint8Array, pos: number): Index {
  const count = (b[pos] << 8) | b[pos + 1];
  if (!count) return { count: 0, item: () => new Uint8Array(0), end: pos + 2 };
  const offSize = b[pos + 2];
  if (offSize < 1 || offSize > 4) throw new FontError('a CFF INDEX has a bad offset size');
  const offAt = pos + 3;
  const off = (i: number): number => {
    let v = 0;
    for (let k = 0; k < offSize; k++) v = v * 256 + b[offAt + i * offSize + k];
    return v;
  };
  const dataStart = offAt + (count + 1) * offSize - 1;
  const end = dataStart + off(count);
  if (end > b.length) throw new FontError('a CFF INDEX lies outside the table');
  return {
    count,
    item: (i: number) => b.subarray(dataStart + off(i), dataStart + off(i + 1)),
    end,
  };
}

function readDict(d: Uint8Array): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let ops: number[] = [];
  let i = 0;
  while (i < d.length) {
    const v = d[i++];
    if (v <= 21) {
      const key = v === 12 ? 1200 + d[i++] : v;
      out.set(key, ops);
      ops = [];
    } else if (v === 28) {
      ops.push(((d[i] << 8) | d[i + 1]) << 16 >> 16);
      i += 2;
    } else if (v === 29) {
      ops.push((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]);
      i += 4;
    } else if (v === 30) {
      let s = '';
      const nib = '0123456789.EE?-';
      for (;;) {
        const b = d[i++];
        if (b === undefined) break;
        const hi = b >> 4;
        const lo = b & 15;
        if (hi === 15) break;
        s += hi === 12 ? 'E-' : nib[hi];
        if (lo === 15) break;
        s += lo === 12 ? 'E-' : nib[lo];
      }
      ops.push(parseFloat(s) || 0);
    } else if (v >= 32 && v <= 246) ops.push(v - 139);
    else if (v >= 247 && v <= 250) ops.push((v - 247) * 256 + d[i++] + 108);
    else if (v >= 251 && v <= 254) ops.push(-(v - 251) * 256 - d[i++] - 108);
  }
  return out;
}

function bias(n: number): number {
  return n < 1240 ? 107 : n < 33900 ? 1131 : 32768;
}

function cffOutlines(r: Reader, t: Table): (gid: number) => Segment[] | undefined {
  const b = r.b.subarray(t.offset, t.offset + t.length);
  const hdrSize = b[2];
  const names = readIndex(b, hdrSize);
  const tops = readIndex(b, names.end);
  const strings = readIndex(b, tops.end);
  const gsubrs = readIndex(b, strings.end);
  if (!tops.count) throw new FontError('the CFF table has no font');
  const top = readDict(tops.item(0));
  const csOff = top.get(17)?.[0];
  if (csOff === undefined) throw new FontError('the CFF font has no CharStrings');
  if ((top.get(1206)?.[0] ?? 2) !== 2) throw new FontError('the CFF font has Type 1 charstrings');
  const charStrings = readIndex(b, csOff);
  const privateSubrs = (dictBytes: [number, number] | undefined): Index | undefined => {
    if (!dictBytes) return undefined;
    const [size, off] = dictBytes;
    const priv = readDict(b.subarray(off, off + size));
    const s = priv.get(19)?.[0];
    return s !== undefined ? readIndex(b, off + s) : undefined;
  };
  const priv = top.get(18) as [number, number] | undefined;
  let subrsFor: (gid: number) => Index | undefined;
  if (top.has(1230)) {
    // CID-keyed: each glyph's private dictionary comes from FDSelect and FDArray.
    const fdArray = readIndex(b, top.get(1236)?.[0] ?? 0);
    const fdSelect = top.get(1237)?.[0] ?? 0;
    const fdSubrs: (Index | undefined)[] = [];
    for (let i = 0; i < fdArray.count; i++) fdSubrs.push(privateSubrs(readDict(fdArray.item(i)).get(18) as [number, number] | undefined));
    const format = b[fdSelect];
    const fdOf = (gid: number): number => {
      if (format === 0) return b[fdSelect + 1 + gid];
      if (format === 3) {
        const n = (b[fdSelect + 1] << 8) | b[fdSelect + 2];
        for (let i = 0; i < n; i++) {
          const at = fdSelect + 3 + i * 3;
          const first = (b[at] << 8) | b[at + 1];
          const next = (b[at + 3] << 8) | b[at + 4];
          if (gid >= first && gid < next) return b[at + 2];
        }
      }
      return 0;
    };
    subrsFor = (gid: number) => fdSubrs[fdOf(gid)];
  } else {
    const s = privateSubrs(priv);
    subrsFor = () => s;
  }
  return (gid: number): Segment[] | undefined => {
    if (gid >= charStrings.count) return undefined;
    return type2(charStrings.item(gid), gsubrs, subrsFor(gid));
  };
}

/** Runs a Type 2 charstring into a path. */
function type2(cs: Uint8Array, gsubrs: Index, lsubrs: Index | undefined): Segment[] {
  const path: Segment[] = [];
  const stack: number[] = [];
  let nStems = 0;
  let haveWidth = false;
  let x = 0;
  let y = 0;
  let open = false;
  let ended = false;
  let steps = 0;
  const transient: number[] = [];
  const moveTo = (nx: number, ny: number): void => {
    const last = path[path.length - 1];
    if (open && last?.op === 'M') path.pop(); // a moveto right after a moveto replaces it
    else if (open) path.push({ op: 'Z' });
    x = nx;
    y = ny;
    path.push({ op: 'M', x, y });
    open = true;
  };
  const lineTo = (nx: number, ny: number): void => {
    if (!open) moveTo(x, y);
    x = nx;
    y = ny;
    path.push({ op: 'L', x, y });
  };
  const curveTo = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
    if (!open) moveTo(x, y);
    x = x3;
    y = y3;
    path.push({ op: 'C', x1, y1, x2, y2, x: x3, y: y3 });
  };
  const stems = (): void => {
    if (!haveWidth && stack.length % 2) stack.shift();
    haveWidth = true;
    nStems += stack.length >> 1;
    stack.length = 0;
  };
  const run = (b: Uint8Array, depth: number): void => {
    if (depth > 10) throw new FontError('CFF subroutines nest too deep');
    let i = 0;
    while (i < b.length && !ended) {
      if (++steps > 200_000) throw new FontError('a CFF charstring runs too long');
      const v = b[i++];
      if (v >= 32 || v === 28) {
        if (v === 28) {
          if (i + 2 > b.length) throw new FontError('a CFF charstring ends inside a number');
          stack.push(((b[i] << 8) | b[i + 1]) << 16 >> 16);
          i += 2;
        } else if (v <= 246) stack.push(v - 139);
        else if (i >= b.length || (v === 255 && i + 4 > b.length)) throw new FontError('a CFF charstring ends inside a number');
        else if (v <= 250) stack.push((v - 247) * 256 + b[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - b[i++] - 108);
        else {
          stack.push(((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) / 65536);
          i += 4;
        }
        if (stack.length > 513) throw new FontError('the CFF charstring stack overflows');
        continue;
      }
      const s = stack;
      switch (v) {
        case 1:
        case 3:
        case 18:
        case 23:
          stems();
          break;
        case 19:
        case 20:
          stems();
          i += (nStems + 7) >> 3;
          break;
        case 21:
          if (!haveWidth && s.length > 2) s.shift();
          haveWidth = true;
          moveTo(x + (s[0] ?? 0), y + (s[1] ?? 0));
          s.length = 0;
          break;
        case 22:
          if (!haveWidth && s.length > 1) s.shift();
          haveWidth = true;
          moveTo(x + (s[0] ?? 0), y);
          s.length = 0;
          break;
        case 4:
          if (!haveWidth && s.length > 1) s.shift();
          haveWidth = true;
          moveTo(x, y + (s[0] ?? 0));
          s.length = 0;
          break;
        case 5:
          for (let k = 0; k + 1 < s.length; k += 2) lineTo(x + s[k], y + s[k + 1]);
          s.length = 0;
          break;
        case 6:
        case 7: {
          let horizontal = v === 6;
          for (let k = 0; k < s.length; k++) {
            if (horizontal) lineTo(x + s[k], y);
            else lineTo(x, y + s[k]);
            horizontal = !horizontal;
          }
          s.length = 0;
          break;
        }
        case 8:
        case 24:
        case 25: {
          let k = 0;
          if (v === 25) for (; k + 2 <= s.length - 6; k += 2) lineTo(x + s[k], y + s[k + 1]);
          const curvesEnd = v === 24 ? s.length - 2 : s.length;
          for (; k + 6 <= curvesEnd; k += 6) {
            const x1 = x + s[k];
            const y1 = y + s[k + 1];
            const x2 = x1 + s[k + 2];
            const y2 = y1 + s[k + 3];
            curveTo(x1, y1, x2, y2, x2 + s[k + 4], y2 + s[k + 5]);
          }
          if (v === 24 && k + 2 <= s.length) lineTo(x + s[k], y + s[k + 1]);
          s.length = 0;
          break;
        }
        case 26: {
          // vvcurveto
          let k = 0;
          let dx1 = 0;
          if (s.length % 2) dx1 = s[k++];
          for (; k + 4 <= s.length; k += 4) {
            const x1 = x + dx1;
            const y1 = y + s[k];
            const x2 = x1 + s[k + 1];
            const y2 = y1 + s[k + 2];
            curveTo(x1, y1, x2, y2, x2, y2 + s[k + 3]);
            dx1 = 0;
          }
          s.length = 0;
          break;
        }
        case 27: {
          // hhcurveto
          let k = 0;
          let dy1 = 0;
          if (s.length % 2) dy1 = s[k++];
          for (; k + 4 <= s.length; k += 4) {
            const x1 = x + s[k];
            const y1 = y + dy1;
            const x2 = x1 + s[k + 1];
            const y2 = y1 + s[k + 2];
            curveTo(x1, y1, x2, y2, x2 + s[k + 3], y2);
            dy1 = 0;
          }
          s.length = 0;
          break;
        }
        case 30:
        case 31: {
          let horizontal = v === 31;
          for (let k = 0; k + 4 <= s.length; k += 4) {
            const last = s.length - k === 5 ? s[k + 4] : 0;
            if (horizontal) {
              const x1 = x + s[k];
              const y1 = y;
              const x2 = x1 + s[k + 1];
              const y2 = y1 + s[k + 2];
              curveTo(x1, y1, x2, y2, x2 + last, y2 + s[k + 3]);
            } else {
              const x1 = x;
              const y1 = y + s[k];
              const x2 = x1 + s[k + 1];
              const y2 = y1 + s[k + 2];
              curveTo(x1, y1, x2, y2, x2 + s[k + 3], y2 + last);
            }
            horizontal = !horizontal;
          }
          s.length = 0;
          break;
        }
        case 10:
        case 29: {
          const subrs = v === 10 ? lsubrs : gsubrs;
          const n = (s.pop() ?? 0) + bias(subrs?.count ?? 0);
          if (subrs && n >= 0 && n < subrs.count) run(subrs.item(n), depth + 1);
          break;
        }
        case 11:
          return;
        case 14:
          if (!haveWidth && (s.length === 1 || s.length === 5)) s.shift();
          haveWidth = true;
          ended = true;
          s.length = 0;
          break;
        case 12: {
          const e = b[i++];
          escape(e, s);
          break;
        }
        default:
          s.length = 0;
      }
    }
  };
  const escape = (e: number, s: number[]): void => {
    const n = (k: number): number => s[k] ?? 0;
    switch (e) {
      case 35: {
        // flex
        const x1 = x + n(0);
        const y1 = y + n(1);
        const x2 = x1 + n(2);
        const y2 = y1 + n(3);
        const x3 = x2 + n(4);
        const y3 = y2 + n(5);
        curveTo(x1, y1, x2, y2, x3, y3);
        const x4 = x3 + n(6);
        const y4 = y3 + n(7);
        const x5 = x4 + n(8);
        const y5 = y4 + n(9);
        curveTo(x4, y4, x5, y5, x5 + n(10), y5 + n(11));
        s.length = 0;
        return;
      }
      case 34: {
        // hflex
        const y0 = y;
        const x1 = x + n(0);
        const x2 = x1 + n(1);
        const y2 = y + n(2);
        const x3 = x2 + n(3);
        curveTo(x1, y0, x2, y2, x3, y2);
        const x4 = x3 + n(4);
        const x5 = x4 + n(5);
        curveTo(x4, y2, x5, y0, x5 + n(6), y0);
        s.length = 0;
        return;
      }
      case 36: {
        // hflex1
        const y0 = y;
        const x1 = x + n(0);
        const y1 = y + n(1);
        const x2 = x1 + n(2);
        const y2 = y1 + n(3);
        const x3 = x2 + n(4);
        curveTo(x1, y1, x2, y2, x3, y2);
        const x4 = x3 + n(5);
        const x5 = x4 + n(6);
        const y5 = y2 + n(7);
        curveTo(x4, y2, x5, y5, x5 + n(8), y0);
        s.length = 0;
        return;
      }
      case 37: {
        // flex1
        const x0 = x;
        const y0 = y;
        const x1 = x + n(0);
        const y1 = y + n(1);
        const x2 = x1 + n(2);
        const y2 = y1 + n(3);
        const x3 = x2 + n(4);
        const y3 = y2 + n(5);
        curveTo(x1, y1, x2, y2, x3, y3);
        const x4 = x3 + n(6);
        const y4 = y3 + n(7);
        const x5 = x4 + n(8);
        const y5 = y4 + n(9);
        if (Math.abs(x5 - x0) > Math.abs(y5 - y0)) curveTo(x4, y4, x5, y5, x5 + n(10), y0);
        else curveTo(x4, y4, x5, y5, x0, y5 + n(10));
        s.length = 0;
        return;
      }
      // Arithmetic and storage (rare in fonts).
      case 9:
        s.push(Math.abs(s.pop() ?? 0));
        return;
      case 10:
        s.push((s.pop() ?? 0) + (s.pop() ?? 0));
        return;
      case 11: {
        const b2 = s.pop() ?? 0;
        s.push((s.pop() ?? 0) - b2);
        return;
      }
      case 12: {
        const b2 = s.pop() ?? 1;
        const a2 = s.pop() ?? 0;
        s.push(b2 ? a2 / b2 : 0);
        return;
      }
      case 14:
        s.push(-(s.pop() ?? 0));
        return;
      case 18:
        s.pop();
        return;
      case 20: {
        const idx = s.pop() ?? 0;
        const val = s.pop() ?? 0;
        if (idx >= 0 && idx < 32) transient[idx] = val;
        return;
      }
      case 21: {
        const idx = s.pop() ?? 0;
        s.push(idx >= 0 && idx < 32 ? (transient[idx] ?? 0) : 0);
        return;
      }
      case 24:
        s.push((s.pop() ?? 0) * (s.pop() ?? 0));
        return;
      case 26:
        s.push(Math.sqrt(Math.max(0, s.pop() ?? 0)));
        return;
      case 27: {
        const top = s[s.length - 1] ?? 0;
        s.push(top);
        return;
      }
      case 28: {
        const b2 = s.pop() ?? 0;
        const a2 = s.pop() ?? 0;
        s.push(b2, a2);
        return;
      }
      default:
        s.length = 0;
    }
  };
  run(cs, 0);
  if (open) path.push({ op: 'Z' });
  return path;
}
