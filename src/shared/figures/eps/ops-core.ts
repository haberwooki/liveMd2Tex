// The language operators (PLRM chapter 8, "Operand Stack Manipulation" to "Miscellaneous"): stack, arithmetic and
// math, arrays, packed arrays, dictionaries, strings, relational, boolean and bitwise, control, type and
// conversion, VM, and the harmless miscellany (printing goes nowhere).

import { BytesFile } from './files';
import { type Interp, stringFile } from './interpreter';
import {
  FALSE,
  MARK,
  NULL,
  PSError,
  QuitSignal,
  StopSignal,
  TRUE,
  type PSArray,
  type PSDict,
  type PSObject,
  type PSString,
  bool,
  dictKey,
  execName,
  fromLatin1,
  int,
  isNumber,
  latin1,
  litName,
  num,
  real,
  strBytes,
  strText,
  typeName,
} from './objects';
import { parseNumber } from './scanner';

type Ops = Record<string, (ip: Interp) => void>;

// ---- helpers shared with other modules ----------------------------------------------------------------------

/** Two objects equal as `eq` sees them (PLRM: numbers by value, strings by contents, composites by identity). */
export function psEqual(a: PSObject, b: PSObject): boolean {
  if (isNumber(a) && isNumber(b)) return a.v === b.v;
  if ((a.t === 'string' || a.t === 'name') && (b.t === 'string' || b.t === 'name')) {
    const ta = a.t === 'string' ? strText(a) : a.v;
    const tb = b.t === 'string' ? strText(b) : b.v;
    return ta === tb;
  }
  if (a.t !== b.t) return false;
  switch (a.t) {
    case 'bool':
      return a.v === (b as typeof a).v;
    case 'null':
    case 'mark':
      return true;
    case 'array': {
      const bb = b as PSArray;
      return a.a === bb.a && a.off === bb.off && a.len === bb.len;
    }
    case 'dict':
      return a.d === (b as PSDict).d;
    case 'op':
      return a.fn === (b as typeof a).fn;
    case 'file':
      return a.f === (b as typeof a).f;
    case 'save':
      return a.id === (b as typeof a).id;
    case 'fontid':
      return a.id === (b as typeof a).id;
    default:
      return a === b;
  }
}

/** A real as `cvs` writes it: at most 6 significant digits, always with a point or an exponent. */
export function formatReal(v: number): string {
  if (!Number.isFinite(v)) return v > 0 ? 'inf' : v < 0 ? '-inf' : 'nan';
  if (v === 0) return '0.0';
  const e = Math.floor(Math.log10(Math.abs(v)));
  if (e < -4 || e >= 6) {
    // Like C's %g: an exponent with at least two digits.
    const [m, x] = v.toExponential(5).split('e');
    let mm = m.replace(/0+$/, '').replace(/\.$/, '');
    if (!mm.includes('.')) mm += '.0';
    const sign = x.startsWith('-') ? '-' : '+';
    return `${mm}e${sign}${x.replace(/^[+-]/, '').padStart(2, '0')}`;
  }
  let s = String(Number(v.toPrecision(6)));
  if (!s.includes('.')) s += '.0';
  return s;
}

/** Text of an object as `cvs` gives it. */
export function cvsText(o: PSObject): string {
  switch (o.t) {
    case 'int':
      return String(o.v);
    case 'real':
      return formatReal(o.v);
    case 'bool':
      return o.v ? 'true' : 'false';
    case 'string':
      return strText(o);
    case 'name':
      return o.v;
    case 'op':
      return o.name;
    default:
      return '--nostringval--';
  }
}

/** The items of an array object (a view on its store). */
export function items(a: PSArray): PSObject[] {
  return a.a.items.slice(a.off, a.off + a.len);
}

export function arrayGet(a: PSArray, i: number): PSObject {
  if (i < 0 || i >= a.len) throw new PSError('rangecheck', `index ${i} outside an array of ${a.len}`);
  return a.a.items[a.off + i];
}

export function arrayPut(ip: Interp, a: PSArray, i: number, v: PSObject): void {
  if (i < 0 || i >= a.len) throw new PSError('rangecheck', `index ${i} outside an array of ${a.len}`);
  ip.touchArray(a.a);
  a.a.items[a.off + i] = v;
}

/** The numbers of an array (a matrix, a Decode array); typecheck when an item is not a number. */
export function numbers(a: PSObject, n?: number): number[] {
  if (a.t !== 'array') throw new PSError('typecheck', `expected an array, got ${typeName(a)}`);
  if (n !== undefined && a.len !== n) throw new PSError('rangecheck', `expected ${n} numbers, got ${a.len}`);
  const out: number[] = [];
  for (let i = 0; i < a.len; i++) {
    const o = a.a.items[a.off + i];
    if (!isNumber(o)) throw new PSError('typecheck', 'expected numbers');
    out.push(o.v);
  }
  return out;
}

/** A dictionary entry by name, or undefined. */
export function dget(ip: Interp, d: PSDict, key: string): PSObject | undefined {
  return ip.dictGet(d, key);
}

