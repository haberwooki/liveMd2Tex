// A Type 1 font reader (Adobe Type 1 Font Format, 1990): .pfb segments or .pfa hex, eexec and charstring
// decryption, the private dictionary's Subrs and CharStrings, and a charstring interpreter with flex and hint
// replacement (othersubrs 0 to 3) and seac accents. Hints are read and ignored: outlines are drawn unhinted.

import type { Segment } from '../../displayList';
import { FontError, weightFromName, type FontGlyph, type OutlineFont } from './font';
import { STANDARD_ENCODING, glyphNamesFor } from './glyphNames';

export function isType1(b: Uint8Array): boolean {
  if (b.length > 6 && b[0] === 0x80 && b[1] === 0x01) return true;
  const head = String.fromCharCode(...b.subarray(0, Math.min(b.length, 32)));
  return head.startsWith('%!PS-AdobeFont') || head.startsWith('%!FontType1');
}

function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

function decrypt(b: Uint8Array, key: number, skip: number): Uint8Array {
  let r = key;
  const out = new Uint8Array(Math.max(0, b.length - skip));
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    const p = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= skip) out[i - skip] = p;
  }
  return out;
}

/** Splits a font file into its cleartext and its (still encrypted) binary part. */
function segments(b: Uint8Array): { clear: string; encrypted: Uint8Array } {
  if (b[0] === 0x80) {
    let clear = '';
    const parts: Uint8Array[] = [];
    let pos = 0;
    while (pos + 6 <= b.length && b[pos] === 0x80) {
      const type = b[pos + 1];
      if (type === 3) break;
      // Unsigned: a negative length would step backwards for ever.
      const len = (b[pos + 2] | (b[pos + 3] << 8) | (b[pos + 4] << 16) | (b[pos + 5] << 24)) >>> 0;
      if (len > b.length - pos - 6) throw new FontError('a .pfb segment is longer than the file');
      const data = b.subarray(pos + 6, pos + 6 + len);
      if (type === 1) clear += latin1(data);
      else if (type === 2) parts.push(data);
      else throw new FontError('a .pfb segment of an unknown type');
      pos += 6 + len;
    }
    const total = parts.reduce((a, p) => a + p.length, 0);
    const encrypted = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
      encrypted.set(p, o);
      o += p.length;
    }
    return { clear, encrypted };
  }
  // .pfa: cleartext up to "eexec", then hex (or binary) data.
  const s = latin1(b);
  const at = s.indexOf('eexec');
  if (at < 0) throw new FontError('no eexec section');
  let pos = at + 5;
  while (pos < b.length && (b[pos] === 13 || b[pos] === 10 || b[pos] === 32 || b[pos] === 9)) pos++;
  const isHex = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
  if ([0, 1, 2, 3].every((i) => isHex(b[pos + i]))) {
    const out: number[] = [];
    let hi = -1;
    for (let i = pos; i < b.length; i++) {
      const c = b[i];
      if (!isHex(c)) {
        if (c === 32 || c === 10 || c === 13 || c === 9) continue;
        break;
      }
      const v = c <= 57 ? c - 48 : (c | 32) - 87;
      if (hi < 0) hi = v;
      else {
        out.push((hi << 4) | v);
        hi = -1;
      }
    }
    return { clear: s.slice(0, at), encrypted: new Uint8Array(out) };
  }
  return { clear: s.slice(0, at), encrypted: b.subarray(pos) };
}

class Tokens {
  constructor(
    readonly s: string,
    public pos: number,
  ) {}

  next(): string | undefined {
    const s = this.s;
    while (this.pos < s.length && /\s/.test(s[this.pos])) this.pos++;
    if (this.pos >= s.length) return undefined;
    const start = this.pos;
    while (this.pos < s.length && !/\s/.test(s[this.pos])) this.pos++;
    return s.slice(start, this.pos);
  }

