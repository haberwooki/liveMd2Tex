// Chooses a font for SVG text from the fonts the caller supplies (ConvertLimits.fonts: Type 1 .pfb/.pfa or
// OpenType/TrueType files) and returns glyph outlines at a size of one em.
//
// A font-family list is matched in order: first by family, full or PostScript name; then by kind, so that Times,
// Helvetica, Arial, Courier, Palatino, Bookman and the generic families (serif, sans-serif, monospace, cursive)
// find their TeX Gyre (or URW) equivalents; else sans-serif is used, with a note. Within a family the closest
// weight and the right slant win. Fonts are read only when text needs them.

import type { ComputedStyle } from '../style';
import type { Glyph, TextOutliner } from '../outline';
import { FontError, type OutlineFont } from './font';
import { isSfnt, readSfnt } from './sfnt';
import { isType1, readType1 } from './type1';

type Kind = 'symbol' | 'dingbats' | 'mono' | 'adventor' | 'sans' | 'pagella' | 'bonum' | 'schola' | 'chorus' | 'serif';

/**
 * Family-name patterns by kind, tried in this order (symbol fonts first, sans-serif before serif, sans mono before
 * sans). Symbol and ZapfDingbats find URW's Standard Symbols L and Dingbats, whose names differ.
 */
const KINDS: [Kind, RegExp][] = [
  ['symbol', /^symbol$|standard ?symbols/],
  ['dingbats', /dingbats/],
  ['mono', /mono|courier|consolas|menlo|monaco|cursor|typewriter|\bcode\b/],
  ['adventor', /avant ?garde|adventor|century ?gothic/],
  ['sans', /sans|helvetica|arial|heros|verdana|tahoma|calibri|segoe|roboto|\binter\b|lato|frutiger|univers|futura|swiss/],
  ['pagella', /palatino|pagella|book ?antiqua|palladio/],
  ['bonum', /bookman|bonum/],
  ['schola', /schoolbook|schola|century/],
  ['chorus', /chancery|chorus|cursive/],
  ['serif', /serif|times|termes|roman|georgia|cambria|garamond|minion|computer ?modern/],
];

function kindOf(name: string): Kind | undefined {
  const n = name.toLowerCase();
  for (const [k, re] of KINDS) if (re.test(n)) return k;
  return undefined;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/["'\s_-]/g, '');
}

interface Entry {
  key: string;
  bytes: Uint8Array;
  font?: OutlineFont;
  failed?: string;
}

/**
 * The fonts read from one set of font files, kept while the set lives: a converter thread is given one set and
 * converts many figures with it, and reading thirty Type 1 fonts again for each figure would cost most of its time.
 * A font is only read, never changed, after this.
 */
const readSets = new WeakMap<ReadonlyMap<string, Uint8Array>, Entry[]>();

function readAll(fonts: ReadonlyMap<string, Uint8Array>): Entry[] {
  let entries = readSets.get(fonts);
  if (!entries) {
    entries = [...fonts].map(([key, bytes]) => ({ key, bytes }));
    for (const e of entries) {
      try {
        if (isType1(e.bytes)) e.font = readType1(e.bytes);
        else if (isSfnt(e.bytes)) e.font = readSfnt(e.bytes);
        else e.failed = 'not a Type 1, OpenType or TrueType font';
      } catch (err) {
        e.failed = err instanceof FontError ? err.message : String(err);
      }
    }
    readSets.set(fonts, entries);
  }
  return entries;
}

export function fontOutliner(fonts: ReadonlyMap<string, Uint8Array> | undefined): TextOutliner | undefined {
  if (!fonts || !fonts.size) return undefined;
  let all: OutlineFont[] | undefined;
  const load = (warn: (key: string, message: string) => void): OutlineFont[] => {
    if (!all) {
      const entries = readAll(fonts);
      for (const e of entries) {
        if (e.failed) warn(`font:${e.key}`, `the font ${e.key} cannot be used: ${e.failed}`);
      }
      all = entries.filter((e) => e.font).map((e) => e.font as OutlineFont);
    }
    return all;
  };
  const choice = new Map<string, OutlineFont | null>();

  const best = (cands: OutlineFont[], weight: number, italic: boolean): OutlineFont | undefined => {
    let pick: OutlineFont | undefined;
    let score = Infinity;
    for (const f of cands) {
      const s = Math.abs(f.weight - weight) + (f.italic === italic ? 0 : 1000);
      if (s < score) {
        score = s;
        pick = f;
      }
    }
    return pick;
  };

  const choose = (style: ComputedStyle, warn: (key: string, message: string) => void): OutlineFont | undefined => {
    const key = `${style.fontFamily}|${style.fontWeight}|${style.fontStyle}`;
    const hit = choice.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const all = load(warn);
    const italic = style.fontStyle !== 'normal';
    const families = style.fontFamily.split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    let pick: OutlineFont | undefined;
    for (const fam of families) {
      const n = norm(fam);
      const exact = all.filter((f) => norm(f.family) === n || norm(f.fullName) === n || norm(f.postscriptName) === n);
      if (exact.length) {
        pick = best(exact, style.fontWeight, italic);
        break;
      }
      const k = kindOf(fam);
      const same = k ? all.filter((f) => kindOf(f.family) === k || kindOf(f.postscriptName) === k) : [];
      if (same.length) {
        pick = best(same, style.fontWeight, italic);
        if (pick && !/^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/i.test(fam)) {
          warn(`fontsub:${fam}`, `the font "${fam}" is not available; its text is drawn with ${pick.family}`);
        }
        break;
      }
    }
    if (!pick) {
      const sans = all.filter((f) => kindOf(f.family) === 'sans');
      pick = best(sans.length ? sans : all, style.fontWeight, italic);
      if (pick) warn(`fontfallback:${style.fontFamily}`, `no font matches "${style.fontFamily}"; its text is drawn with ${pick.family}`);
    }
    choice.set(key, pick ?? null);
    return pick;
  };

  const glyphCache = new Map<OutlineFont, Map<number, Glyph | null>>();
  return {
    glyph(ch: string, style: ComputedStyle, warn: (key: string, message: string) => void): Glyph | undefined {
      const font = choose(style, warn);
      if (!font) {
        warn('nofont', 'text is not drawn: none of the supplied fonts can be read');
        return undefined;
      }
      const cp = ch.codePointAt(0) ?? 32;
      let cache = glyphCache.get(font);
      if (!cache) glyphCache.set(font, (cache = new Map()));
      const hit = cache.get(cp);
      if (hit !== undefined) return hit ?? undefined;
      let g: Glyph | undefined;
      try {
        const raw = font.glyph(cp === 0xa0 ? 32 : cp);
        if (raw) {
          const s = 1 / font.unitsPerEm;
          g = {
            advance: raw.advance * s,
            path: raw.path.map((p) => {
              if (p.op === 'Z') return p;
              if (p.op === 'C') return { op: 'C', x1: p.x1 * s, y1: -p.y1 * s, x2: p.x2 * s, y2: -p.y2 * s, x: p.x * s, y: -p.y * s };
              return { op: p.op, x: p.x * s, y: -p.y * s };
            }),
          };
        } else if (cp !== 32) {
          warn(`glyph:${font.postscriptName}:${cp}`, `the character "${ch}" (U+${cp.toString(16).toUpperCase().padStart(4, '0')}) is not in ${font.family}; it is left out`);
        }
      } catch (e) {
        warn(`fontfail:${font.postscriptName}`, `${font.family} cannot be drawn: ${e instanceof Error ? e.message : String(e)}`);
      }
      cache.set(cp, g ?? null);
      return g;
    },
  };
}
