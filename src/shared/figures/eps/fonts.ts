// Fonts and text (PLRM 5): the font directory, findfont/definefont/scalefont/makefont/setfont/selectfont, the show
// family, stringwidth, charpath and glyphshow. Text is drawn as filled outlines in the current colour (the display
// list has no text operation).
//
// Font types: Type 1 (embedded, decrypted by eexec, or loaded from a font file the caller supplies), Type 3 (glyph
// procedures run by the interpreter; dvips' bitmap fonts paint with imagemask), and Type 42 (TrueType outlines from
// `sfnts`). A font the file names but does not contain is looked up among the caller's fonts (ConvertLimits.fonts):
// the standard 35 by their free equivalents (TeX Gyre; URW for Symbol and Dingbats), others by family and style.
// When no font file is available the text is not drawn, its advance is estimated and the user is warned.

import type { Matrix, Segment } from '../displayList';
import { ProgramFile } from './files';
import { decryptCharstring } from './filters';
import type { Graphics } from './graphics';
import type { Interp } from './interpreter';
import { apply, applyDelta, mul, scale } from './matrix';
import { Fatal, PSError, type PSArray, type PSDict, type PSObject, type PSString, int, isNumber, litName, real, strBytes, strText } from './objects';
import { cvsText, items, numbers } from './ops-core';
import type { FontHooks } from './ops-resource';
import { gfx } from './ops-graphics';
import { FontError, type TrueTypeFont, parseTrueType } from './truetype';
import { type GlyphOutline, runCharstring } from './type1';

type Ops = Record<string, (ip: Interp) => void>;

// ---- the standard 35 and their free equivalents ------------------------------------------------------------

/** PostScript name -> candidate font files or FontNames among the caller's fonts (first found wins). */
export const STANDARD_FONTS: Record<string, string[]> = {
  'Times-Roman': ['qtmr', 'texgyretermes-regular', 'TeXGyreTermes-Regular', 'NimbusRoman-Regular', 'utmr8a'],
  'Times-Bold': ['qtmb', 'texgyretermes-bold', 'TeXGyreTermes-Bold', 'NimbusRoman-Bold', 'utmb8a'],
  'Times-Italic': ['qtmri', 'texgyretermes-italic', 'TeXGyreTermes-Italic', 'NimbusRoman-Italic', 'utmri8a'],
  'Times-BoldItalic': ['qtmbi', 'texgyretermes-bolditalic', 'TeXGyreTermes-BoldItalic', 'NimbusRoman-BoldItalic', 'utmbi8a'],
  Helvetica: ['qhvr', 'texgyreheros-regular', 'TeXGyreHeros-Regular', 'NimbusSans-Regular', 'uhvr8a'],
  'Helvetica-Bold': ['qhvb', 'texgyreheros-bold', 'TeXGyreHeros-Bold', 'NimbusSans-Bold', 'uhvb8a'],
  'Helvetica-Oblique': ['qhvri', 'texgyreheros-italic', 'TeXGyreHeros-Italic', 'NimbusSans-Italic', 'uhvro8a'],
  'Helvetica-BoldOblique': ['qhvbi', 'texgyreheros-bolditalic', 'TeXGyreHeros-BoldItalic', 'NimbusSans-BoldItalic', 'uhvbo8a'],
  'Helvetica-Narrow': ['qhvcr', 'texgyreheroscn-regular', 'TeXGyreHerosCondensed-Regular', 'NimbusSansNarrow-Regular', 'uhvr8ac'],
  'Helvetica-Narrow-Bold': ['qhvcb', 'texgyreheroscn-bold', 'TeXGyreHerosCondensed-Bold', 'NimbusSansNarrow-Bold', 'uhvb8ac'],
  'Helvetica-Narrow-Oblique': ['qhvcri', 'texgyreheroscn-italic', 'TeXGyreHerosCondensed-Italic', 'NimbusSansNarrow-Oblique', 'uhvro8ac'],
  'Helvetica-Narrow-BoldOblique': ['qhvcbi', 'texgyreheroscn-bolditalic', 'TeXGyreHerosCondensed-BoldItalic', 'NimbusSansNarrow-BoldOblique', 'uhvbo8ac'],
  Courier: ['qcrr', 'texgyrecursor-regular', 'TeXGyreCursor-Regular', 'NimbusMonoPS-Regular', 'ucrr8a'],
  'Courier-Bold': ['qcrb', 'texgyrecursor-bold', 'TeXGyreCursor-Bold', 'NimbusMonoPS-Bold', 'ucrb8a'],
  'Courier-Oblique': ['qcrri', 'texgyrecursor-italic', 'TeXGyreCursor-Italic', 'NimbusMonoPS-Italic', 'ucrro8a'],
  'Courier-BoldOblique': ['qcrbi', 'texgyrecursor-bolditalic', 'TeXGyreCursor-BoldItalic', 'NimbusMonoPS-BoldItalic', 'ucrbo8a'],
  'Palatino-Roman': ['qplr', 'texgyrepagella-regular', 'TeXGyrePagella-Regular', 'P052-Roman', 'uplr8a'],
  'Palatino-Bold': ['qplb', 'texgyrepagella-bold', 'TeXGyrePagella-Bold', 'P052-Bold', 'uplb8a'],
  'Palatino-Italic': ['qplri', 'texgyrepagella-italic', 'TeXGyrePagella-Italic', 'P052-Italic', 'uplri8a'],
  'Palatino-BoldItalic': ['qplbi', 'texgyrepagella-bolditalic', 'TeXGyrePagella-BoldItalic', 'P052-BoldItalic', 'uplbi8a'],
  'Bookman-Light': ['qbkr', 'texgyrebonum-regular', 'TeXGyreBonum-Regular', 'URWBookman-Light', 'ubkl8a'],
  'Bookman-Demi': ['qbkb', 'texgyrebonum-bold', 'TeXGyreBonum-Bold', 'URWBookman-Demi', 'ubkd8a'],
  'Bookman-LightItalic': ['qbkri', 'texgyrebonum-italic', 'TeXGyreBonum-Italic', 'URWBookman-LightItalic', 'ubkli8a'],
  'Bookman-DemiItalic': ['qbkbi', 'texgyrebonum-bolditalic', 'TeXGyreBonum-BoldItalic', 'URWBookman-DemiItalic', 'ubkdi8a'],
  'NewCenturySchlbk-Roman': ['qcsr', 'texgyreschola-regular', 'TeXGyreSchola-Regular', 'C059-Roman', 'uncr8a'],
  'NewCenturySchlbk-Bold': ['qcsb', 'texgyreschola-bold', 'TeXGyreSchola-Bold', 'C059-Bold', 'uncb8a'],
  'NewCenturySchlbk-Italic': ['qcsri', 'texgyreschola-italic', 'TeXGyreSchola-Italic', 'C059-Italic', 'uncri8a'],
  'NewCenturySchlbk-BoldItalic': ['qcsbi', 'texgyreschola-bolditalic', 'TeXGyreSchola-BoldItalic', 'C059-BdIta', 'uncbi8a'],
  'AvantGarde-Book': ['qagr', 'texgyreadventor-regular', 'TeXGyreAdventor-Regular', 'URWGothic-Book', 'uagk8a'],
  'AvantGarde-Demi': ['qagb', 'texgyreadventor-bold', 'TeXGyreAdventor-Bold', 'URWGothic-Demi', 'uagd8a'],
  'AvantGarde-BookOblique': ['qagri', 'texgyreadventor-italic', 'TeXGyreAdventor-Italic', 'URWGothic-BookOblique', 'uagko8a'],
  'AvantGarde-DemiOblique': ['qagbi', 'texgyreadventor-bolditalic', 'TeXGyreAdventor-BoldItalic', 'URWGothic-DemiOblique', 'uagdo8a'],
  'ZapfChancery-MediumItalic': ['qzcmi', 'texgyrechorus-mediumitalic', 'TeXGyreChorus-MediumItalic', 'Z003-MediumItalic', 'uzcmi8a'],
  Symbol: ['usyr', 'StandardSymbolsPS', 'StandardSymL', 's050000l', 'Symbol'],
  ZapfDingbats: ['uzdr', 'D050000L', 'Dingbats', 'd050000l', 'ZapfDingbats'],
};

