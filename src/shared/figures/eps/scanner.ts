// The PostScript scanner (PLRM 3.2): turns bytes into tokens. Comments are skipped (DSC comments included; the
// header is read separately by dsc.ts). Procedures `{ ... }` are built here, iteratively, so a deeply nested
// procedure cannot exhaust the JavaScript stack. Binary tokens (PLRM 3.14) are not supported: a byte of 128-159
// outside a string is a syntax error.

import { latin1, PSError, type PSArray, type PSFile, type PSObject, type PSString, execName, int, litName, real } from './objects';

export interface ScanAlloc {
  newString(bytes: Uint8Array): PSString;
  newArray(items: PSObject[], exec: boolean): PSArray;
  /** Longest string the scanner may build. */
  readonly maxLength: number;
  /** Most items in one procedure. */
  readonly maxItems: number;
  /** Count bytes against the memory budget (and check the clock). */
  charge(bytes: number): void;
  /** `//name`: the value of the name now (PLRM 3.12.2). */
  immediate(name: string, line: number): PSObject;
}

// Character classes: 1 whitespace, 2 delimiter.
const CLASS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) CLASS[c] = 1;
for (const c of '()<>[]{}/%') CLASS[c.charCodeAt(0)] = 2;

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

/** A number token, or null when the text is a name (PLRM 3.2.2: integers, reals, radix numbers). */
export function parseNumber(s: string): PSObject | null {
  const n = s.length;
  if (n === 0) return null;
  const c0 = s.charCodeAt(0);
  if (!(isDigit(c0) || c0 === 43 || c0 === 45 || c0 === 46)) return null;
  if (/^[+-]?\d+$/.test(s)) {
    const v = Number(s);
    if (!Number.isFinite(v)) throw new PSError('limitcheck', `the number ${s.slice(0, 20)}... is out of range`);
    return v >= -2147483648 && v <= 2147483647 ? int(v) : real(v);
  }
  if (/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(s)) {
    const v = Number(s);
    if (!Number.isFinite(v)) throw new PSError('limitcheck', `the number ${s.slice(0, 20)} is out of range`);
    return real(v);
  }
  const radix = /^(\d+)#([0-9a-zA-Z]+)$/.exec(s);
  if (radix) {
    const base = Number(radix[1]);
    if (base < 2 || base > 36) return null;
    let v = 0;
    for (const ch of radix[2].toLowerCase()) {
      const d = parseInt(ch, 36);
      if (d >= base) return null;
      v = v * base + d;
    }
    // Radix numbers are unsigned 32-bit patterns read as signed integers.
    if (v > 0xffffffff) return real(v);
    return int(v | 0);
  }
  return null;
}

export class Scanner {
  constructor(private readonly alloc: ScanAlloc) {}

  /** The next token from `f`, or null at the end of the file. */
  next(f: PSFile): PSObject | null {
    // Procedures under construction (innermost last), with their start lines.
    const open: { items: PSObject[]; line: number }[] = [];
    for (;;) {
      const tok = this.simple(f, open.length > 0);
      if (tok === null) {
        if (open.length > 0) throw new PSError('syntaxerror', 'end of file inside a procedure', open[open.length - 1].line);
        return null;
      }
      if (tok === OPEN_BRACE) {
        open.push({ items: [], line: f.line() });
        continue;
      }
      if (tok === CLOSE_BRACE) {
        const p = open.pop();
        if (!p) throw new PSError('syntaxerror', 'unmatched }', f.line());
        const arr = this.alloc.newArray(p.items, true);
        arr.line = p.line;
        if (open.length === 0) return arr;
        this.addItem(open[open.length - 1].items, arr);
        continue;
      }
      if (open.length === 0) return tok;
      this.addItem(open[open.length - 1].items, tok);
    }
  }

  private addItem(items: PSObject[], o: PSObject): void {
    if (items.length >= this.alloc.maxItems) throw new PSError('limitcheck', 'procedure too long');
    // Charged as the procedure grows (about 96 bytes an item: a name token is a new object), with a clock check.
    if ((items.length & 4095) === 4095) this.alloc.charge(4096 * 96);
    items.push(o);
  }

