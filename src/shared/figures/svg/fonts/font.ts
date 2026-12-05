// What the outliner needs from a font file, whatever its format.

import type { Segment } from '../../displayList';

export interface FontGlyph {
  /** The outline in font units, y up (the font's own direction). */
  path: Segment[];
  /** Advance width in font units. */
  advance: number;
}

export interface OutlineFont {
  /** Family name as the font gives it ("TeX Gyre Heros"). */
  family: string;
  /** Full name and PostScript name, for matching a requested family. */
  fullName: string;
  postscriptName: string;
  /** CSS weight 100..900. */
  weight: number;
  italic: boolean;
  /** Font units per em (1000 for most Type 1 fonts). */
  unitsPerEm: number;
  /** The glyph for a Unicode code point, or undefined when the font has none. */
  glyph(cp: number): FontGlyph | undefined;
}

/** A broken or unsupported font file. */
export class FontError extends Error {}

/** A CSS weight from a Type 1 /Weight string or a style name. */
export function weightFromName(s: string): number {
  const t = s.toLowerCase().replace(/[\s_-]/g, '');
  if (/thin|hairline/.test(t)) return 100;
  if (/extralight|ultralight/.test(t)) return 200;
  if (/semibold|demibold|demi/.test(t)) return 600;
  if (/extrabold|ultrabold/.test(t)) return 800;
  if (/black|heavy/.test(t)) return 900;
  if (/bold/.test(t)) return 700;
  if (/medium/.test(t)) return 500;
  if (/light/.test(t)) return 300;
  return 400;
}