/** A standard-35 name for any font name: exact, an alias, or a guess from its family and style words. */
export function standardNameFor(name: string): { std: string; exact: boolean } {
  if (STANDARD_FONTS[name]) return { std: name, exact: true };
  const aliases: Record<string, string> = {
    'Times-Regular': 'Times-Roman',
    Times: 'Times-Roman',
    'Palatino-Regular': 'Palatino-Roman',
    Palatino: 'Palatino-Roman',
    'Helvetica-Roman': 'Helvetica',
    'Helvetica-Regular': 'Helvetica',
    'Courier-Roman': 'Courier',
    'Courier-Regular': 'Courier',
    'Symbol-Regular': 'Symbol',
  };
  if (aliases[name]) return { std: aliases[name], exact: true };
  const n = name.toLowerCase();
  const bold = /bold|black|heavy|demi|semibold/.test(n);
  const italic = /italic|oblique|slant/.test(n);
  let family: string;
  if (/symbol/.test(n)) return { std: 'Symbol', exact: false };
  if (/dingbat/.test(n)) return { std: 'ZapfDingbats', exact: false };
  if (/courier|mono|typewriter|consol|menlo/.test(n)) family = 'Courier';
  else if (/times|roman|serif|georgia|garamond|cambria|minion|nimbusrom/.test(n) && !/sans/.test(n)) family = 'Times';
  else if (/palatino|palladio|pagella|book antiqua/.test(n)) family = 'Palatino';
  else family = 'Helvetica';
  const variants: Record<string, [string, string, string, string]> = {
    Times: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'],
    Helvetica: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'],
    Courier: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'],
    Palatino: ['Palatino-Roman', 'Palatino-Bold', 'Palatino-Italic', 'Palatino-BoldItalic'],
  };
  const v = variants[family];
  return { std: v[(bold ? 1 : 0) + (italic ? 2 : 0)], exact: false };
}