export function dnum(ip: Interp, d: PSDict, key: string, dflt?: number): number {
  const v = ip.dictGet(d, key);
  if (v === undefined) {
    if (dflt === undefined) throw new PSError('undefined', `/${key} is missing`);
    return dflt;
  }
  if (!isNumber(v)) throw new PSError('typecheck', `/${key} is not a number`);
  return v.v;
}

/** Deterministic random numbers (the `rand` family): a 31-bit linear congruential generator. */
function nextRand(ip: Interp): number {
  const seed = ((ip.ext.randSeed as number | undefined) ?? 0) >>> 0;
  const next = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  ip.ext.randSeed = next;
  return next;
}

function binaryArith(ip: Interp, f: (a: number, b: number) => number, intResult: boolean): void {
  const b = ip.pop();
  const a = ip.pop();
  if (!isNumber(a) || !isNumber(b)) throw new PSError('typecheck', 'expected numbers');
  const r = f(a.v, b.v);
  if (!Number.isFinite(r)) throw new PSError('undefinedresult');
  ip.push(intResult && a.t === 'int' && b.t === 'int' ? num(r) : real(r));
}

function unaryMath(ip: Interp, f: (a: number) => number, keepInt: boolean): void {
  const a = ip.pop();
  if (!isNumber(a)) throw new PSError('typecheck', 'expected a number');
  const r = f(a.v);
  if (!Number.isFinite(r)) throw new PSError('undefinedresult');
  ip.push(keepInt && a.t === 'int' ? num(r) : real(r));
}

function compare(ip: Interp, test: (c: number) => boolean): void {
  const b = ip.pop();
  const a = ip.pop();
  let c: number;
  if (isNumber(a) && isNumber(b)) c = a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  else if (a.t === 'string' && b.t === 'string') {
    const x = strText(a);
    const y = strText(b);
    c = x < y ? -1 : x > y ? 1 : 0;
  } else throw new PSError('typecheck', 'expected two numbers or two strings');
  ip.push(bool(test(c)));
}

function logic(ip: Interp, fb: (a: boolean, b: boolean) => boolean, fi: (a: number, b: number) => number): void {
  const b = ip.pop();
  const a = ip.pop();
  if (a.t === 'bool' && b.t === 'bool') ip.push(bool(fb(a.v, b.v)));
  else if (a.t === 'int' && b.t === 'int') ip.push(int(fi(a.v, b.v)));
  else throw new PSError('typecheck', 'expected two booleans or two integers');
}

function lengthOf(o: PSObject): number {
  switch (o.t) {
    case 'array':
    case 'string':
      return o.len;
    case 'dict':
      return o.d.map.size;
    case 'name':
      return o.v.length;
    default:
      throw new PSError('typecheck', `length of ${typeName(o)}`);
  }
}

/** `bind` (PLRM 8.2): names that are operators now are replaced by the operators, in nested procedures too. */
export function bindProc(ip: Interp, p: PSArray, seen = new Set<object>()): void {
  if (seen.has(p.a)) return;
  seen.add(p.a);
  for (let i = 0; i < p.len; i++) {
    const o = p.a.items[p.off + i];
    if (o.t === 'name' && o.exec) {
      const v = ip.lookup(o.v);
      if (v && v.t === 'op') {
        ip.touchArray(p.a);
        p.a.items[p.off + i] = v;
      }
    } else if (o.t === 'array' && o.exec && !o.readonly) {
      bindProc(ip, o, seen);
      o.readonly = true;
    }
  }
}

/** Make a new array object (a copy of a part of another). */
function subArray(a: PSArray, off: number, len: number): PSArray {
  return { ...a, off: a.off + off, len };
}
function subString(s: PSString, off: number, len: number): PSString {
  return { ...s, off: s.off + off, len };
}

/** Find `seek` in `s` from `from`; -1 when absent. */
function indexOf(s: Uint8Array, seek: Uint8Array, from = 0): number {
  if (seek.length === 0) return from <= s.length ? from : -1;
  outer: for (let i = from; i + seek.length <= s.length; i++) {
    for (let j = 0; j < seek.length; j++) if (s[i + j] !== seek[j]) continue outer;
    return i;
  }
  return -1;
}

/** Write `text` into the front of `s`; the substring written. */
export function fillString(ip: Interp, s: PSString, text: string): PSString {
  if (text.length > s.len) throw new PSError('rangecheck', 'string too small');
  ip.touchString(s.s);
  for (let i = 0; i < text.length; i++) s.s.data[s.off + i] = text.charCodeAt(i) & 0xff;
  return subString(s, 0, text.length);
}

