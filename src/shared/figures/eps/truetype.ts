// A TrueType outline reader (the `glyf` format of the OpenType specification, "glyf" and "loca" tables), for Type 42
// fonts in EPS files (their `sfnts` strings) and TrueType fonts the caller supplies. Quadratic contours become
// cubic Beziers; composite glyphs are assembled with their offsets and 2x2 transforms. Hinting is ignored.

import type { Segment } from '../displayList';

export interface TrueTypeFont {
  unitsPerEm: number;
  numGlyphs: number;
  outline(glyph: number): Segment[];
  advance(glyph: number): number;
  /** Glyph names from the `post` table (format 1 or 2), when present. */
  names(): Map<string, number>;
  /** Glyph index of a Unicode code point (cmap formats 4 and 12), or 0. */
  glyphOf(codepoint: number): number;
}

export class FontError extends Error {}

/** Most outline segments one glyph may have, composite parts included. */
export const MAX_SEGMENTS = 200_000;

export function parseTrueType(data: Uint8Array): TrueTypeFont | { error: string } {
  try {
    return parse(data);
  } catch (e) {
    if (e instanceof FontError) return { error: e.message };
    if (e instanceof RangeError) return { error: 'the font data is cut short' };
    throw e;
  }
}

/** The Macintosh standard glyph order (post table format 1 and the first 258 names of format 2). */
const MAC_NAMES =
  '.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat'.split(
    ' ',
  );