function familyRegular(std: string): string {
  if (std.startsWith('Times')) return 'Times-Roman';
  if (std.startsWith('Helvetica-Narrow')) return 'Helvetica-Narrow';
  if (std.startsWith('Helvetica')) return 'Helvetica';
  if (std.startsWith('Courier')) return 'Courier';
  if (std.startsWith('Palatino')) return 'Palatino-Roman';
  if (std.startsWith('Bookman')) return 'Bookman-Light';
  if (std.startsWith('NewCentury')) return 'NewCenturySchlbk-Roman';
  if (std.startsWith('AvantGarde')) return 'AvantGarde-Book';
  return std;
}

// ---- font state on the interpreter ----------------------------------------------------------------------------

interface FontState {
  dir: PSDict; // FontDirectory (local VM)
  gdir: PSDict; // GlobalFontDirectory
  nextId: number;
  lastDefined: PSDict | null;
  loading: Set<string>;
  scaled: Map<object, Map<string, PSDict>>;
  /** Width for Type 3 glyphs (set by setcachedevice / setcharwidth while a glyph procedure runs). */
  t3width: [number, number] | null;
  t3depth: number;
  /** Fonts loaded from the caller's files, by file key. */
  files: Map<string, PSDict>;
}

function fs(ip: Interp): FontState {
  return ip.ext.fonts as FontState;
}

const ttCache = new WeakMap<object, TrueTypeFont | null>();
const glyphCache = new WeakMap<object, Map<string, GlyphOutline | null>>();
const subrCache = new WeakMap<object, (Uint8Array | null)[]>();
/** TrueType outlines already charged to a memory budget (the reader caches them). */
const chargedOutlines = new WeakSet<object>();

function nameOf(o: PSObject | undefined): string | null {
  if (!o) return null;
  if (o.t === 'name') return o.v;
  if (o.t === 'string') return strText(o);
  return null;
}

/** Run a Type 1 font program (PFA text, or PFB with its segment headers removed); returns the font it defines. */
function loadType1(ip: Interp, bytes: Uint8Array): PSDict | null {
  let data = bytes;
  if (bytes[0] === 0x80) {
    // PFB: segments of 0x80, type (1 text, 2 binary, 3 end) and a little-endian length.
    const parts: Uint8Array[] = [];
    let p = 0;
    while (p + 6 <= bytes.length && bytes[p] === 0x80) {
      const type = bytes[p + 1];
      if (type === 3) break;
      const len = bytes[p + 2] | (bytes[p + 3] << 8) | (bytes[p + 4] << 16) | (bytes[p + 5] << 24);
      parts.push(bytes.subarray(p + 6, p + 6 + len));
      p += 6 + len;
    }
    const total = parts.reduce((n, x) => n + x.length, 0);
    data = new Uint8Array(total);
    let o = 0;
    for (const x of parts) {
      data.set(x, o);
      o += x.length;
    }
  }
  const st = fs(ip);
  st.lastDefined = null;
  const saveGlobal = ip.globalMode;
  const dlen = ip.dstack.length;
  const sp = ip.sp;
  const line = ip.line;
  ip.globalMode = true;
  try {
    ip.runNested({ t: 'file', f: new ProgramFile(data), exec: true });
  } catch (e) {
    if (e instanceof Fatal) throw e;
    const err = e instanceof PSError ? e : (e as { error?: PSError }).error;
    ip.warn(`a font file could not be read: ${err ? err.message : String(e)}`);
  } finally {
    ip.globalMode = saveGlobal;
    ip.dstack.length = Math.min(ip.dstack.length, dlen);
    ip.sp = sp;
    ip.line = line;
  }
  return st.lastDefined;
}

/** Build a Type 42 font dictionary for a TrueType file the caller supplies. */
function loadTrueType(ip: Interp, bytes: Uint8Array, fontName: string): PSDict | null {
  const tt = parseTrueType(bytes);
  if ('error' in tt) {
    ip.warn(`a font file could not be read: ${tt.error}`);
    return null;
  }
  const saveGlobal = ip.globalMode;
  ip.globalMode = true;
  try {
    const d = ip.newDict(12);
    const padded = bytes.length % 2 ? Uint8Array.from([...bytes, 0]) : bytes;
    const sfnts = ip.newArray([ip.newString(padded)]);
    ttCache.set(sfnts.a, tt);
    const cs = ip.newDict(tt.numGlyphs);
    for (const [n, g] of tt.names()) ip.dictPut(cs, n, int(g));
    ip.dictPut(d, 'FontType', int(42));
    ip.dictPut(d, 'FontName', litName(fontName));
    ip.dictPut(d, 'FontMatrix', ip.newArray([real(1), real(0), real(0), real(1), real(0), real(0)]));
    ip.dictPut(d, 'Encoding', ip.lookup('StandardEncoding') as PSObject);
    ip.dictPut(d, 'sfnts', sfnts);
    ip.dictPut(d, 'CharStrings', cs);
    ip.dictPut(d, 'PaintType', int(0));
    return defineFont(ip, litName(fontName), d);
  } finally {
    ip.globalMode = saveGlobal;
  }
}

function loadFontBytes(ip: Interp, bytes: Uint8Array, name: string): PSDict | null {
  const tag = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  if (tag === 0x00010000 || tag === 0x74727565 || tag === 0x4f54544f) return loadTrueType(ip, bytes, name);
  return loadType1(ip, bytes);
}

