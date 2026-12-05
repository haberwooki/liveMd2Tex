// PostScript objects as the interpreter holds them (PostScript Language Reference, 3rd edition, chapter 3.3).
// Simple objects (numbers, booleans, names, null, mark, operators) are values. Composite objects (strings, arrays,
// dictionaries) point at a shared store, so that `dup`, `getinterval` and `def` share the same contents as
// PostScript requires; a store remembers the save level it was last copied at, so that `restore` can put its
// contents back (VM save and restore, PLRM 3.7.3).

import type { Interp } from './interpreter';

/** Contents of a string; several string objects (from getinterval) can share one store. */
export interface StringStore {
  data: Uint8Array;
  stamp: number; // the save id at creation or at the last journal copy
  global: boolean;
}

export interface ArrayStore {
  items: PSObject[];
  stamp: number;
  global: boolean;
}

/** A dictionary key: names and strings by text; numbers by value (1 and 1.0 are one key); others by identity. */
export type DictKey = string | number | boolean | object;

export interface DictStore {
  map: Map<DictKey, { k: PSObject; v: PSObject }>;
  maxLength: number;
  stamp: number;
  global: boolean;
  readonly: boolean;
  /** A free-form tag set by the interpreter (systemdict and friends, font dictionaries). */
  tag?: string;
  /** Font data the font machinery caches on a font dictionary (glyph outlines). */
  fontCache?: unknown;
}

export interface PSInt {
  t: 'int';
  v: number;
}
export interface PSReal {
  t: 'real';
  v: number;
}
export interface PSBool {
  t: 'bool';
  v: boolean;
}
export interface PSName {
  t: 'name';
  v: string;
  exec: boolean;
  /** Source line of the token, when it was scanned from the program. */
  line?: number;
}
export interface PSString {
  t: 'string';
  s: StringStore;
  off: number;
  len: number;
  exec: boolean;
  readonly?: boolean;
}
export interface PSArray {
  t: 'array';
  a: ArrayStore;
  off: number;
  len: number;
  exec: boolean;
  packed?: boolean;
  readonly?: boolean;
  /** Source line of the opening brace, for procedures scanned from the program. */
  line?: number;
}
export interface PSDict {
  t: 'dict';
  d: DictStore;
}
export interface PSOperator {
  t: 'op';
  name: string;
  fn: (ip: Interp) => void;
}
export interface PSNull {
  t: 'null';
}
export interface PSMark {
  t: 'mark';
}
export interface PSFileObj {
  t: 'file';
  f: PSFile;
  exec: boolean;
}
export interface PSSave {
  t: 'save';
  id: number;
}
export interface PSGState {
  t: 'gstate';
  g: unknown;
}
export interface PSFontID {
  t: 'fontid';
  id: number;
}

export type PSObject =
  | PSInt
  | PSReal
  | PSBool
  | PSName
  | PSString
  | PSArray
  | PSDict
  | PSOperator
  | PSNull
  | PSMark
  | PSFileObj
  | PSSave
  | PSGState
  | PSFontID;

/** A byte source: the program itself, a string read as a file, or a decoding filter. */
export interface PSFile {
  /** The next byte, or -1 at the end. */
  read(): number;
  /** Put back the byte just read (one level). */
  unread(): void;
  /** Line number of the next byte, for the program file; 0 for others. */
  line(): number;
  close(): void;
  readonly closed: boolean;
  /** Bytes read so far (to report progress and limit work). */
  readonly name: string;
}

export const NULL: PSNull = { t: 'null' };
export const MARK: PSMark = { t: 'mark' };
export const TRUE: PSBool = { t: 'bool', v: true };
export const FALSE: PSBool = { t: 'bool', v: false };

const SMALL_INTS: PSInt[] = [];
for (let i = -16; i <= 256; i++) SMALL_INTS.push({ t: 'int', v: i });

export function int(v: number): PSInt {
  if (v >= -16 && v <= 256 && Number.isInteger(v)) return SMALL_INTS[v + 16];
  return { t: 'int', v };
}
export const real = (v: number): PSReal => ({ t: 'real', v });
export const bool = (v: boolean): PSBool => (v ? TRUE : FALSE);
export const litName = (v: string): PSName => ({ t: 'name', v, exec: false });
export const execName = (v: string): PSName => ({ t: 'name', v, exec: true });

/** An integer result, or a real when it does not fit in 32 bits (PLRM: integer overflow gives a real). */
export function num(v: number): PSInt | PSReal {
  return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 ? int(v) : real(v);
}

/** A PostScript error by its standard name (PLRM 3.11): stackunderflow, typecheck, rangecheck, undefined, ... */
export class PSError extends Error {
  constructor(
    readonly errorName: string,
    readonly detail = '',
    readonly line?: number,
  ) {
    super(detail ? `${errorName}: ${detail}` : errorName);
  }
}

/** Thrown when the converter must give up whatever the program does (time, memory, an unsupported feature). */
export class Fatal extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
  }
}

/** The `stop` operator, unwinding to the nearest `stopped`. */
export class StopSignal extends Error {
  constructor() {
    super('stop');
  }
}

/** The `quit` operator, or the end of a page in a program that keeps going. */
export class QuitSignal extends Error {
  constructor() {
    super('quit');
  }
}

export function typeName(o: PSObject): string {
  switch (o.t) {
    case 'int':
      return 'integertype';
    case 'real':
      return 'realtype';
    case 'bool':
      return 'booleantype';
    case 'name':
      return 'nametype';
    case 'string':
      return 'stringtype';
    case 'array':
      return o.packed ? 'packedarraytype' : 'arraytype';
    case 'dict':
      return 'dicttype';
    case 'op':
      return 'operatortype';
    case 'null':
      return 'nulltype';
    case 'mark':
      return 'marktype';
    case 'file':
      return 'filetype';
    case 'save':
      return 'savetype';
    case 'gstate':
      return 'gstatetype';
    case 'fontid':
      return 'fonttype';
  }
}

/** Latin-1 text of bytes (PostScript strings are bytes; names are kept as Latin-1 JS strings). */
export function latin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let s = '';
  const CHUNK = 8192;
  for (let i = start; i < end; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + CHUNK)));
  }
  return s;
}

export function fromLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function strBytes(o: PSString): Uint8Array {
  return o.s.data.subarray(o.off, o.off + o.len);
}

export function strText(o: PSString): string {
  return latin1(o.s.data, o.off, o.off + o.len);
}

export function arrItems(o: PSArray): PSObject[] {
  return o.a.items.slice(o.off, o.off + o.len);
}

/** The key under which a dictionary stores `k`. */
export function dictKey(k: PSObject): DictKey {
  switch (k.t) {
    case 'name':
      return k.v;
    case 'string':
      return strText(k);
    case 'int':
    case 'real':
      return k.v;
    case 'bool':
      return k.v;
    case 'null':
      return NULL;
    case 'mark':
      return MARK;
    case 'array':
      return k.a; // arrays compare by identity of their store
    case 'dict':
      return k.d;
    case 'op':
      return k.fn;
    case 'file':
      return k.f;
    case 'save':
      return `\u0000save${k.id}`;
    case 'gstate':
      return k.g as object;
    case 'fontid':
      return `\u0000font${k.id}`;
  }
}

export function isNumber(o: PSObject): o is PSInt | PSReal {
  return o.t === 'int' || o.t === 'real';
}

/** Whether an object is a procedure (an executable array or packed array). */
export function isProc(o: PSObject): o is PSArray {
  return o.t === 'array' && o.exec;
}