function parse(d: Uint8Array): TrueTypeFont {
  const u8 = (p: number): number => {
    if (p >= d.length) throw new FontError('the font data is cut short');
    return d[p];
  };
  const u16 = (p: number): number => (u8(p) << 8) | u8(p + 1);
  const i16 = (p: number): number => {
    const v = u16(p);
    return v & 0x8000 ? v - 0x10000 : v;
  };
  const u32 = (p: number): number => ((u16(p) << 16) | u16(p + 2)) >>> 0;
  const tag = u32(0);
  if (tag === 0x4f54544f) throw new FontError('OpenType fonts with CFF outlines are not supported');
  if (tag !== 0x00010000 && tag !== 0x74727565) throw new FontError('not a TrueType font');
  const numTables = u16(4);
  const tables = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < numTables; i++) {
    const r = 12 + 16 * i;
    const name = String.fromCharCode(u8(r), u8(r + 1), u8(r + 2), u8(r + 3));
    tables.set(name, { off: u32(r + 8), len: u32(r + 12) });
  }
  const need = (n: string): { off: number; len: number } => {
    const t = tables.get(n);
    if (!t) throw new FontError(`the font has no ${n} table`);
    return t;
  };
  const head = need('head');
  const unitsPerEm = u16(head.off + 18) || 1000;
  const locFormat = i16(head.off + 50);
  const maxp = need('maxp');
  const numGlyphs = u16(maxp.off + 4);
  const loca = need('loca');
  const glyf = need('glyf');
  const offsets: number[] = [];
  for (let i = 0; i <= numGlyphs; i++) {
    offsets.push(locFormat === 0 ? u16(loca.off + 2 * i) * 2 : u32(loca.off + 4 * i));
  }
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const numH = hhea ? u16(hhea.off + 34) : 0;
  const advance = (g: number): number => {
    if (!hmtx || numH === 0) return unitsPerEm / 2;
    return u16(hmtx.off + 4 * Math.min(g, numH - 1));
  };
  const cache = new Map<number, Segment[]>();

  const simple = (p: number, nContours: number): Segment[] => {
    const ends: number[] = [];
    for (let i = 0; i < nContours; i++) ends.push(u16(p + 10 + 2 * i));
    const nPts = nContours ? ends[nContours - 1] + 1 : 0;
    let q = p + 10 + 2 * nContours;
    const insLen = u16(q);
    q += 2 + insLen;
    const flags: number[] = [];
    while (flags.length < nPts) {
      const f = u8(q++);
      flags.push(f);
      if (f & 8) {
        const r = u8(q++);
        for (let k = 0; k < r && flags.length < nPts; k++) flags.push(f);
      }
    }
    const xs: number[] = [];
    let v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 2) {
        const dx = u8(q++);
        v += f & 16 ? dx : -dx;
      } else if (!(f & 16)) {
        v += i16(q);
        q += 2;
      }
      xs.push(v);
    }
    const ys: number[] = [];
    v = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 4) {
        const dy = u8(q++);
        v += f & 32 ? dy : -dy;
      } else if (!(f & 32)) {
        v += i16(q);
        q += 2;
      }
      ys.push(v);
    }
    const out: Segment[] = [];
    let start = 0;
    for (const end of ends) {
      contour(out, xs.slice(start, end + 1), ys.slice(start, end + 1), flags.slice(start, end + 1).map((f) => (f & 1) === 1));
      start = end + 1;
    }
    return out;
  };

  const outline = (g: number, depth = 0): Segment[] => {
    if (g < 0 || g >= numGlyphs || depth > 8) return [];
    const hit = cache.get(g);
    if (hit) return hit;
    const start = offsets[g];
    const end = offsets[g + 1];
    let out: Segment[] = [];
    if (end > start) {
      const p = glyf.off + start;
      const n = i16(p);
      if (n >= 0) out = simple(p, n);
      else {
        let q = p + 10;
        for (;;) {
          const flags = u16(q);
          const gi = u16(q + 2);
          q += 4;
          let a1: number;
          let a2: number;
          if (flags & 1) {
            a1 = i16(q);
            a2 = i16(q + 2);
            q += 4;
          } else {
            a1 = (u8(q) << 24) >> 24;
            a2 = (u8(q + 1) << 24) >> 24;
            q += 2;
          }
          let a = 1;
          let b = 0;
          let c = 0;
          let dd = 1;
          const f2 = (o: number): number => i16(o) / 16384;
          if (flags & 8) {
            a = dd = f2(q);
            q += 2;
          } else if (flags & 0x40) {
            a = f2(q);
            dd = f2(q + 2);
            q += 4;
          } else if (flags & 0x80) {
            a = f2(q);
            b = f2(q + 2);
            c = f2(q + 4);
            dd = f2(q + 6);
            q += 8;
          }
          // Offsets as x/y values (flag 2); point matching is rare and is treated as no offset.
          const dx = flags & 2 ? a1 : 0;
          const dy = flags & 2 ? a2 : 0;
          const part = outline(gi, depth + 1);
          // Nested composites can multiply: cap what one glyph may hold.
          if (out.length + part.length > MAX_SEGMENTS) throw new FontError(`glyph ${g} has more than ${MAX_SEGMENTS} outline segments`);
          for (const s of part) {
            const t = (x: number, y: number): [number, number] => [a * x + c * y + dx, b * x + dd * y + dy];
            if (s.op === 'Z') out.push(s);
            else if (s.op === 'C') {
              const [x1, y1] = t(s.x1, s.y1);
              const [x2, y2] = t(s.x2, s.y2);
              const [x, y] = t(s.x, s.y);
              out.push({ op: 'C', x1, y1, x2, y2, x, y });
            } else {
              const [x, y] = t(s.x, s.y);
              out.push({ op: s.op, x, y });
            }
          }
          if (!(flags & 0x20)) break;
        }
      }
    }
    cache.set(g, out);
    return out;
  };

  const names = (): Map<string, number> => {
    const m = new Map<string, number>();
    const post = tables.get('post');
    if (!post) return m;
    const fmt = u32(post.off);
    if (fmt === 0x00010000) {
      MAC_NAMES.forEach((n, i) => i < numGlyphs && m.set(n, i));
    } else if (fmt === 0x00020000) {
      const n = u16(post.off + 32);
      const idx: number[] = [];
      for (let i = 0; i < n; i++) idx.push(u16(post.off + 34 + 2 * i));
      const extra: string[] = [];
      let q = post.off + 34 + 2 * n;
      const endPost = post.off + post.len;
      while (q < endPost) {
        const len = u8(q);
        let s = '';
        for (let k = 0; k < len; k++) s += String.fromCharCode(u8(q + 1 + k));
        extra.push(s);
        q += 1 + len;
      }
      idx.forEach((v, g) => {
        const name = v < 258 ? MAC_NAMES[v] : extra[v - 258];
        if (name && !m.has(name)) m.set(name, g);
      });
    }
    return m;
  };

  let cmapCache: Map<number, number> | null = null;
  const glyphOf = (cp: number): number => {
    if (!cmapCache) {
      cmapCache = new Map();
      const cmap = tables.get('cmap');
      if (cmap) {
        const n = u16(cmap.off + 2);
        let best = -1;
        for (let i = 0; i < n; i++) {
          const pid = u16(cmap.off + 4 + 8 * i);
          const eid = u16(cmap.off + 6 + 8 * i);
          const off = u32(cmap.off + 8 + 8 * i);
          if ((pid === 3 && (eid === 1 || eid === 10)) || pid === 0) best = cmap.off + off;
        }
        if (best >= 0) readCmap(best, cmapCache);
      }
    }
    return cmapCache.get(cp) ?? 0;
  };
  const readCmap = (p: number, m: Map<number, number>): void => {
    const fmt = u16(p);
    if (fmt === 4) {
      const segX2 = u16(p + 6);
      const ends = p + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const e = u16(ends + 2 * s);
        const st = u16(starts + 2 * s);
        const delta = u16(deltas + 2 * s);
        const ro = u16(ranges + 2 * s);
        for (let c = st; c <= e && c !== 0xffff; c++) {
          let gi: number;
          if (ro === 0) gi = (c + delta) & 0xffff;
          else {
            const gp = ranges + 2 * s + ro + 2 * (c - st);
            gi = u16(gp);
            if (gi) gi = (gi + delta) & 0xffff;
          }
          if (gi) m.set(c, gi);
        }
      }
    } else if (fmt === 12) {
      const n = u32(p + 12);
      for (let i = 0; i < n && i < 10000; i++) {
        const st = u32(p + 16 + 12 * i);
        const e = u32(p + 20 + 12 * i);
        const g0 = u32(p + 24 + 12 * i);
        for (let c = st; c <= e && c - st < 70000; c++) m.set(c, g0 + c - st);
      }
    }
  };

  return { unitsPerEm, numGlyphs, outline, advance, names, glyphOf };
}