/** A key of the caller's font map matching a candidate (by base name without extension, any case). */
function suppliedFont(ip: Interp, candidates: string[]): { key: string; bytes: Uint8Array } | null {
  const fonts = ip.limits.fonts;
  if (!fonts || fonts.size === 0) return null;
  const norm = (s: string): string =>
    s
      .replace(/^.*[\\/]/, '')
      .replace(/\.(pfb|pfa|ttf|otf|t42)$/i, '')
      .toLowerCase();
  const byNorm = new Map<string, string>();
  for (const k of fonts.keys()) byNorm.set(norm(k), k);
  for (const c of candidates) {
    const k = byNorm.get(norm(c));
    if (k) return { key: k, bytes: fonts.get(k) as Uint8Array };
  }
  return null;
}

/** Find a font by name: the directories, then the caller's fonts, then a substitute. Never fails. */
function findFont(ip: Interp, key: PSObject): PSDict {
  const st = fs(ip);
  const name = nameOf(key) ?? cvsText(key);
  const have = ip.dictGet(st.dir, name) ?? ip.dictGet(st.gdir, name);
  if (have && have.t === 'dict') return have;
  if (!st.loading.has(name)) {
    st.loading.add(name);
    try {
      const { std, exact } = standardNameFor(name);
      const direct = suppliedFont(ip, [name]);
      let used = std;
      let viaStd = direct ?? suppliedFont(ip, STANDARD_FONTS[std] ?? []);
      if (!viaStd) {
        // The family's regular face, then Helvetica, stand in for a style the caller has no file for.
        for (const alt of [familyRegular(std), 'Helvetica']) {
          viaStd = suppliedFont(ip, STANDARD_FONTS[alt] ?? []);
          if (viaStd) {
            used = alt;
            break;
          }
        }
      }
      if (viaStd) {
        let base = st.files.get(viaStd.key) ?? null;
        if (!base) {
          base = loadFontBytes(ip, viaStd.bytes, name);
          if (base) st.files.set(viaStd.key, base);
        }
        if (base) {
          const note = !direct && (!exact || used !== std) ? `the font ${name} was drawn with ${used}'s free equivalent` : null;
          const f = note ? withNote(ip, base, note) : base;
          const g = ip.globalMode;
          ip.globalMode = true;
          ip.dictPut(st.gdir, name, f);
          ip.globalMode = g;
          return f;
        }
      }
      // A font defined under the standard name (an earlier substitution) may serve.
      const sub = ip.dictGet(st.dir, std) ?? ip.dictGet(st.gdir, std);
      if (sub && sub.t === 'dict') return withNote(ip, sub, `the font ${name} was drawn with ${std}`);
    } finally {
      st.loading.delete(name);
    }
  }
  return missingFont(ip, name);
}

/** The key under which a font carries a note for the user, shown when its text is drawn (copies keep it). */
const NOTE_KEY = '.substitutionnote';

/** A copy of a font that carries a note (a substitution); the note is shown when the font draws text. */
function withNote(ip: Interp, font: PSDict, note: string): PSDict {
  const g = ip.globalMode;
  ip.globalMode = true;
  try {
    const d = ip.newDict(font.d.map.size + 1);
    for (const e of font.d.map.values()) ip.dictPut(d, e.k, e.v);
    ip.dictPut(d, NOTE_KEY, ip.newStringText(note));
    d.d.tag = font.d.tag;
    d.d.readonly = true;
    return d;
  } finally {
    ip.globalMode = g;
  }
}

/** A stand-in font that draws nothing; its advance is half an em (a guess, so text keeps its place). */
function missingFont(ip: Interp, name: string): PSDict {
  const st = fs(ip);
  const g = ip.globalMode;
  ip.globalMode = true;
  try {
    const d = ip.newDict(8);
    ip.dictPut(d, 'FontType', int(1));
    ip.dictPut(d, 'FontName', litName(name));
    ip.dictPut(d, 'FontMatrix', ip.newArray([real(0.001), real(0), real(0), real(0.001), real(0), real(0)]));
    ip.dictPut(d, 'Encoding', ip.lookup('StandardEncoding') as PSObject);
    ip.dictPut(d, 'CharStrings', ip.newDict(1));
    ip.dictPut(d, 'Private', ip.newDict(1));
    ip.dictPut(d, 'FontBBox', ip.newArray([int(0), int(-200), int(600), int(800)]));
    d.d.tag = 'missing';
    ip.dictPut(d, '.missingfont', { t: 'bool', v: true });
    ip.dictPut(d, NOTE_KEY, ip.newStringText(`no font file for ${name}: its text was not drawn`));
    defineFont(ip, litName(name), d);
    ip.dictPut(st.gdir, name, d);
    return d;
  } finally {
    ip.globalMode = g;
  }
}

function defineFont(ip: Interp, key: PSObject, font: PSDict): PSDict {
  const st = fs(ip);
  const ft = ip.dictGet(font, 'FontType');
  if (!ft || !isNumber(ft)) throw new PSError('invalidfont', 'no /FontType');
  if (ft.v === 0) throw new PSError('unsupported', 'composite (Type 0) fonts');
  if (!ip.dictGet(font, 'FontMatrix')) throw new PSError('invalidfont', 'no /FontMatrix');
  if (!ip.dictGet(font, 'FID')) ip.dictPut(font, 'FID', { t: 'fontid', id: st.nextId++ });
  font.d.readonly = true;
  ip.dictPut(ip.globalMode ? st.gdir : st.dir, key, font);
  st.lastDefined = font;
  return font;
}

