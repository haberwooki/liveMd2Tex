// Type 1 charstrings (Adobe Type 1 Font Format, chapter 6): a glyph program to an outline. Hints are read and
// dropped; flex (OtherSubrs 0-2) becomes its two curves, hint replacement (OtherSubr 3) runs as the font expects,
// and `seac` builds an accented glyph from two StandardEncoding glyphs.

import type { Segment } from '../displayList';
import { STANDARD_ENCODING } from './encodings';

export interface GlyphOutline {
  path: Segment[];
  /** Advance width (and height) in glyph space. */
  wx: number;
  wy: number;
}

export interface Type1Source {
  /** Decrypted charstring of a glyph name, or null. */
  charstring(name: string): Uint8Array | null;
  /** Decrypted Subrs entry, or null. */
  subr(i: number): Uint8Array | null;
}

class CharstringError extends Error {}

export function runCharstring(src: Type1Source, name: string, depth = 0): GlyphOutline | null {
  const cs = src.charstring(name);
  if (!cs) return null;
  const path: Segment[] = [];
  let x = 0;
  let y = 0;
  let wx = 0;
  let wy = 0;
  let open = false;
  const stack: number[] = [];
  let ps: number[] = [];
  let flexing = false;
  let flex: [number, number][] = [];
  let ended = false;
  let calls = 0;
  const seacBox: { v: number[] | null } = { v: null };

  const moveTo = (nx: number, ny: number): void => {
    x = nx;
    y = ny;
    if (flexing) {
      flex.push([x, y]);
      return;
    }
    if (open) path.push({ op: 'Z' });
    open = false;
    const last = path[path.length - 1];
    if (last && last.op === 'M') path.pop();
    path.push({ op: 'M', x, y });
  };
  const lineTo = (nx: number, ny: number): void => {
    ensureStart();
    x = nx;
    y = ny;
    path.push({ op: 'L', x, y });
    open = true;
  };
  const curveTo = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
    ensureStart();
    x = x3;
    y = y3;
    path.push({ op: 'C', x1, y1, x2, y2, x, y });
    open = true;
  };
  function ensureStart(): void {
    const last = path[path.length - 1];
    if (!last || last.op === 'Z') path.push({ op: 'M', x, y });
  }

  const exec = (code: Uint8Array, level: number): boolean => {
    if (level > 16) throw new CharstringError('subroutines nested too deeply');
    let i = 0;
    while (i < code.length) {
      if (++calls > 100000) throw new CharstringError('charstring runs too long');
      const v = code[i++];
      if (v >= 32) {
        let n: number;
        if (v <= 246) n = v - 139;
        else if (v <= 250) n = (v - 247) * 256 + code[i++] + 108;
        else if (v <= 254) n = -(v - 251) * 256 - code[i++] - 108;
        else {
          n = (code[i] << 24) | (code[i + 1] << 16) | (code[i + 2] << 8) | code[i + 3];
          i += 4;
        }
        if (stack.length < 64) stack.push(n);
        continue;
      }
      switch (v) {
        case 1: // hstem
        case 3: // vstem
          stack.length = 0;
          break;
        case 4: // vmoveto
          moveTo(x, y + (stack.pop() ?? 0));
          stack.length = 0;
          break;
        case 5: // rlineto
          lineTo(x + (stack[0] ?? 0), y + (stack[1] ?? 0));
          stack.length = 0;
          break;
        case 6: // hlineto
          lineTo(x + (stack[0] ?? 0), y);
          stack.length = 0;
          break;
        case 7: // vlineto
          lineTo(x, y + (stack[0] ?? 0));
          stack.length = 0;
          break;
        case 8: {
          // rrcurveto
          const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = stack;
          const x1 = x + a;
          const y1 = y + b;
          const x2 = x1 + c;
          const y2 = y1 + d;
          curveTo(x1, y1, x2, y2, x2 + e, y2 + f);
          stack.length = 0;
          break;
        }
        case 9: // closepath
          if (open) path.push({ op: 'Z' });
          open = false;
          stack.length = 0;
          break;
        case 10: {
          // callsubr
          const n = stack.pop() ?? -1;
          const s = src.subr(n);
          if (s && exec(s, level + 1)) return true;
          break;
        }
        case 11: // return
          return false;
        case 13: // hsbw
          x = stack[0] ?? 0;
          y = 0;
          wx = stack[1] ?? 0;
          wy = 0;
          stack.length = 0;
          break;
        case 14: // endchar
          if (open) path.push({ op: 'Z' });
          open = false;
          ended = true;
          return true;
        case 21: // rmoveto
          moveTo(x + (stack[0] ?? 0), y + (stack[1] ?? 0));
          stack.length = 0;
          break;
        case 22: // hmoveto
          moveTo(x + (stack[0] ?? 0), y);
          stack.length = 0;
          break;
        case 30: {
          // vhcurveto
          const [a = 0, b = 0, c = 0, d = 0] = stack;
          const x1 = x;
          const y1 = y + a;
          const x2 = x1 + b;
          const y2 = y1 + c;
          curveTo(x1, y1, x2, y2, x2 + d, y2);
          stack.length = 0;
          break;
        }
        case 31: {
          // hvcurveto
          const [a = 0, b = 0, c = 0, d = 0] = stack;
          const x1 = x + a;
          const y1 = y;
          const x2 = x1 + b;
          const y2 = y1 + c;
          curveTo(x1, y1, x2, y2, x2, y2 + d);
          stack.length = 0;
          break;
        }
        case 12: {
          const e = code[i++];
          switch (e) {
            case 0: // dotsection
            case 1: // vstem3
            case 2: // hstem3
              stack.length = 0;
              break;
            case 6: // seac
              seacBox.v = stack.slice(0, 5);
              stack.length = 0;
              ended = true;
              return true;
            case 7: // sbw
              x = stack[0] ?? 0;
              y = stack[1] ?? 0;
              wx = stack[2] ?? 0;
              wy = stack[3] ?? 0;
              stack.length = 0;
              break;
            case 12: {
              // div
              const b = stack.pop() ?? 1;
              const a = stack.pop() ?? 0;
              stack.push(b === 0 ? 0 : a / b);
              break;
            }
            case 16: {
              // callothersubr
              const which = stack.pop() ?? -1;
              const n = stack.pop() ?? 0;
              const args = stack.splice(Math.max(0, stack.length - n), n);
              if (which === 1) {
                flexing = true;
                flex = [];
              } else if (which === 2) {
                // the point was recorded by the rmoveto before it
              } else if (which === 0) {
                flexing = false;
                // Seven points: a reference point, then two curves.
                const p = flex;
                if (p.length >= 7) {
                  // The current point was moved by each rmoveto; draw from where the flex started.
                  const [sx, sy] = flexStart;
                  x = sx;
                  y = sy;
                  curveTo(p[1][0], p[1][1], p[2][0], p[2][1], p[3][0], p[3][1]);
                  curveTo(p[4][0], p[4][1], p[5][0], p[5][1], p[6][0], p[6][1]);
                }
                ps = [x, y];
              } else if (which === 3) {
                ps = [3];
              } else {
                ps = args.slice();
              }
              if (which === 1) flexStart = [x, y];
              break;
            }
            case 17: // pop
              stack.push(ps.length ? (ps.shift() as number) : 0);
              break;
            case 33: // setcurrentpoint
              x = stack[0] ?? x;
              y = stack[1] ?? y;
              stack.length = 0;
              break;
            default:
              stack.length = 0;
          }
          break;
        }
        default:
          stack.length = 0;
      }
    }
    return false;
  };
  let flexStart: [number, number] = [0, 0];
  try {
    exec(cs, 0);
  } catch (e) {
    if (e instanceof CharstringError) return { path, wx, wy };
    if (e instanceof RangeError || e instanceof TypeError) return { path, wx, wy };
    throw e;
  }
  void ended;
  const seac = seacBox.v;
  if (seac && depth < 2) {
    const [asb, adx, ady, bchar, achar] = seac;
    const base = runCharstring(src, STANDARD_ENCODING[bchar] ?? '.notdef', depth + 1);
    const accent = runCharstring(src, STANDARD_ENCODING[achar] ?? '.notdef', depth + 1);
    const out: Segment[] = base ? base.path.slice() : [];
    if (accent) {
      // The accent's origin sits at (adx - asb, ady) from the base's origin (Type 1 spec, seac).
      const dx = adx - asb;
      const dy = ady;
      for (const s of accent.path) {
        if (s.op === 'Z') out.push(s);
        else if (s.op === 'C') out.push({ op: 'C', x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy, x: s.x + dx, y: s.y + dy });
        else out.push({ op: s.op, x: s.x + dx, y: s.y + dy });
      }
    }
    return { path: out, wx, wy };
  }
  return { path, wx, wy };
}
