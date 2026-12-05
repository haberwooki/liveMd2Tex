// Glyph outlines for SVG text drawn as paths. The converter asks a TextOutliner for each character's outline and
// advance; fonts come from ConvertLimits.fonts (see fonts/).

import type { Segment } from '../displayList';
import type { ComputedStyle } from './style';

/** A glyph at a font size of 1: the outline in em units with y down (SVG's direction), and the advance width. */
export interface Glyph {
  path: Segment[];
  advance: number;
}

export interface TextOutliner {
  /** The glyph for one character in a style's font, or undefined (the caller advances by half an em). */
  glyph(ch: string, style: ComputedStyle, warn: (key: string, message: string) => void): Glyph | undefined;
}