/** A copy of a font with its FontMatrix multiplied by `m` (scalefont, makefont); copies are cached. */
function transformFont(ip: Interp, font: PSDict, m: Matrix): PSDict {
  const st = fs(ip);
  const fm = numbers(ip.dictGet(font, 'FontMatrix') as PSObject, 6) as Matrix;
  const nm = mul(fm, m);
  const key = nm.join(',');
  let per = st.scaled.get(font.d);
  if (!per) {
    per = new Map();
    st.scaled.set(font.d, per);
  }
  const hit = per.get(key);
  if (hit && ip.saveCount === 0) return hit;
  const d = ip.newDict(font.d.map.size + 1);
  for (const e of font.d.map.values()) ip.dictPut(d, e.k, e.v);
  ip.dictPut(d, 'FontMatrix', ip.newArray(nm.map((v) => real(v))));
  d.d.tag = font.d.tag;
  d.d.readonly = true;
  if (per.size < 256) per.set(key, d);
  return d;
}

// ---- glyphs -------------------------------------------------------------------------------------------------

function fontMatrix(ip: Interp, font: PSDict): Matrix {
  return numbers(ip.dictGet(font, 'FontMatrix') as PSObject, 6) as Matrix;
}

function encodingName(ip: Interp, font: PSDict, code: number): string {
  const enc = ip.dictGet(font, 'Encoding');
  if (enc && enc.t === 'array' && code < enc.len) {
    const n = enc.a.items[enc.off + code];
    if (n.t === 'name') return n.v;
    if (n.t === 'string') return strText(n);
  }
  return '.notdef';
}

function type1Glyph(ip: Interp, font: PSDict, name: string): GlyphOutline | null {
  const cs = ip.dictGet(font, 'CharStrings');
  if (!cs || cs.t !== 'dict') return null;
  let cache = glyphCache.get(cs.d);
  if (!cache) {
    cache = new Map();
    glyphCache.set(cs.d, cache);
  }
  if (cache.has(name)) return cache.get(name) ?? null;
  const priv = ip.dictGet(font, 'Private');
  let lenIV = 4;
  let subrs: PSArray | null = null;
  if (priv && priv.t === 'dict') {
    const l = ip.dictGet(priv, 'lenIV');
    if (l && isNumber(l)) lenIV = l.v;
    const s = ip.dictGet(priv, 'Subrs');
    if (s && s.t === 'array') subrs = s;
  }
  let decoded: (Uint8Array | null)[] = [];
  if (subrs) {
    const got = subrCache.get(subrs.a);
    if (got) decoded = got;
    else {
      decoded = new Array<Uint8Array | null>(subrs.len).fill(null);
      subrCache.set(subrs.a, decoded);
    }
  }
  const sub = subrs;
  const out = runCharstring(
    {
      charstring: (n) => {
        const o = ip.dictGet(cs, n);
        return o && o.t === 'string' ? decryptCharstring(strBytes(o), lenIV) : null;
      },
      subr: (i) => {
        if (!sub || i < 0 || i >= sub.len) return null;
        if (decoded[i]) return decoded[i];
        const o = sub.a.items[sub.off + i];
        const d = o.t === 'string' ? decryptCharstring(strBytes(o), lenIV) : null;
        decoded[i] = d;
        return d;
      },
    },
    name,
  );
  if (cache.size < 5000) cache.set(name, out);
  return out;
}

function trueTypeOf(ip: Interp, font: PSDict): TrueTypeFont | null {
  const sf = ip.dictGet(font, 'sfnts');
  if (!sf || sf.t !== 'array') return null;
  if (ttCache.has(sf.a)) return ttCache.get(sf.a) ?? null;
  // The strings joined; a string of odd length carries one byte of padding (Type 42 format, "sfnts").
  const parts = items(sf).filter((o): o is PSString => o.t === 'string');
  const lens = parts.map((p) => (p.len % 2 ? p.len - 1 : p.len));
  const total = lens.reduce((a, b) => a + b, 0);
  const all = new Uint8Array(total);
  let o = 0;
  parts.forEach((p, i) => {
    all.set(strBytes(p).subarray(0, lens[i]), o);
    o += lens[i];
  });
  const tt = parseTrueType(all);
  if ('error' in tt) {
    ip.warn(`a Type 42 font could not be read: ${tt.error}`);
    ttCache.set(sf.a, null);
    return null;
  }
  ttCache.set(sf.a, tt);
  return tt;
}