function forallSteps(ip: Interp, obj: PSObject, proc: PSObject): void {
  if (obj.t === 'array') {
    let i = 0;
    ip.pushLoop('forall', (ip2) => {
      if (i >= obj.len) return false;
      ip2.push(obj.a.items[obj.off + i++]);
      ip2.execObj(proc);
      return true;
    });
  } else if (obj.t === 'string') {
    let i = 0;
    ip.pushLoop('forall', (ip2) => {
      if (i >= obj.len) return false;
      ip2.push(int(obj.s.data[obj.off + i++]));
      ip2.execObj(proc);
      return true;
    });
  } else if (obj.t === 'dict') {
    const entries = [...obj.d.map.values()];
    let i = 0;
    ip.pushLoop('forall', (ip2) => {
      if (i >= entries.length) return false;
      const e = entries[i++];
      ip2.push(e.k);
      ip2.push(e.v);
      ip2.execObj(proc);
      return true;
    });
  } else throw new PSError('typecheck', `forall over ${typeName(obj)}`);
}

/** `token` on a string: the token, and the rest of the string. */
function tokenFromString(ip: Interp, s: PSString): { tok: PSObject; rest: PSString } | null {
  const f = new BytesFile(strBytes(s));
  const tok = ip.scanner.next(f);
  if (tok === null) return null;
  // The scanner consumed one whitespace after a name or number token; `token` leaves the rest after it.
  return { tok, rest: subString(s, f.pos, s.len - f.pos) };
}

function cvi(o: PSObject): number {
  let v: number;
  if (isNumber(o)) v = o.v;
  else if (o.t === 'string') {
    const n = parseNumber(strText(o).trim());
    if (!n || !isNumber(n)) throw new PSError('syntaxerror', 'not a number');
    v = n.v;
  } else throw new PSError('typecheck', `cvi of ${typeName(o)}`);
  const t = Math.trunc(v);
  if (!(t >= -2147483648 && t <= 2147483647)) throw new PSError('rangecheck', 'too large for an integer');
  return t;
}

function cvr(o: PSObject): number {
  if (isNumber(o)) return o.v;
  if (o.t === 'string') {
    const n = parseNumber(strText(o).trim());
    if (!n || !isNumber(n)) throw new PSError('syntaxerror', 'not a number');
    return n.v;
  }
  throw new PSError('typecheck', `cvr of ${typeName(o)}`);
}

// ---- operators ----------------------------------------------------------------------------------------------