  /** One token; braces come back as markers. `inProc`: `//name` is still evaluated at once. */
  private simple(f: PSFile, _inProc: boolean): PSObject | null {
    let c: number;
    // Skip whitespace and comments.
    for (;;) {
      c = f.read();
      if (c < 0) return null;
      if (CLASS[c] === 1) continue;
      if (c === 37) {
        // % comment to end of line
        do c = f.read();
        while (c >= 0 && c !== 10 && c !== 13);
        if (c < 0) return null;
        continue;
      }
      break;
    }
    switch (c) {
      case 123: // {
        return OPEN_BRACE;
      case 125: // }
        return CLOSE_BRACE;
      case 91: // [
        return withLine(execName('['), f);
      case 93: // ]
        return withLine(execName(']'), f);
      case 40: // (
        return this.literalString(f);
      case 60: {
        // < : hex string, << , <~ ASCII85
        const d = f.read();
        if (d === 60) return withLine(execName('<<'), f);
        if (d === 126) return this.ascii85String(f);
        if (d >= 0) f.unread();
        return this.hexString(f);
      }
      case 62: {
        const d = f.read();
        if (d === 62) return withLine(execName('>>'), f);
        if (d >= 0) f.unread();
        throw new PSError('syntaxerror', 'unexpected >', f.line());
      }
      case 41:
        throw new PSError('syntaxerror', 'unexpected )', f.line());
      case 47: {
        // /name or //name
        const line = f.line();
        const d = f.read();
        let immediate = false;
        if (d === 47) {
          immediate = true;
        } else if (d >= 0) {
          f.unread();
        }
        const text = this.regular(f, -1);
        if (immediate) return this.alloc.immediate(text, line);
        return litName(text);
      }
      default: {
        if (c >= 128 && c <= 159) throw new PSError('syntaxerror', 'binary tokens are not supported', f.line());
        const line = f.line();
        const text = this.regular(f, c);
        const n = parseNumber(text);
        if (n) return n;
        const nm = execName(text);
        nm.line = line;
        return nm;
      }
    }
  }

  /** The characters of a name or number, starting with `first` (or none when -1). */
  private regular(f: PSFile, first: number): string {
    const codes = this.nameBuf;
    let n = 0;
    if (first >= 0) codes[n++] = first;
    for (;;) {
      const c = f.read();
      if (c < 0) break;
      if (CLASS[c] !== 0) {
        // A delimiter ends the token and is read again; whitespace after a token is consumed (PLRM 3.2.2).
        if (CLASS[c] === 2) f.unread();
        else if (c === 13) {
          const d = f.read();
          if (d !== 10 && d >= 0) f.unread();
        }
        break;
      }
      if (n >= codes.length) throw new PSError('limitcheck', 'name too long', f.line());
      codes[n++] = c;
    }
    return latin1(codes, 0, n);
  }

  private readonly nameBuf = new Uint8Array(65536);

  private grow(buf: Uint8Array, n: number, f: PSFile): Uint8Array {
    if (n < buf.length) return buf;
    if (n >= this.alloc.maxLength) throw new PSError('limitcheck', 'string too long', f.line());
    const nb = new Uint8Array(Math.min(this.alloc.maxLength, buf.length * 2));
    nb.set(buf);
    return nb;
  }