function type42Glyph(ip: Interp, font: PSDict, name: string): GlyphOutline | null {
  const tt = trueTypeOf(ip, font);
  if (!tt) return null;
  const cs = ip.dictGet(font, 'CharStrings');
  let gi = 0;
  if (cs && cs.t === 'dict') {
    const v = ip.dictGet(cs, name);
    if (v && isNumber(v)) gi = v.v;
  }
  const k = 1 / tt.unitsPerEm;
  let raw: Segment[];
  try {
    raw = tt.outline(gi);
  } catch (e) {
    // A broken or too complex glyph is drawn as nothing, with a note; the figure goes on.
    if (!(e instanceof FontError) && !(e instanceof RangeError)) throw e;
    ip.warn(`a glyph of a TrueType font could not be read: ${e instanceof FontError ? e.message : 'its data is cut short'}`);
    return { path: [], wx: tt.advance(gi) * k, wy: 0 };
  }
  if (!chargedOutlines.has(raw)) {
    chargedOutlines.add(raw);
    ip.alloc(raw.length * 48);
  }
  const path = raw.map((s): Segment => {
    if (s.op === 'Z') return s;
    if (s.op === 'C') return { op: 'C', x1: s.x1 * k, y1: s.y1 * k, x2: s.x2 * k, y2: s.y2 * k, x: s.x * k, y: s.y * k };
    return { op: s.op, x: s.x * k, y: s.y * k };
  });
  return { path, wx: tt.advance(gi) * k, wy: 0 };
}

/** Outline and advance of a glyph in glyph space (before the FontMatrix); null for Type 3 fonts. */
function outlineGlyph(ip: Interp, font: PSDict, name: string): GlyphOutline | null {
  const ft = ip.dictGet(font, 'FontType');
  const type = ft && isNumber(ft) ? ft.v : 1;
  if (font.d.tag === 'missing' || ip.dictGet(font, '.missingfont')) return { path: [], wx: 500, wy: 0 };
  let g: GlyphOutline | null = null;
  if (type === 1 || type === 4) g = type1Glyph(ip, font, name);
  else if (type === 42) g = type42Glyph(ip, font, name);
  else if (type === 2) throw new PSError('unsupported', 'CFF (Type 2) fonts');
  if (!g && name !== '.notdef') {
    ip.warn(`the glyph /${name} is not in the font ${nameOf(ip.dictGet(font, 'FontName')) ?? ''}`);
    g = type === 1 ? type1Glyph(ip, font, '.notdef') : type42Glyph(ip, font, '.notdef');
  }
  // A /Metrics entry replaces the width (PLRM 5.9.2).
  const metrics = ip.dictGet(font, 'Metrics');
  if (g && metrics && metrics.t === 'dict') {
    const m = ip.dictGet(metrics, name);
    if (m && isNumber(m)) g = { ...g, wx: m.v };
    else if (m && m.t === 'array') {
      const v = numbers(m);
      if (v.length === 2) g = { ...g, wx: v[1] };
      if (v.length === 4) g = { ...g, wx: v[2], wy: v[3] };
    }
  }
  return g ?? { path: [], wx: 0, wy: 0 };
}

// ---- showing text --------------------------------------------------------------------------------------------

interface ShowOptions {
  /** Draw (show), add to the path (charpath) or only measure (stringwidth). */
  mode: 'draw' | 'path' | 'measure';
  /** Extra displacement after glyph i, in user space, added to its width. */
  extra?: (i: number, code: number) => [number, number];
  /** Displacement replacing glyph i's width (xshow and friends), in user space. */
  replace?: (i: number) => [number, number];
  /** Between glyphs (kshow): called with the two codes. */
  between?: (a: number, b: number) => void;
  /** Glyph names in place of string codes (glyphshow). */
  names?: string[];
}

function currentFontOf(ip: Interp): PSDict {
  const f = gfx(ip).gs.font;
  if (!f) return findFont(ip, litName('Courier')); // PLRM: an initial font is implementation-defined
  return f;
}

/** Show bytes in the current font; returns the total advance in user space. */
function showText(ip: Interp, codes: Uint8Array, opts: ShowOptions): [number, number] {
  const g = gfx(ip);
  const font = currentFontOf(ip);
  const ft = ip.dictGet(font, 'FontType');
  const type = ft && isNumber(ft) ? ft.v : 1;
  const fm = fontMatrix(ip, font);
  const n = opts.names ? opts.names.length : codes.length;
  if (opts.mode !== 'measure' && !g.gs.cp) throw new PSError('nocurrentpoint');
  const note = ip.dictGet(font, NOTE_KEY);
  if (note && note.t === 'string' && opts.mode !== 'measure' && n > 0) ip.warn(strText(note));
  const ctm = g.gs.ctm;
  const lin: Matrix = [ctm[0], ctm[1], ctm[2], ctm[3], 0, 0];
  let cp: [number, number] = g.gs.cp ? [g.gs.cp[0], g.gs.cp[1]] : [0, 0];
  const glyphs: Segment[] = [];
  let ux = 0;
  let uy = 0;
  for (let i = 0; i < n; i++) {
    ip.tick();
    const code = opts.names ? 0 : codes[i];
    const name = opts.names ? opts.names[i] : encodingName(ip, font, code);
    let wx: number;
    let wy: number;
    if (type === 3) {
      [wx, wy] = type3Glyph(ip, g, font, fm, code, name, cp, opts.mode !== 'draw');
      if (opts.mode === 'path') ip.warn('charpath of a Type 3 font adds nothing to the path');
    } else {
      const gl = outlineGlyph(ip, font, name) as GlyphOutline;
      wx = gl.wx;
      wy = gl.wy;
      if (opts.mode !== 'measure' && gl.path.length) {
        const m = mul(fm, lin);
        m[4] = cp[0];
        m[5] = cp[1];
        for (const s of gl.path) glyphs.push(mapSeg(s, m));
      }
    }
    let [dx, dy] = opts.replace ? opts.replace(i) : applyDelta(fm, wx, wy);
    if (opts.extra) {
      const [ex, ey] = opts.extra(i, code);
      dx += ex;
      dy += ey;
    }
    ux += dx;
    uy += dy;
    const [ddx, ddy] = applyDelta(ctm, dx, dy);
    cp = [cp[0] + ddx, cp[1] + ddy];
    if (opts.between && i + 1 < n) {
      g.gs.cp = cp;
      opts.between(code, codes[i + 1]);
      if (g.gs.cp) cp = [g.gs.cp[0], g.gs.cp[1]];
    }
  }
  if (opts.mode === 'draw' && glyphs.length) {
    const saved = { path: g.gs.path, cp: g.gs.cp, start: g.gs.start };
    g.gs.path = glyphs;
    g.fill('nonzero', true);
    g.gs.path = saved.path;
    g.gs.cp = saved.cp;
    g.gs.start = saved.start;
  }
  if (opts.mode === 'path') {
    for (const s of glyphs) g.gs.path.push(s);
  }
  if (opts.mode !== 'measure') g.moveToDevice(cp[0], cp[1]);
  return [ux, uy];
}