  /** Reads `n RD ` and the n bytes after it. */
  binary(bytes: Uint8Array, nTok: string | undefined): Uint8Array | undefined {
    const n = Number(nTok);
    const rd = this.next();
    if (!Number.isInteger(n) || n < 0 || rd === undefined) return undefined;
    const start = this.pos + 1;
    if (start + n > bytes.length) return undefined;
    this.pos = start + n;
    return bytes.subarray(start, start + n);
  }
}

export function readType1(file: Uint8Array): OutlineFont {
  const { clear, encrypted } = segments(file);
  if (!clear.includes('/FontName')) throw new FontError('not a Type 1 font');
  const str = (re: RegExp): string | undefined => re.exec(clear)?.[1];
  const fontName = str(/\/FontName\s*\/(\S+)/) ?? '';
  const family = str(/\/FamilyName\s*\(([^)]*)\)/) ?? fontName;
  const fullName = str(/\/FullName\s*\(([^)]*)\)/) ?? fontName;
  const weightName = str(/\/Weight\s*\(([^)]*)\)/) ?? fullName;
  const italicAngle = Number(str(/\/ItalicAngle\s+(-?[\d.]+)/) ?? '0');
  const fm = (str(/\/FontMatrix\s*\[([^\]]*)\]/) ?? '0.001 0 0 0.001 0 0').trim().split(/\s+/).map(Number);
  const unitsPerEm = fm[0] > 0 ? 1 / fm[0] : 1000;
  // Encoding: StandardEncoding or `dup code /name put` entries.
  let encoding: string[] = STANDARD_ENCODING;
  if (!/\/Encoding\s+StandardEncoding/.test(clear)) {
    encoding = new Array(256).fill('.notdef');
    for (const m of clear.matchAll(/dup\s+(\d+)\s*\/([^\s/]+)\s+put/g)) {
      const c = Number(m[1]);
      if (c < 256) encoding[c] = m[2];
    }
  }
  // The private part is decrypted and read on the first glyph asked for.
  let parsed: { glyphByName: (name: string, depth?: number) => FontGlyph | undefined; has: (name: string) => boolean } | undefined;
  const load = (): NonNullable<typeof parsed> => {
    if (parsed) return parsed;
    const priv = decrypt(encrypted, 55665, 4);
    const ps = latin1(priv);
    const lenIV = Number(/\/lenIV\s+(-?\d+)/.exec(ps)?.[1] ?? '4');
    const subrs: Uint8Array[] = [];
    const subrsAt = ps.indexOf('/Subrs');
    if (subrsAt >= 0) {
      const t = new Tokens(ps, subrsAt + 6);
      t.next(); // count
      t.next(); // array
      for (;;) {
        const save = t.pos;
        const tok = t.next();
        if (tok === 'dup') {
          const i = Number(t.next());
          const bin = t.binary(priv, t.next());
          if (!bin || !Number.isInteger(i) || i < 0 || i > 65535) break;
          subrs[i] = bin;
        } else if (tok === 'NP' || tok === '|' || tok === 'noaccess' || tok === 'put') continue;
        else {
          t.pos = save;
          break;
        }
      }
    }
    const charStrings = new Map<string, Uint8Array>();
    const csAt = ps.indexOf('/CharStrings');
    if (csAt < 0) throw new FontError('the font has no CharStrings');
    const t = new Tokens(ps, csAt + 12);
    for (let guard = 0; guard < 8; guard++) if (t.next() === 'begin') break;
    for (;;) {
      const tok = t.next();
      if (tok === undefined || tok === 'end') break;
      if (tok[0] !== '/') continue;
      const bin = t.binary(priv, t.next());
      if (!bin) break;
      charStrings.set(tok.slice(1), bin);
    }
    const decode = (b: Uint8Array): Uint8Array => (lenIV < 0 ? b : decrypt(b, 4330, lenIV));
    const plainSubrs = subrs.map((x) => (x ? decode(x) : x));
    const cache = new Map<string, FontGlyph | null>();

    const glyphByName = (name: string, depth = 0): FontGlyph | undefined => {
      const hit = cache.get(name);
      if (hit !== undefined) return hit ?? undefined;
      const cs = charStrings.get(name);
      let g: FontGlyph | undefined;
      if (cs) g = interpret(decode(cs), plainSubrs, (code) => (depth < 2 ? glyphByName(STANDARD_ENCODING[code] ?? '.notdef', depth + 1) : undefined));
      cache.set(name, g ?? null);
      return g;
    };
    parsed = { glyphByName, has: (n: string) => charStrings.has(n) };
    return parsed;
  };
  const byCode = new Map<number, string>();
  encoding.forEach((n, c) => n !== '.notdef' && byCode.set(c, n));

  return {
    family,
    fullName,
    postscriptName: fontName,
    weight: weightFromName(weightName),
    italic: italicAngle !== 0 || /italic|oblique/i.test(fullName),
    unitsPerEm,
    glyph(cp: number): FontGlyph | undefined {
      const f = load();
      for (const n of glyphNamesFor(cp)) if (f.has(n)) return f.glyphByName(n);
      // A font with its own encoding (symbol fonts): the character code itself.
      const n = cp < 256 ? byCode.get(cp) : undefined;
      return n ? f.glyphByName(n) : undefined;
    },
  };
}