export function coreOperators(): Ops {
  const ops: Ops = {
    // Stack
    pop: (ip) => void ip.pop(),
    exch: (ip) => {
      const b = ip.pop();
      const a = ip.pop();
      ip.push(b);
      ip.push(a);
    },
    dup: (ip) => ip.push(ip.peek()),
    copy: (ip) => {
      const top = ip.peek();
      if (top.t === 'int') {
        ip.pop();
        const n = top.v;
        if (n < 0) throw new PSError('rangecheck');
        ip.need(n);
        const base = ip.sp - n;
        for (let i = 0; i < n; i++) ip.push(ip.ostack[base + i]);
        return;
      }
      const dst = ip.pop();
      const src = ip.pop();
      if (src.t === 'array' && dst.t === 'array') {
        if (src.len > dst.len) throw new PSError('rangecheck', 'copy: destination too small');
        ip.touchArray(dst.a);
        const vals = items(src);
        for (let i = 0; i < vals.length; i++) dst.a.items[dst.off + i] = vals[i];
        ip.push(subArray(dst, 0, src.len));
      } else if (src.t === 'string' && dst.t === 'string') {
        if (src.len > dst.len) throw new PSError('rangecheck', 'copy: destination too small');
        ip.touchString(dst.s);
        dst.s.data.set(strBytes(src).slice(), dst.off);
        ip.push(subString(dst, 0, src.len));
      } else if (src.t === 'dict' && dst.t === 'dict') {
        for (const e of src.d.map.values()) ip.dictPut(dst, e.k, e.v);
        ip.push(dst);
      } else if (src.t === 'gstate' && dst.t === 'gstate') {
        dst.g = src.g;
        ip.push(dst);
      } else throw new PSError('typecheck', 'copy');
    },
    index: (ip) => {
      const n = ip.popInt();
      if (n < 0) throw new PSError('rangecheck');
      ip.push(ip.peek(n));
    },
    roll: (ip) => {
      const j = ip.popInt();
      const n = ip.popInt();
      if (n < 0) throw new PSError('rangecheck');
      ip.need(n);
      if (n === 0) return;
      const k = ((j % n) + n) % n;
      if (k === 0) return;
      const base = ip.sp - n;
      const part = ip.ostack.slice(base, ip.sp);
      for (let i = 0; i < n; i++) ip.ostack[base + ((i + k) % n)] = part[i];
    },
    clear: (ip) => {
      ip.sp = 0;
    },
    count: (ip) => ip.push(int(ip.sp)),
    mark: (ip) => ip.push(MARK),
    '[': (ip) => ip.push(MARK),
    cleartomark: (ip) => {
      const n = ip.countToMark();
      if (n < 0) throw new PSError('unmatchedmark');
      ip.sp -= n + 1;
    },
    counttomark: (ip) => {
      const n = ip.countToMark();
      if (n < 0) throw new PSError('unmatchedmark');
      ip.push(int(n));
    },

    // Arithmetic and math
    add: (ip) => binaryArith(ip, (a, b) => a + b, true),
    sub: (ip) => binaryArith(ip, (a, b) => a - b, true),
    mul: (ip) => binaryArith(ip, (a, b) => a * b, true),
    div: (ip) => {
      const b = ip.popNum();
      const a = ip.popNum();
      if (b === 0) throw new PSError('undefinedresult', 'division by zero');
      if (!Number.isFinite(a / b)) throw new PSError('undefinedresult', 'a quotient out of range');
      ip.push(real(a / b));
    },
    idiv: (ip) => {
      const b = ip.popInt();
      const a = ip.popInt();
      if (b === 0) throw new PSError('undefinedresult', 'division by zero');
      ip.push(num(Math.trunc(a / b)));
    },
    mod: (ip) => {
      const b = ip.popInt();
      const a = ip.popInt();
      if (b === 0) throw new PSError('undefinedresult', 'division by zero');
      ip.push(int(a % b));
    },
    abs: (ip) => unaryMath(ip, Math.abs, true),
    neg: (ip) => unaryMath(ip, (a) => -a, true),
    ceiling: (ip) => unaryMath(ip, Math.ceil, true),
    floor: (ip) => unaryMath(ip, Math.floor, true),
    round: (ip) => unaryMath(ip, (a) => Math.floor(a + 0.5), true),
    truncate: (ip) => unaryMath(ip, Math.trunc, true),
    sqrt: (ip) => {
      const a = ip.popNum();
      if (a < 0) throw new PSError('rangecheck', 'sqrt of a negative number');
      ip.push(real(Math.sqrt(a)));
    },
    atan: (ip) => {
      const den = ip.popNum();
      const nm = ip.popNum();
      if (nm === 0 && den === 0) throw new PSError('undefinedresult');
      let d = (Math.atan2(nm, den) * 180) / Math.PI;
      if (d < 0) d += 360;
      ip.push(real(d));
    },
    cos: (ip) => ip.push(real(cosDeg(ip.popNum()))),
    sin: (ip) => ip.push(real(sinDeg(ip.popNum()))),
    exp: (ip) => {
      const e = ip.popNum();
      const b = ip.popNum();
      const r = Math.pow(b, e);
      if (!Number.isFinite(r)) throw new PSError('undefinedresult');
      ip.push(real(r));
    },
    ln: (ip) => {
      const a = ip.popNum();
      if (a <= 0) throw new PSError('rangecheck');
      ip.push(real(Math.log(a)));
    },
    log: (ip) => {
      const a = ip.popNum();
      if (a <= 0) throw new PSError('rangecheck');
      ip.push(real(Math.log10(a)));
    },
    rand: (ip) => ip.push(int(nextRand(ip))),
    srand: (ip) => {
      ip.ext.randSeed = ip.popInt() >>> 0;
    },
    rrand: (ip) => ip.push(int(((ip.ext.randSeed as number | undefined) ?? 0) & 0x7fffffff)),

    // Arrays
    array: (ip) => ip.push(ip.newArray(ip.popInt())),
    ']': (ip) => {
      const n = ip.countToMark();
      if (n < 0) throw new PSError('unmatchedmark');
      const list = ip.ostack.slice(ip.sp - n, ip.sp);
      ip.sp -= n + 1;
      ip.push(ip.newArray(list));
    },
    length: (ip) => ip.push(int(lengthOf(ip.pop()))),
    get: (ip) => {
      const k = ip.pop();
      const o = ip.pop();
      if (o.t === 'array') {
        if (k.t !== 'int') throw new PSError('typecheck', 'array index');
        ip.push(arrayGet(o, k.v));
      } else if (o.t === 'string') {
        if (k.t !== 'int') throw new PSError('typecheck', 'string index');
        if (k.v < 0 || k.v >= o.len) throw new PSError('rangecheck', `index ${k.v} outside a string of ${o.len}`);
        ip.push(int(o.s.data[o.off + k.v]));
      } else if (o.t === 'dict') {
        const v = ip.dictGet(o, k);
        if (v === undefined) throw new PSError('undefined', k.t === 'name' ? k.v : cvsText(k));
        ip.push(v);
      } else throw new PSError('typecheck', `get from ${typeName(o)}`);
    },
    put: (ip) => {
      const v = ip.pop();
      const k = ip.pop();
      const o = ip.pop();
      if (o.t === 'array') {
        if (k.t !== 'int') throw new PSError('typecheck', 'array index');
        arrayPut(ip, o, k.v, v);
      } else if (o.t === 'string') {
        if (k.t !== 'int' || v.t !== 'int') throw new PSError('typecheck', 'string put');
        if (k.v < 0 || k.v >= o.len) throw new PSError('rangecheck', `index ${k.v} outside a string of ${o.len}`);
        ip.touchString(o.s);
        o.s.data[o.off + k.v] = v.v & 0xff;
      } else if (o.t === 'dict') {
        ip.dictPut(o, k, v);
      } else throw new PSError('typecheck', `put into ${typeName(o)}`);
    },
    getinterval: (ip) => {
      const count = ip.popInt();
      const index = ip.popInt();
      const o = ip.pop();
      if (o.t !== 'array' && o.t !== 'string') throw new PSError('typecheck', 'getinterval');
      if (index < 0 || count < 0 || index + count > o.len) throw new PSError('rangecheck', 'getinterval');
      ip.push(o.t === 'array' ? subArray(o, index, count) : subString(o, index, count));
    },
    putinterval: (ip) => {
      const src = ip.pop();
      const index = ip.popInt();
      const dst = ip.pop();
      if (dst.t === 'array' && src.t === 'array') {
        if (index < 0 || index + src.len > dst.len) throw new PSError('rangecheck', 'putinterval');
        const vals = items(src);
        ip.touchArray(dst.a);
        for (let i = 0; i < vals.length; i++) dst.a.items[dst.off + index + i] = vals[i];
      } else if (dst.t === 'string' && src.t === 'string') {
        if (index < 0 || index + src.len > dst.len) throw new PSError('rangecheck', 'putinterval');
        ip.touchString(dst.s);
        dst.s.data.set(strBytes(src).slice(), dst.off + index);
      } else throw new PSError('typecheck', 'putinterval');
    },
    astore: (ip) => {
      const a = ip.popArray();
      ip.need(a.len);
      ip.touchArray(a.a);
      for (let i = a.len - 1; i >= 0; i--) a.a.items[a.off + i] = ip.pop();
      ip.push(a);
    },
    aload: (ip) => {
      const a = ip.popArray();
      for (const o of items(a)) ip.push(o);
      ip.push(a);
    },
    packedarray: (ip) => {
      const n = ip.popInt();
      if (n < 0) throw new PSError('rangecheck');
      ip.need(n);
      const list = ip.ostack.slice(ip.sp - n, ip.sp);
      ip.sp -= n;
      const a = ip.newArray(list);
      a.packed = true;
      a.readonly = true;
      ip.push(a);
    },
    setpacking: (ip) => {
      ip.packing = ip.popBool();
    },
    currentpacking: (ip) => ip.push(bool(ip.packing)),
    forall: (ip) => {
      const proc = ip.pop();
      const obj = ip.pop();
      forallSteps(ip, obj, proc);
    },

    // Dictionaries
    dict: (ip) => {
      const n = ip.popInt();
      if (n < 0) throw new PSError('rangecheck');
      ip.push(ip.newDict(Math.min(n, 1 << 20)));
    },
    '<<': (ip) => ip.push(MARK),
    '>>': (ip) => {
      const n = ip.countToMark();
      if (n < 0) throw new PSError('unmatchedmark');
      if (n % 2 !== 0) throw new PSError('rangecheck', 'odd number of items in << >>');
      const list = ip.ostack.slice(ip.sp - n, ip.sp);
      ip.sp -= n + 1;
      const d = ip.newDict(n / 2);
      for (let i = 0; i < n; i += 2) ip.dictPut(d, list[i], list[i + 1]);
      ip.push(d);
    },
    maxlength: (ip) => {
      const d = ip.popDict();
      ip.push(int(Math.max(d.d.maxLength, d.d.map.size)));
    },
    begin: (ip) => ip.beginDict(ip.popDict()),
    end: (ip) => {
      if (ip.dstack.length <= 3) throw new PSError('dictstackunderflow');
      ip.dstack.pop();
    },
    def: (ip) => {
      const v = ip.pop();
      const k = ip.pop();
      ip.dictPut(ip.currentDict(), k, v);
    },
    load: (ip) => {
      const k = ip.pop();
      const v = ip.lookupKey(k);
      if (v === undefined) throw new PSError('undefined', k.t === 'name' ? k.v : cvsText(k));
      ip.push(v);
    },
    store: (ip) => {
      const v = ip.pop();
      const k = ip.pop();
      ip.dictPut(ip.where(k) ?? ip.currentDict(), k, v);
    },
    undef: (ip) => {
      const k = ip.pop();
      const d = ip.popDict();
      ip.dictUndef(d, k);
    },
    known: (ip) => {
      const k = ip.pop();
      const d = ip.popDict();
      ip.push(bool(d.d.map.has(dictKey(k))));
    },
    where: (ip) => {
      const k = ip.pop();
      const d = ip.where(k);
      if (d) {
        ip.push(d);
        ip.push(TRUE);
      } else ip.push(FALSE);
    },
    currentdict: (ip) => ip.push(ip.currentDict()),
    countdictstack: (ip) => ip.push(int(ip.dstack.length)),
    dictstack: (ip) => {
      const a = ip.popArray();
      if (a.len < ip.dstack.length) throw new PSError('rangecheck');
      ip.touchArray(a.a);
      ip.dstack.forEach((d, i) => (a.a.items[a.off + i] = d));
      ip.push(subArray(a, 0, ip.dstack.length));
    },
    cleardictstack: (ip) => {
      ip.dstack.length = 3;
    },

    // Strings
    string: (ip) => ip.push(ip.newString(ip.popInt())),
    anchorsearch: (ip) => {
      const seek = ip.popString();
      const s = ip.popString();
      const a = strBytes(s);
      const b = strBytes(seek);
      if (b.length <= a.length && indexOf(a.subarray(0, b.length), b) === 0) {
        ip.push(subString(s, b.length, s.len - b.length));
        ip.push(subString(s, 0, b.length));
        ip.push(TRUE);
      } else {
        ip.push(s);
        ip.push(FALSE);
      }
    },
    search: (ip) => {
      const seek = ip.popString();
      const s = ip.popString();
      const i = indexOf(strBytes(s), strBytes(seek));
      if (i >= 0) {
        ip.push(subString(s, i + seek.len, s.len - i - seek.len));
        ip.push(subString(s, i, seek.len));
        ip.push(subString(s, 0, i));
        ip.push(TRUE);
      } else {
        ip.push(s);
        ip.push(FALSE);
      }
    },
    token: (ip) => {
      const src = ip.pop();
      if (src.t === 'string') {
        const r = tokenFromString(ip, src);
        if (!r) {
          ip.push(FALSE);
          return;
        }
        ip.push(r.rest);
        ip.push(r.tok);
        ip.push(TRUE);
      } else if (src.t === 'file') {
        const tok = ip.scanner.next(src.f);
        if (tok === null) ip.push(FALSE);
        else {
          ip.push(tok);
          ip.push(TRUE);
        }
      } else throw new PSError('typecheck', 'token');
    },

    // Relational, boolean and bitwise
    eq: (ip) => {
      const b = ip.pop();
      const a = ip.pop();
      ip.push(bool(psEqual(a, b)));
    },
    ne: (ip) => {
      const b = ip.pop();
      const a = ip.pop();
      ip.push(bool(!psEqual(a, b)));
    },
    ge: (ip) => compare(ip, (c) => c >= 0),
    gt: (ip) => compare(ip, (c) => c > 0),
    le: (ip) => compare(ip, (c) => c <= 0),
    lt: (ip) => compare(ip, (c) => c < 0),
    and: (ip) => logic(ip, (a, b) => a && b, (a, b) => a & b),
    or: (ip) => logic(ip, (a, b) => a || b, (a, b) => a | b),
    xor: (ip) => logic(ip, (a, b) => a !== b, (a, b) => a ^ b),
    not: (ip) => {
      const a = ip.pop();
      if (a.t === 'bool') ip.push(bool(!a.v));
      else if (a.t === 'int') ip.push(int(~a.v));
      else throw new PSError('typecheck', 'not');
    },
    bitshift: (ip) => {
      const s = ip.popInt();
      const a = ip.popInt();
      ip.push(int(s >= 32 || s <= -32 ? 0 : s >= 0 ? a << s : a >>> -s));
    },
    true: (ip) => ip.push(TRUE),
    false: (ip) => ip.push(FALSE),

    // Control
    exec: (ip) => ip.execObj(ip.pop()),
    if: (ip) => {
      const proc = ip.popProc();
      if (ip.popBool()) ip.execObj(proc);
    },
    ifelse: (ip) => {
      const p2 = ip.popProc();
      const p1 = ip.popProc();
      ip.execObj(ip.popBool() ? p1 : p2);
    },
    for: (ip) => {
      const proc = ip.popProc();
      const lim = ip.pop();
      const inc = ip.pop();
      const init = ip.pop();
      if (!isNumber(lim) || !isNumber(inc) || !isNumber(init)) throw new PSError('typecheck', 'for');
      const allInt = init.t === 'int' && inc.t === 'int';
      let cur = init.v;
      const step = inc.v;
      const limit = lim.v;
      ip.pushLoop('for', (ip2) => {
        if (step >= 0 ? cur > limit : cur < limit) return false;
        ip2.push(allInt ? int(cur) : real(cur));
        cur += step;
        ip2.execObj(proc);
        return true;
      });
    },
    repeat: (ip) => {
      const proc = ip.popProc();
      let n = ip.popInt();
      if (n < 0) throw new PSError('rangecheck', 'repeat count');
      ip.pushLoop('repeat', (ip2) => {
        if (n-- <= 0) return false;
        ip2.execObj(proc);
        return true;
      });
    },
    loop: (ip) => {
      const proc = ip.popProc();
      ip.pushLoop('loop', (ip2) => {
        ip2.execObj(proc);
        return true;
      });
    },
    exit: (ip) => ip.exitLoop(),
    stop: () => {
      throw new StopSignal();
    },
    stopped: (ip) => {
      const o = ip.pop();
      ip.pushStopped();
      ip.execObj(o);
    },
    countexecstack: (ip) => ip.push(int(ip.execDepth())),
    // A stub: the frames of the execution stack are not objects here, so the array comes back unchanged.
    execstack: (ip) => {
      const a = ip.popArray();
      const n = Math.min(a.len, ip.execDepth());
      ip.push(subArray(a, 0, n));
    },
    quit: () => {
      throw new QuitSignal();
    },
    start: () => undefined,

    // Type, attributes and conversion
    type: (ip) => ip.push(execName(typeName(ip.pop()))),
    cvlit: (ip) => {
      const o = ip.pop();
      ip.push('exec' in o ? ({ ...o, exec: false } as PSObject) : o);
    },
    cvx: (ip) => {
      const o = ip.pop();
      ip.push('exec' in o ? ({ ...o, exec: true } as PSObject) : o);
    },
    xcheck: (ip) => {
      const o = ip.pop();
      ip.push(bool(o.t === 'op' || ('exec' in o && o.exec)));
    },
    executeonly: (ip) => ip.push(ip.pop()),
    noaccess: (ip) => ip.push(ip.pop()),
    readonly: (ip) => {
      const o = ip.pop();
      if (o.t === 'array' || o.t === 'string') ip.push({ ...o, readonly: true });
      else {
        if (o.t === 'dict') o.d.readonly = true;
        ip.push(o);
      }
    },
    rcheck: (ip) => {
      ip.pop();
      ip.push(TRUE);
    },
    wcheck: (ip) => {
      const o = ip.pop();
      if (o.t === 'array' || o.t === 'string') ip.push(bool(!o.readonly));
      else if (o.t === 'dict') ip.push(bool(!o.d.readonly));
      else ip.push(TRUE);
    },
    cvi: (ip) => ip.push(int(cvi(ip.pop()))),
    cvr: (ip) => ip.push(real(cvr(ip.pop()))),
    cvn: (ip) => {
      const s = ip.popString();
      ip.push({ t: 'name', v: strText(s), exec: s.exec });
    },
    cvs: (ip) => {
      const s = ip.popString();
      const o = ip.pop();
      ip.push(fillString(ip, s, cvsText(o)));
    },
    cvrs: (ip) => {
      const s = ip.popString();
      const radix = ip.popInt();
      const n = ip.popNum();
      if (radix < 2 || radix > 36) throw new PSError('rangecheck', 'radix');
      let text: string;
      if (radix === 10) text = Number.isInteger(n) ? String(n) : formatReal(n);
      else text = (Math.trunc(n) >>> 0).toString(radix).toUpperCase();
      ip.push(fillString(ip, s, text));
    },

    // VM
    save: (ip) => {
      const id = ip.save();
      ip.push({ t: 'save', id });
    },
    restore: (ip) => {
      const o = ip.pop();
      if (o.t !== 'save') throw new PSError('typecheck', 'restore needs a save object');
      ip.restore(o.id);
    },
    vmstatus: (ip) => {
      ip.push(int(ip.saveCount));
      ip.push(int(Math.min(ip.vmUsed, 2147483647)));
      ip.push(int(Math.min(ip.limits.memoryBytes, 2147483647)));
    },
    setglobal: (ip) => {
      ip.globalMode = ip.popBool();
    },
    currentglobal: (ip) => ip.push(bool(ip.globalMode)),
    gcheck: (ip) => {
      const o = ip.pop();
      const g = o.t === 'string' ? o.s.global : o.t === 'array' ? o.a.global : o.t === 'dict' ? o.d.global : true;
      ip.push(bool(g));
    },
    vmreclaim: (ip) => void ip.popInt(),
    setvmthreshold: (ip) => void ip.popInt(),
    setshared: (ip) => {
      ip.globalMode = ip.popBool();
    },
    currentshared: (ip) => ip.push(bool(ip.globalMode)),

    // Miscellaneous
    bind: (ip) => {
      const p = ip.popProc();
      bindProc(ip, p);
      ip.push(p);
    },
    null: (ip) => ip.push(NULL),
    version: (ip) => ip.push(ip.newStringText('3010')),
    realtime: (ip) => ip.push(int(0)),
    usertime: (ip) => ip.push(int(0)),
    product: (ip) => ip.push(ip.newStringText('liveMd2Tex EPS converter')),
    revision: (ip) => ip.push(int(1)),
    serialnumber: (ip) => ip.push(int(0)),
    '=': (ip) => void ip.pop(),
    '==': (ip) => void ip.pop(),
    print: (ip) => void ip.popString(),
    stack: () => undefined,
    pstack: () => undefined,
    flush: () => undefined,
    echo: (ip) => void ip.popBool(),
    prompt: () => undefined,
    executive: () => undefined,
    internaldict: (ip) => {
      ip.popInt();
      let d = ip.ext.internaldict as PSDict | undefined;
      if (!d) {
        d = ip.newDict(8, true);
        ip.ext.internaldict = d;
      }
      ip.push(d);
    },
    cachestatus: (ip) => {
      for (let i = 0; i < 7; i++) ip.push(int(0));
    },
    setcachelimit: (ip) => void ip.popInt(),
    setcacheparams: (ip) => {
      const n = ip.countToMark();
      if (n >= 0) ip.sp -= n + 1;
    },
    currentcacheparams: (ip) => {
      ip.push(MARK);
      ip.push(int(0));
      ip.push(int(0));
    },
    setuserparams: (ip) => void ip.popDict(),
    setsystemparams: (ip) => void ip.popDict(),
    currentuserparams: (ip) => ip.push(paramDict(ip, USER_PARAMS)),
    currentsystemparams: (ip) => ip.push(paramDict(ip, SYSTEM_PARAMS)),
    setdevparams: (ip) => {
      ip.popDict();
      ip.pop();
    },
    currentdevparams: (ip) => {
      ip.pop();
      ip.push(ip.newDict(4));
    },
  };
  return ops;
}