function mapSeg(s: Segment, m: Matrix): Segment {
  switch (s.op) {
    case 'Z':
      return s;
    case 'C': {
      const [x1, y1] = apply(m, s.x1, s.y1);
      const [x2, y2] = apply(m, s.x2, s.y2);
      const [x, y] = apply(m, s.x, s.y);
      return { op: 'C', x1, y1, x2, y2, x, y };
    }
    default: {
      const [x, y] = apply(m, s.x, s.y);
      return { op: s.op, x, y };
    }
  }
}

/** Run a Type 3 glyph procedure at device point `cp`; its width in glyph space. */
function type3Glyph(ip: Interp, g: Graphics, font: PSDict, fm: Matrix, code: number, name: string, cp: [number, number], measureOnly: boolean): [number, number] {
  const st = fs(ip);
  if (st.t3depth > 8) throw new PSError('limitcheck', 'Type 3 glyphs nested too deeply');
  const bg = ip.dictGet(font, 'BuildGlyph');
  const bc = ip.dictGet(font, 'BuildChar');
  if (!bg && !bc) throw new PSError('invalidfont', 'a Type 3 font needs BuildGlyph or BuildChar');
  const saveWidth = st.t3width;
  st.t3width = null;
  st.t3depth++;
  g.gsave();
  if (measureOnly) g.measuring++;
  try {
    const ctm = g.gs.ctm;
    const m = mul(fm, [ctm[0], ctm[1], ctm[2], ctm[3], 0, 0]);
    m[4] = cp[0];
    m[5] = cp[1];
    g.gs.ctm = m;
    g.newPath();
    ip.push(font);
    if (bg) {
      ip.push(litName(name));
      ip.runNested(bg);
    } else {
      ip.push(int(code));
      ip.runNested(bc as PSObject);
    }
  } finally {
    if (measureOnly) g.measuring--;
    g.grestore();
    st.t3depth--;
  }
  const w: [number, number] = (st.t3width as [number, number] | null) ?? [0, 0];
  st.t3width = saveWidth;
  return w;
}

function popShowString(ip: Interp): Uint8Array {
  return strBytes(ip.popString());
}

/** Displacements from xshow/xyshow/yshow's number array. */
function displacements(o: PSObject): number[] {
  if (o.t === 'array') return numbers(o);
  if (o.t === 'string') {
    // An encoded number string (PLRM 3.14.5): homogeneous number arrays.
    const b = strBytes(o);
    if (b.length >= 4 && b[0] === 149) {
      const rep = b[1];
      const count = rep < 128 ? (b[2] << 8) | b[3] : b[2] | (b[3] << 8);
      const out: number[] = [];
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const little = rep >= 128;
      const r = rep % 128;
      for (let i = 0; i < count; i++) {
        if (r < 32) out.push(dv.getInt32(4 + 4 * i, little) / Math.pow(2, r));
        else if (r < 48) out.push(dv.getInt16(4 + 2 * i, little) / Math.pow(2, r - 32));
        else out.push(dv.getFloat32(4 + 4 * i, little));
      }
      return out;
    }
  }
  throw new PSError('typecheck', 'xshow needs a number array');
}

// ---- operators -----------------------------------------------------------------------------------------------