/** One quadratic contour as cubic segments: implied on-curve points between two off-curve points. */
function contour(out: Segment[], xs: number[], ys: number[], on: boolean[]): void {
  const n = xs.length;
  if (n === 0) return;
  // Start at an on-curve point (or the midpoint of the first two off-curve points).
  let s = on.indexOf(true);
  let sx: number;
  let sy: number;
  if (s < 0) {
    sx = (xs[0] + xs[1 % n]) / 2;
    sy = (ys[0] + ys[1 % n]) / 2;
    s = 0;
  } else {
    sx = xs[s];
    sy = ys[s];
  }
  out.push({ op: 'M', x: sx, y: sy });
  let cx = sx;
  let cy = sy;
  let ctrl: [number, number] | null = null;
  const quad = (qx: number, qy: number, x: number, y: number): void => {
    out.push({ op: 'C', x1: cx + (2 / 3) * (qx - cx), y1: cy + (2 / 3) * (qy - cy), x2: x + (2 / 3) * (qx - x), y2: y + (2 / 3) * (qy - y), x, y });
    cx = x;
    cy = y;
  };
  for (let k = 1; k <= n; k++) {
    const i = (s + k) % n;
    const x = xs[i];
    const y = ys[i];
    if (on[i]) {
      if (ctrl) quad(ctrl[0], ctrl[1], x, y);
      else {
        out.push({ op: 'L', x, y });
        cx = x;
        cy = y;
      }
      ctrl = null;
    } else {
      if (ctrl) {
        const mx = (ctrl[0] + x) / 2;
        const my = (ctrl[1] + y) / 2;
        quad(ctrl[0], ctrl[1], mx, my);
      }
      ctrl = [x, y];
    }
  }
  if (ctrl) quad(ctrl[0], ctrl[1], sx, sy);
  out.push({ op: 'Z' });
}