  private literalString(f: PSFile): PSString {
    const line = f.line();
    let buf: Uint8Array = new Uint8Array(64);
    let n = 0;
    let depth = 1;
    for (;;) {
      let c = f.read();
      if (c < 0) throw new PSError('syntaxerror', 'end of file inside a string', line);
      if (c === 41) {
        if (--depth === 0) break;
      } else if (c === 40) {
        depth++;
      } else if (c === 92) {
        c = f.read();
        if (c < 0) throw new PSError('syntaxerror', 'end of file inside a string', line);
        switch (c) {
          case 110:
            c = 10;
            break;
          case 114:
            c = 13;
            break;
          case 116:
            c = 9;
            break;
          case 98:
            c = 8;
            break;
          case 102:
            c = 12;
            break;
          case 10:
            continue; // line continuation
          case 13: {
            const d = f.read();
            if (d !== 10 && d >= 0) f.unread();
            continue;
          }
          default:
            if (c >= 48 && c <= 55) {
              let v = c - 48;
              for (let k = 0; k < 2; k++) {
                const d = f.read();
                if (d >= 48 && d <= 55) v = v * 8 + d - 48;
                else {
                  if (d >= 0) f.unread();
                  break;
                }
              }
              c = v & 0xff;
            }
          // other characters (\\ \( \) and unknown escapes) stand for themselves
        }
      } else if (c === 13) {
        // An end of line in a string is a newline, whatever its form.
        const d = f.read();
        if (d !== 10 && d >= 0) f.unread();
        c = 10;
      }
      buf = this.grow(buf, n, f);
      buf[n++] = c;
    }
    return this.alloc.newString(buf.slice(0, n));
  }

  private hexString(f: PSFile): PSString {
    const line = f.line();
    let buf: Uint8Array = new Uint8Array(64);
    let n = 0;
    let hi = -1;
    for (;;) {
      const c = f.read();
      if (c < 0) throw new PSError('syntaxerror', 'end of file inside a hex string', line);
      if (c === 62) break;
      if (CLASS[c] === 1) continue;
      const v = hexValue(c);
      if (v < 0) throw new PSError('syntaxerror', 'bad character in a hex string', f.line());
      if (hi < 0) hi = v;
      else {
        buf = this.grow(buf, n, f);
        buf[n++] = (hi << 4) | v;
        hi = -1;
      }
    }
    if (hi >= 0) {
      buf = this.grow(buf, n, f);
      buf[n++] = hi << 4;
    }
    return this.alloc.newString(buf.slice(0, n));
  }

  private ascii85String(f: PSFile): PSString {
    const line = f.line();
    let buf: Uint8Array = new Uint8Array(64);
    let n = 0;
    const group: number[] = [];
    const flush = (count: number): void => {
      let v = 0;
      for (let i = 0; i < 5; i++) v = v * 85 + (i < group.length ? group[i] : 84);
      for (let i = 0; i < count; i++) {
        buf = this.grow(buf, n, f);
        buf[n++] = (v >>> (24 - 8 * i)) & 0xff;
      }
      group.length = 0;
    };
    for (;;) {
      const c = f.read();
      if (c < 0) throw new PSError('syntaxerror', 'end of file inside an ASCII85 string', line);
      if (CLASS[c] === 1) continue;
      if (c === 126) {
        const d = f.read();
        if (d !== 62) throw new PSError('syntaxerror', 'bad end of an ASCII85 string', f.line());
        break;
      }
      if (c === 122 && group.length === 0) {
        for (let i = 0; i < 4; i++) {
          buf = this.grow(buf, n, f);
          buf[n++] = 0;
        }
        continue;
      }
      if (c < 33 || c > 117) throw new PSError('syntaxerror', 'bad character in an ASCII85 string', f.line());
      group.push(c - 33);
      if (group.length === 5) flush(4);
    }
    if (group.length === 1) throw new PSError('syntaxerror', 'bad end of an ASCII85 string', f.line());
    if (group.length > 0) flush(group.length - 1);
    return this.alloc.newString(buf.slice(0, n));
  }
}

const OPEN_BRACE: PSObject = { t: 'mark' };
const CLOSE_BRACE: PSObject = { t: 'mark' };

function withLine(o: PSObject & { t: 'name' }, f: PSFile): PSObject {
  o.line = f.line();
  return o;
}

/** Text of a token for messages. */
export function tokenText(o: PSObject): string {
  if (o.t === 'name') return o.v;
  if (o.t === 'string') return latin1(o.s.data, o.off, o.off + Math.min(o.len, 40));
  return o.t;
}