// User and system parameters programs read (PLRM appendix C): plausible values, as a printer would report them.
const USER_PARAMS: Record<string, number> = {
  MaxFontItem: 12000,
  MinFontCompress: 20,
  MaxUPathItem: 0,
  MaxFormItem: 100000,
  MaxPatternItem: 20000,
  MaxScreenItem: 48000,
  MaxOpStack: 100000,
  MaxDictStack: 1000,
  MaxExecStack: 10000,
  MaxLocalVM: 2147483647,
  VMReclaim: 0,
  VMThreshold: 1000000,
};
const SYSTEM_PARAMS: Record<string, number> = {
  MaxFontCache: 1000000,
  CurFontCache: 0,
  MaxOutlineCache: 1000000,
  CurOutlineCache: 0,
  MaxUPathCache: 0,
  CurUPathCache: 0,
  MaxFormCache: 1000000,
  CurFormCache: 0,
  MaxPatternCache: 1000000,
  CurPatternCache: 0,
  MaxScreenStorage: 1000000,
  MaxDisplayList: 1000000,
  CurDisplayList: 0,
  MaxStoredScreenCache: 1000000,
};

function paramDict(ip: Interp, params: Record<string, number>): PSDict {
  const d = ip.newDict(Object.keys(params).length);
  for (const [k, v] of Object.entries(params)) ip.dictPut(d, k, int(v));
  return d;
}

