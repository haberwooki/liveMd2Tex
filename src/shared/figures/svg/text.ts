// SVG text content: the characters of a <text> element with their styles and the positions its x, y, dx, dy and
// rotate attributes give them (SVG 1.1 section 10), split into text chunks (a chunk starts at each absolutely
// positioned character, and is what text-anchor aligns). White space follows CSS as browsers do: newlines and tabs
// become spaces, and runs of spaces collapse unless xml:space="preserve".

import type { ComputedStyle } from './style';
import { parseLength, type Viewport } from './style';
import { LimitError } from './budget';
import type { XmlElement } from './xml';

export interface TextChar {
  ch: string;
  style: ComputedStyle;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  rotate?: number;
}

export interface TextChunk {
  chars: TextChar[];
  /** The chunk's start point: its first character's absolute position (or where the previous chunk left off). */
  x?: number;
  y?: number;
}

export interface TextHooks {
  /** The computed style of a tspan (or other text child) from its parent's. */
  styleOf(el: XmlElement, parent: ComputedStyle): ComputedStyle;
  warnOnce(key: string, message: string, line?: number): void;
  tick(): void;
  /** Counts bytes against the memory budget. */
  charge(bytes: number): void;
}

/** Characters one <text> element may hold. */
export const MAX_TEXT_CHARS = 100_000;
/** Rough bytes of one collected character and its copies in layout. */
const CHAR_BYTES = 160;

function lengthList(v: string | undefined, percentOf: number, fontSize: number): (number | undefined)[] | undefined {
  if (v === undefined) return undefined;
  const parts = v.trim().split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return undefined;
  return parts.map((p) => parseLength(p, percentOf, fontSize));
}

function numberList(v: string | undefined): number[] | undefined {
  if (v === undefined) return undefined;
  const parts = v.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  return parts.length && parts.every(Number.isFinite) ? parts : undefined;
}

/** Collects the characters of a <text> element. `style` is the text element's computed style. */
export function collectText(text: XmlElement, style: ComputedStyle, vp: Viewport, hooks: TextHooks): TextChar[] {
  const chars: TextChar[] = [];
  let lastWasSpace = true; // collapse leading spaces
  const walk = (el: XmlElement, st: ComputedStyle, preserve: boolean): void => {
    const start = chars.length;
    const space = el.attrs.get('xml:space');
    const keep = space === 'preserve' ? true : space === 'default' ? false : preserve;
    for (const c of el.children) {
      hooks.tick();
      if (c.kind === 'text') {
        for (const raw of c.text) {
          let ch = raw === '\n' || raw === '\r' || raw === '\t' ? ' ' : raw;
          if (!keep) {
            if (ch === ' ' && lastWasSpace) continue;
            if (raw === '\r') continue;
          }
          if (keep && raw === '\r') ch = ' ';
          if (chars.length >= MAX_TEXT_CHARS) throw new LimitError(`a <text> element holds more than ${MAX_TEXT_CHARS} characters`, el.line);
          if ((chars.length & 255) === 0) {
            hooks.tick();
            hooks.charge(CHAR_BYTES * 256);
          }
          chars.push({ ch, style: st });
          lastWasSpace = ch === ' ';
        }
        continue;
      }
      const name = c.name;
      if (name === 'tspan' || name === 'a') {
        const cs = hooks.styleOf(c, st);
        if (!cs.display) continue;
        walk(c, cs, keep);
      } else if (name === 'textPath') {
        hooks.warnOnce('textPath', 'text on a path (<textPath>) is not drawn', c.line);
      } else if (name === 'tref') {
        hooks.warnOnce('tref', '<tref> is not supported; its text is left out', c.line);
      } else if (name === 'title' || name === 'desc' || name === 'metadata') {
        // not drawn
      } else if (/^animate|^set$/.test(name)) {
        hooks.warnOnce('animation', 'animation is ignored; the figure shows its static state', c.line);
      }
    }
    // Position attributes: values go to this element's characters in order, unless a descendant set them already.
    const count = chars.length - start;
    if (!count) return;
    const fs = st.fontSize;
    const lists: [keyof TextChar, (number | undefined)[] | undefined][] = [
      ['x', lengthList(el.attrs.get('x'), vp.w, fs)],
      ['y', lengthList(el.attrs.get('y'), vp.h, fs)],
      ['dx', lengthList(el.attrs.get('dx'), vp.w, fs)],
      ['dy', lengthList(el.attrs.get('dy'), vp.h, fs)],
      ['rotate', numberList(el.attrs.get('rotate'))],
    ];
    for (const [key, list] of lists) {
      if (!list) continue;
      for (let i = 0; i < count && i < list.length; i++) {
        const c = chars[start + i] as unknown as Record<string, number | undefined>;
        if (c[key] === undefined && list[i] !== undefined) c[key] = list[i];
      }
      // The last rotate value applies to all remaining characters.
      if (key === 'rotate' && list.length < count) {
        const last = list[list.length - 1];
        for (let i = list.length; i < count; i++) {
          const c = chars[start + i];
          if (c.rotate === undefined) c.rotate = last;
        }
      }
    }
  };
  walk(text, style, false);
  // Trailing spaces go (unless preserved: then the last character's style decides; keep it simple and drop only
  // collapsed ones).
  while (chars.length && chars[chars.length - 1].ch === ' ' && text.attrs.get('xml:space') !== 'preserve') chars.pop();
  return chars;
}

/** Splits characters into chunks at absolutely positioned characters. */
export function chunksOf(chars: TextChar[]): TextChunk[] {
  const out: TextChunk[] = [];
  for (const c of chars) {
    if (!out.length || c.x !== undefined || c.y !== undefined) out.push({ chars: [c], x: c.x, y: c.y });
    else out[out.length - 1].chars.push(c);
  }
  return out;
}