/** Runs a Type 1 charstring. `accent` finds StandardEncoding glyphs for seac. */
function interpret(cs: Uint8Array, subrs: Uint8Array[], accent: (code: number) => FontGlyph | undefined): FontGlyph | undefined {
  const path: Segment[] = [];
  const stack: number[] = [];
  let ps: number[] = [];
  let x = 0;
  let y = 0;
  let advance = 0;
  let open = false;
  let flexing = false;
  let flex: [number, number][] = [];
  let ended = false;
  let calls = 0;
  const moveTo = (nx: number, ny: number): void => {
    x = nx;
    y = ny;
    if (flexing) {
      flex.push([x, y]);
      return;
    }
    const last = path[path.length - 1];
    if (open && last?.op === 'M') path.pop(); // a moveto right after a moveto replaces it
    else if (open) path.push({ op: 'Z' });
    path.push({ op: 'M', x, y });
    open = true;
  };
  const lineTo = (nx: number, ny: number): void => {
    if (!open) {
      path.push({ op: 'M', x, y });
      open = true;
    }
    x = nx;
    y = ny;
    path.push({ op: 'L', x, y });
  };
  const curveTo = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
    if (!open) {
      path.push({ op: 'M', x, y });
      open = true;
    }
    x = x3;
    y = y3;
    path.push({ op: 'C', x1, y1, x2, y2, x: x3, y: y3 });
  };

  const run = (b: Uint8Array, depth: number): void => {
    if (depth > 10) throw new FontError('subroutines nest too deep');
    let i = 0;
    while (i < b.length && !ended) {
      if (++calls > 100_000) throw new FontError('a charstring runs too long');
      const v = b[i++];
      if (v >= 32) {
        if ((v >= 247 && i >= b.length) || (v === 255 && i + 4 > b.length)) throw new FontError('a charstring ends inside a number');
        if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + b[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - b[i++] - 108);
        else {
          stack.push(((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >> 0);
          i += 4;
        }
        if (stack.length > 64) throw new FontError('the charstring stack overflows');
        continue;
      }
      const a = (k: number): number => stack[k] ?? 0;
      switch (v) {
        case 13: // hsbw
          x = a(0);
          y = 0;
          advance = a(1);
          stack.length = 0;
          break;
        case 21: // rmoveto
          moveTo(x + a(0), y + a(1));
          stack.length = 0;
          break;
        case 22: // hmoveto
          moveTo(x + a(0), y);
          stack.length = 0;
          break;
        case 4: // vmoveto
          moveTo(x, y + a(0));
          stack.length = 0;
          break;
        case 5:
          lineTo(x + a(0), y + a(1));
          stack.length = 0;
          break;
        case 6:
          lineTo(x + a(0), y);
          stack.length = 0;
          break;
        case 7:
          lineTo(x, y + a(0));
          stack.length = 0;
          break;
        case 8: {
          const x1 = x + a(0);
          const y1 = y + a(1);
          const x2 = x1 + a(2);
          const y2 = y1 + a(3);
          curveTo(x1, y1, x2, y2, x2 + a(4), y2 + a(5));
          stack.length = 0;
          break;
        }
        case 30: {
          // vhcurveto
          const x1 = x;
          const y1 = y + a(0);
          const x2 = x1 + a(1);
          const y2 = y1 + a(2);
          curveTo(x1, y1, x2, y2, x2 + a(3), y2);
          stack.length = 0;
          break;
        }
        case 31: {
          // hvcurveto
          const x1 = x + a(0);
          const y1 = y;
          const x2 = x1 + a(1);
          const y2 = y1 + a(2);
          curveTo(x1, y1, x2, y2, x2, y2 + a(3));
          stack.length = 0;
          break;
        }
        case 9: // closepath
          if (open) path.push({ op: 'Z' });
          open = false;
          stack.length = 0;
          break;
        case 10: {
          const n = stack.pop() ?? -1;
          const s = subrs[n];
          if (s) run(s, depth + 1);
          break;
        }
        case 11:
          return;
        case 14: // endchar
          ended = true;
          stack.length = 0;
          break;
        case 1:
        case 3:
          stack.length = 0;
          break;
        case 12: {
          const e = b[i++];
          switch (e) {
            case 7: // sbw
              x = a(0);
              y = a(1);
              advance = a(2);
              stack.length = 0;
              break;
            case 6: {
              // seac: asb adx ady bchar achar
              const [asb, adx, ady, bchar, achar] = [a(0), a(1), a(2), a(3), a(4)];
              stack.length = 0;
              const base = accent(bchar);
              const acc = accent(achar);
              if (open) path.push({ op: 'Z' });
              open = false;
              if (base) for (const seg of base.path) path.push(seg);
              if (acc) {
                const dx = adx - asb;
                for (const s of acc.path) {
                  if (s.op === 'Z') path.push(s);
                  else if (s.op === 'C') path.push({ op: 'C', x1: s.x1 + dx, y1: s.y1 + ady, x2: s.x2 + dx, y2: s.y2 + ady, x: s.x + dx, y: s.y + ady });
                  else path.push({ op: s.op, x: s.x + dx, y: s.y + ady });
                }
              }
              ended = true;
              break;
            }
            case 12: {
              const d = stack.pop() ?? 1;
              const n = stack.pop() ?? 0;
              stack.push(d ? n / d : 0);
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
              } else if (which === 0) {
                flexing = false;
                if (flex.length >= 7) {
                  const p = flex;
                  curveTo(p[1][0], p[1][1], p[2][0], p[2][1], p[3][0], p[3][1]);
                  curveTo(p[4][0], p[4][1], p[5][0], p[5][1], p[6][0], p[6][1]);
                }
                ps = [y, x];
              } else if (which === 3) {
                ps = [args[0] ?? 3];
              } else if (which !== 2) {
                ps = args.slice().reverse();
              }
              break;
            }
            case 17: // pop
              stack.push(ps.pop() ?? 0);
              break;
            case 33: // setcurrentpoint
              x = a(0);
              y = a(1);
              stack.length = 0;
              break;
            default:
              // dotsection, vstem3, hstem3 and anything unknown: hints, ignored.
              stack.length = 0;
          }
          break;
        }
        default:
          stack.length = 0;
      }
    }
  };
  run(cs, 0);
  if (open) path.push({ op: 'Z' });
  return { path, advance };
}