export function cosDeg(d: number): number {
  const r = ((d % 360) + 360) % 360;
  if (r === 90 || r === 270) return 0;
  if (r === 0) return 1;
  if (r === 180) return -1;
  return Math.cos((d * Math.PI) / 180);
}

export function sinDeg(d: number): number {
  const r = ((d % 360) + 360) % 360;
  if (r === 0 || r === 180) return 0;
  if (r === 90) return 1;
  if (r === 270) return -1;
  return Math.sin((d * Math.PI) / 180);
}

/** Install the language operators and the standard dictionaries. */
export function installCore(ip: Interp): void {
  ip.defineOps(coreOperators());
  ip.defineSystem('systemdict', ip.systemdict);
  ip.defineSystem('userdict', ip.userdict);
  ip.defineSystem('globaldict', ip.globaldict);
  ip.defineSystem('errordict', ip.errordict);
  ip.defineSystem('$error', ip.errorInfo);
  const statusdict = ip.newDict(32, true);
  ip.defineSystem('statusdict', statusdict);
  // An integer, not an operator: programs read it with `systemdict /languagelevel get` (Adobe Illustrator does).
  ip.defineSystem('languagelevel', int(3));
  const noop = (n: number) => (ip2: Interp) => {
    for (let i = 0; i < n; i++) ip2.pop();
  };
  const sd: Record<string, (ip: Interp) => void> = {
    setjobtimeout: noop(1),
    waittimeout: noop(0),
    setpagetype: noop(1),
    setduplexmode: noop(1),
    settumble: noop(1),
    setresolution: noop(1),
    setpageparams: noop(4),
    setmargins: noop(2),
    setmanualfeed: noop(1),
    setpapertray: noop(1),
    setdefaulttimeouts: noop(3),
    setsccbatch: noop(3),
    setprintername: noop(1),
    letter: noop(0),
    legal: noop(0),
    a4: noop(0),
    a4tray: noop(0),
    lettertray: noop(0),
    note: noop(0),
    manualfeed: noop(0),
    jobname: noop(0),
  };
  for (const [name, fn] of Object.entries(sd)) ip.dictPut(statusdict, name, { t: 'op', name, fn });
  ip.dictPut(statusdict, 'product', ip.newStringText('liveMd2Tex'));
  ip.dictPut(statusdict, 'processcolors', int(4));
  ip.dictPut(statusdict, 'jobtimeout', int(0));
  // Default error handlers: stop (PLRM 3.11). A program may replace them.
  const names =
    'configurationerror dictfull dictstackoverflow dictstackunderflow execstackoverflow handleerror interrupt invalidaccess invalidcontext invalidexit invalidfileaccess invalidfont invalidid invalidrestore ioerror limitcheck nocurrentpoint rangecheck stackoverflow stackunderflow syntaxerror timeout typecheck undefined undefinedfilename undefinedresource undefinedresult unmatchedmark unregistered VMerror';
  for (const n of names.split(' ')) {
    const fn = n === 'handleerror' ? () => undefined : () => {
      throw new StopSignal();
    };
    ip.dictPut(ip.errordict, n, { t: 'op', name: n, fn });
  }
  ip.dictPut(ip.errorInfo, 'newerror', FALSE);
}

export { fromLatin1, latin1, litName, stringFile };