export function fontOperators(): Ops {
  return {
    findfont: (ip) => ip.push(findFont(ip, ip.pop())),
    definefont: (ip) => {
      const font = ip.popDict();
      const key = ip.pop();
      ip.push(defineFont(ip, key, font));
    },
    undefinefont: (ip) => {
      const key = ip.pop();
      const st = fs(ip);
      ip.dictUndef(st.dir, key);
    },
    scalefont: (ip) => {
      const s = ip.popNum();
      const f = ip.popDict();
      ip.push(transformFont(ip, f, scale(s, s)));
    },
    makefont: (ip) => {
      const m = numbers(ip.pop(), 6) as Matrix;
      const f = ip.popDict();
      ip.push(transformFont(ip, f, m));
    },
    setfont: (ip) => {
      gfx(ip).gs.font = ip.popDict();
    },
    currentfont: (ip) => ip.push(currentFontOf(ip)),
    rootfont: (ip) => ip.push(currentFontOf(ip)),
    selectfont: (ip) => {
      const top = ip.pop();
      const key = ip.pop();
      const f = findFont(ip, key);
      gfx(ip).gs.font = isNumber(top) ? transformFont(ip, f, scale(top.v, top.v)) : transformFont(ip, f, numbers(top, 6) as Matrix);
    },
    show: (ip) => void showText(ip, popShowString(ip), { mode: 'draw' }),
    ashow: (ip) => {
      const s = popShowString(ip);
      const [ax, ay] = ip.popNums(2);
      showText(ip, s, { mode: 'draw', extra: () => [ax, ay] });
    },
    widthshow: (ip) => {
      const s = popShowString(ip);
      const ch = ip.popInt();
      const [cx, cy] = ip.popNums(2);
      showText(ip, s, { mode: 'draw', extra: (_i, c) => (c === ch ? [cx, cy] : [0, 0]) });
    },
    awidthshow: (ip) => {
      const s = popShowString(ip);
      const [ax, ay] = ip.popNums(2);
      const ch = ip.popInt();
      const [cx, cy] = ip.popNums(2);
      showText(ip, s, { mode: 'draw', extra: (_i, c) => (c === ch ? [cx + ax, cy + ay] : [ax, ay]) });
    },
    xshow: (ip) => {
      const d = displacements(ip.pop());
      const s = popShowString(ip);
      showText(ip, s, { mode: 'draw', replace: (i) => [d[i] ?? 0, 0] });
    },
    yshow: (ip) => {
      const d = displacements(ip.pop());
      const s = popShowString(ip);
      showText(ip, s, { mode: 'draw', replace: (i) => [0, d[i] ?? 0] });
    },
    xyshow: (ip) => {
      const d = displacements(ip.pop());
      const s = popShowString(ip);
      showText(ip, s, { mode: 'draw', replace: (i) => [d[2 * i] ?? 0, d[2 * i + 1] ?? 0] });
    },
    kshow: (ip) => {
      const s = popShowString(ip);
      const proc = ip.pop();
      showText(ip, s, {
        mode: 'draw',
        between: (a, b) => {
          ip.push(int(a));
          ip.push(int(b));
          ip.runNested(proc);
        },
      });
    },
    cshow: (ip) => {
      // Calls the procedure for each character with its code and width; the procedure does the showing.
      const s = popShowString(ip);
      const proc = ip.pop();
      const font = currentFontOf(ip);
      const fm = fontMatrix(ip, font);
      for (const c of s) {
        const name = encodingName(ip, font, c);
        const gl = outlineGlyph(ip, font, name);
        const [wx, wy] = gl ? applyDelta(fm, gl.wx, gl.wy) : [0, 0];
        ip.push(int(c));
        ip.push(real(wx));
        ip.push(real(wy));
        ip.runNested(proc);
      }
    },
    glyphshow: (ip) => {
      const n = ip.pop();
      const name = nameOf(n);
      if (!name) throw new PSError('typecheck', 'glyphshow needs a name');
      showText(ip, new Uint8Array(1), { mode: 'draw', names: [name] });
    },
    stringwidth: (ip) => {
      const s = popShowString(ip);
      const [wx, wy] = showText(ip, s, { mode: 'measure' });
      ip.push(real(wx));
      ip.push(real(wy));
    },
    charpath: (ip) => {
      ip.popBool();
      const s = popShowString(ip);
      showText(ip, s, { mode: 'path' });
    },
    setcachedevice: (ip) => {
      const v = ip.popNums(6);
      fs(ip).t3width = [v[0], v[1]];
    },
    setcachedevice2: (ip) => {
      const v = ip.popNums(10);
      fs(ip).t3width = [v[0], v[1]];
    },
    setcharwidth: (ip) => {
      const v = ip.popNums(2);
      fs(ip).t3width = [v[0], v[1]];
    },
  };
}

export function installFonts(ip: Interp): void {
  const dir = ip.newDict(64, false);
  const gdir = ip.newDict(64, true);
  const st: FontState = { dir, gdir, nextId: 1, lastDefined: null, loading: new Set(), scaled: new Map(), t3width: null, t3depth: 0, files: new Map() };
  ip.ext.fonts = st;
  ip.defineSystem('FontDirectory', dir);
  ip.defineSystem('GlobalFontDirectory', gdir);
  ip.defineSystem('SharedFontDirectory', gdir);
  ip.defineOps(fontOperators());
  const hooks: FontHooks = {
    find: (ip2, key) => findFont(ip2, key),
    define: (ip2, key, font) => defineFont(ip2, key, font),
    undefine: (ip2, key) => ip2.dictUndef(fs(ip2).dir, key),
    names: (ip2) => [...fs(ip2).dir.d.map.values(), ...fs(ip2).gdir.d.map.values()].map((e) => e.k),
  };
  ip.ext.fontHooks = hooks;
}
