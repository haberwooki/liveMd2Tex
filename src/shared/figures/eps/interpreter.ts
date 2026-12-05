// The PostScript interpreter core (PLRM chapter 3): the operand, dictionary and execution stacks, the execution
// loop, errors and `stopped`, VM save and restore, and the budget checks. Operators live in ops-*.ts and are
// installed into systemdict by `installOperators`.
//
// The execution stack is explicit (no JavaScript recursion for procedures, loops or names), so a program that
// recurses without end hits the execution-stack cap, and `exit`, `stop` and errors unwind it directly. Operators
// that must run PostScript and use the answer before they return (an image's data procedure, a tint transform, a
// Type 3 glyph) call `runNested`, which runs a fenced part of the same stack; its depth is capped.
//
// VM save and restore (PLRM 3.7.3): every string, array and dictionary store carries the id of the save that was
// innermost when it was made or last copied. The first change to a store under a newer save copies its contents
// into that save's journal; `restore` puts the copies back, newest first. Stores made in global VM are never
// journaled. The memory budget counts the bytes of composite objects made (and journal copies); `restore` gives back
// what was made after the save.

import type { ConvertLimits } from '../displayList';
import { ProgramFile } from './files';
import {
  type ArrayStore,
  type DictStore,
  type PSArray,
  type PSDict,
  type PSFile,
  type PSFileObj,
  type PSName,
  type PSObject,
  type PSOperator,
  type PSString,
  type StringStore,
  Fatal,
  MARK,
  NULL,
  PSError,
  QuitSignal,
  StopSignal,
  bool,
  dictKey,
  execName,
  fromLatin1,
  int,
  isNumber,
  litName,
  strText,
  typeName,
} from './objects';
import { Scanner } from './scanner';

/** Caps that keep a hostile program from running away (generous: Level 2 has no fixed limits). */
export const CAPS = {
  operandStack: 100_000,
  dictStack: 1_000,
  execStack: 10_000,
  nestedRuns: 48,
  stringLength: 16 * 1024 * 1024,
  arrayLength: 4 * 1024 * 1024,
  /** Bytes one filter may produce. */
  decodedStream: 256 * 1024 * 1024,
  /** Samples of one image (width x height). */
  imagePixels: 100_000_000,
};

type Frame =
  | { k: 'proc'; a: PSArray; i: number }
  | { k: 'file'; f: PSFile }
  | { k: 'loop'; name: string; step: (ip: Interp) => boolean }
  | { k: 'obj'; o: PSObject }
  | { k: 'stopped' }
  | { k: 'native'; fn: (ip: Interp) => void }
  | { k: 'sentinel' };

interface SaveLevel {
  id: number;
  journal: (() => void)[];
  vmUsed: number;
  vmGlobal: number;
  gDepth: number;
  global: boolean;
}

/** Things the graphics side (graphics.ts) does when VM is saved and restored. */
export interface GraphicsHooks {
  /** `save`: an implicit gsave; returns the depth to come back to. */
  saveDepth(): number;
  /** `restore`: back to that depth (grestoreall to it, then one grestore). */
  restoreDepth(depth: number): void;
}

export interface Warning {
  message: string;
  line?: number;
}

export class Interp {
  // Operand stack: slots above `sp` may hold stale values, so an operator that fails is undone by resetting `sp`.
  ostack: PSObject[] = [];
  sp = 0;
  dstack: PSDict[] = [];
  estack: Frame[] = [];

  readonly systemdict: PSDict;
  readonly userdict: PSDict;
  readonly globaldict: PSDict;
  readonly errordict: PSDict;
  readonly errorInfo: PSDict; // $error
  readonly scanner: Scanner;

  /** The program file (the outermost current file). */
  program: ProgramFile | null = null;
  readonly warnings: Warning[] = [];
  private warned = new Set<string>();

  /** Line of the name being executed, for messages. */
  line = 0;
  private opStart = 0; // sp when the current operator began
  private command: PSObject = NULL;

  // VM
  private saves: SaveLevel[] = [];
  private nextSaveId = 1;
  vmUsed = 0;
  /** The part of vmUsed in global VM. */
  vmGlobal = 0;
  globalMode = false;
  packing = false;
  private nested = 0;

  // Budget
  private readonly deadline: number;
  private readonly memoryLimit: number;
  private ticks = 0;
  graphics: GraphicsHooks | null = null;
  /** Data the operator modules keep on the interpreter (graphics state, fonts, resources). */
  readonly ext: Record<string, unknown> = {};

  constructor(readonly limits: ConvertLimits) {
    this.deadline = now() + Math.max(1, limits.timeMs);
    this.memoryLimit = Math.max(1 << 20, limits.memoryBytes);
    this.systemdict = this.newDict(512, true);
    this.systemdict.d.tag = 'systemdict';
    this.globaldict = this.newDict(64, true);
    this.userdict = this.newDict(256, false);
    this.errordict = this.newDict(32, false);
    this.errorInfo = this.newDict(16, false);
    this.dstack = [this.systemdict, this.globaldict, this.userdict];
    this.scanner = new Scanner({
      newString: (b) => this.newString(b),
      newArray: (items, exec) => this.newArray(items, exec),
      maxLength: CAPS.stringLength,
      maxItems: CAPS.arrayLength,
      charge: (bytes) => {
        this.alloc(bytes);
        this.tick();
      },
      immediate: (name, line) => {
        const v = this.lookup(name);
        if (v === undefined) throw new PSError('undefined', name, line);
        return v;
      },
    });
  }

  // ---- budget -------------------------------------------------------------------------------------------------

  /**
   * Count bytes of new data against the memory budget. `global`: global VM, which `restore` does not give back
   * (PLRM 3.7.2), so a save/allocate-global/restore loop stays charged.
   */
  alloc(bytes: number, global = false): void {
    this.vmUsed += bytes;
    if (global) this.vmGlobal += bytes;
    if (this.vmUsed > this.memoryLimit) {
      throw new Fatal(`the figure needs more memory than the converter allows (${Math.round(this.memoryLimit / 1048576)} MB)`, this.line);
    }
  }

  /** Bytes the memory budget has left. */
  remaining(): number {
    return Math.max(0, this.memoryLimit - this.vmUsed);
  }

  /** Check the clock (cheap: looks at the time every 1024 calls). */
  tick(): void {
    if ((++this.ticks & 1023) === 0 && now() > this.deadline) {
      throw new Fatal(`the figure took longer than the converter allows (${this.limits.timeMs} ms)`, this.line);
    }
  }

  warn(message: string, once = true): void {
    if (once) {
      if (this.warned.has(message)) return;
      this.warned.add(message);
    }
    if (this.warnings.length < 100) this.warnings.push({ message, line: this.line || undefined });
  }

  // ---- making objects ---------------------------------------------------------------------------------------

  private stamp(): number {
    return this.saves.length > 0 ? this.saves[this.saves.length - 1].id : 0;
  }

  newString(bytes: Uint8Array | number): PSString {
    const n = typeof bytes === 'number' ? checkLength(bytes, CAPS.stringLength) : bytes.length;
    if (n > CAPS.stringLength) throw new PSError('limitcheck', 'string too long');
    this.alloc(n + 32, this.globalMode);
    const data = typeof bytes === 'number' ? new Uint8Array(n) : bytes;
    const s: StringStore = { data, stamp: this.stamp(), global: this.globalMode };
    return { t: 'string', s, off: 0, len: data.length, exec: false };
  }

  newStringText(text: string): PSString {
    return this.newString(fromLatin1(text));
  }

  newArray(items: PSObject[] | number, exec = false): PSArray {
    const n = typeof items === 'number' ? checkLength(items, CAPS.arrayLength) : items.length;
    if (n > CAPS.arrayLength) throw new PSError('limitcheck', 'array too long');
    this.alloc(n * 16 + 32, this.globalMode);
    const list = typeof items === 'number' ? new Array<PSObject>(n).fill(NULL) : items;
    const a: ArrayStore = { items: list, stamp: this.stamp(), global: this.globalMode };
    return { t: 'array', a, off: 0, len: list.length, exec };
  }

  newDict(maxLength: number, global = this.globalMode): PSDict {
    this.alloc(64, global);
    const d: DictStore = { map: new Map(), maxLength: Math.max(0, maxLength), stamp: this.stamp(), global, readonly: false };
    return { t: 'dict', d };
  }

  // ---- VM journal -------------------------------------------------------------------------------------------

  private journal(store: { stamp: number; global: boolean }, undo: () => void, bytes: number): void {
    const top = this.saves[this.saves.length - 1];
    const old = store.stamp;
    top.journal.push(() => {
      undo();
      store.stamp = old;
    });
    store.stamp = top.id;
    this.alloc(bytes);
  }

  touchString(s: StringStore): void {
    if (this.saves.length === 0 || s.global || s.stamp === this.stamp()) return;
    const copy = s.data.slice();
    this.journal(s, () => (s.data = copy), copy.length);
  }

  touchArray(a: ArrayStore): void {
    if (this.saves.length === 0 || a.global || a.stamp === this.stamp()) return;
    const copy = a.items.slice();
    this.journal(a, () => (a.items = copy), copy.length * 16);
  }

  touchDict(d: DictStore): void {
    if (this.saves.length === 0 || d.global || d.stamp === this.stamp()) return;
    const copy = new Map(d.map);
    const ro = d.readonly;
    this.journal(
      d,
      () => {
        d.map = copy;
        d.readonly = ro;
      },
      copy.size * 32,
    );
  }

  /** `save`: a new save level. */
  save(): number {
    const gDepth = this.graphics ? this.graphics.saveDepth() : 0;
    const id = this.nextSaveId++;
    this.saves.push({ id, journal: [], vmUsed: this.vmUsed, vmGlobal: this.vmGlobal, gDepth, global: this.globalMode });
    return id;
  }

  /** `restore` to the save with this id (and every save made after it). */
  restore(id: number): void {
    const at = this.saves.findIndex((s) => s.id === id);
    if (at < 0) throw new PSError('invalidrestore', 'that save is no longer active');
    for (let i = this.saves.length - 1; i >= at; i--) {
      const s = this.saves[i];
      for (let j = s.journal.length - 1; j >= 0; j--) s.journal[j]();
    }
    const target = this.saves[at];
    this.saves.length = at;
    // Local VM made after the save is given back; global VM made since stays charged.
    this.vmUsed = Math.min(this.vmUsed, target.vmUsed + (this.vmGlobal - target.vmGlobal));
    this.globalMode = target.global;
    if (this.graphics) this.graphics.restoreDepth(target.gDepth);
  }

  get saveCount(): number {
    return this.saves.length;
  }

  // ---- dictionaries -----------------------------------------------------------------------------------------

  dictGet(d: PSDict, key: PSObject | string): PSObject | undefined {
    const e = d.d.map.get(typeof key === 'string' ? key : dictKey(key));
    return e?.v;
  }

  dictPut(d: PSDict, key: PSObject | string, value: PSObject): void {
    const store = d.d;
    const k = typeof key === 'string' ? key : dictKey(key);
    this.touchDict(store);
    if (!store.map.has(k)) {
      this.alloc(48, store.global);
      if (store.map.size >= store.maxLength) store.maxLength = store.map.size + 1; // Level 2 dictionaries grow
    }
    let keyObj: PSObject;
    if (typeof key === 'string') keyObj = litName(key);
    else if (key.t === 'string') keyObj = litName(strText(key));
    else if (key.t === 'name' && key.exec) keyObj = litName(key.v);
    else keyObj = key;
    store.map.set(k, { k: keyObj, v: value });
  }

  dictUndef(d: PSDict, key: PSObject): void {
    this.touchDict(d.d);
    d.d.map.delete(dictKey(key));
  }

  /** The value of a name in the dictionary stack, top down. */
  lookup(name: string): PSObject | undefined {
    for (let i = this.dstack.length - 1; i >= 0; i--) {
      const e = this.dstack[i].d.map.get(name);
      if (e !== undefined) return e.v;
    }
    return undefined;
  }

  lookupKey(key: PSObject): PSObject | undefined {
    const k = dictKey(key);
    for (let i = this.dstack.length - 1; i >= 0; i--) {
      const e = this.dstack[i].d.map.get(k);
      if (e !== undefined) return e.v;
    }
    return undefined;
  }

  /** The topmost dictionary on the stack that holds the key. */
  where(key: PSObject): PSDict | undefined {
    const k = dictKey(key);
    for (let i = this.dstack.length - 1; i >= 0; i--) {
      if (this.dstack[i].d.map.has(k)) return this.dstack[i];
    }
    return undefined;
  }

  currentDict(): PSDict {
    return this.dstack[this.dstack.length - 1];
  }

  beginDict(d: PSDict): void {
    if (this.dstack.length >= CAPS.dictStack) throw new PSError('dictstackoverflow');
    this.dstack.push(d);
  }

  // ---- operators --------------------------------------------------------------------------------------------

  /** Install operators into systemdict. */
  defineOps(ops: Record<string, (ip: Interp) => void>): void {
    for (const [name, fn] of Object.entries(ops)) {
      const op: PSOperator = { t: 'op', name, fn };
      this.systemdict.d.map.set(name, { k: litName(name), v: op });
    }
  }

  defineSystem(name: string, value: PSObject): void {
    this.systemdict.d.map.set(name, { k: litName(name), v: value });
  }

  // ---- operand stack ----------------------------------------------------------------------------------------

  push(o: PSObject): void {
    if (this.sp >= CAPS.operandStack) throw new PSError('stackoverflow');
    this.ostack[this.sp++] = o;
  }

  pop(): PSObject {
    if (this.sp <= 0) throw new PSError('stackunderflow');
    return this.ostack[--this.sp];
  }

  /** The object `n` below the top (0 = top), without popping. */
  peek(n = 0): PSObject {
    if (n >= this.sp) throw new PSError('stackunderflow');
    return this.ostack[this.sp - 1 - n];
  }

  need(n: number): void {
    if (this.sp < n) throw new PSError('stackunderflow');
  }

  popNum(): number {
    const o = this.pop();
    if (o.t === 'int' || o.t === 'real') return o.v;
    throw new PSError('typecheck', `expected a number, got ${typeName(o)}`);
  }

  popInt(): number {
    const o = this.pop();
    if (o.t === 'int') return o.v;
    if (o.t === 'real' && Number.isInteger(o.v)) return o.v; // lenient: an integral real
    throw new PSError('typecheck', `expected an integer, got ${typeName(o)}`);
  }

  popBool(): boolean {
    const o = this.pop();
    if (o.t === 'bool') return o.v;
    throw new PSError('typecheck', `expected a boolean, got ${typeName(o)}`);
  }

  popString(): PSString {
    const o = this.pop();
    if (o.t === 'string') return o;
    throw new PSError('typecheck', `expected a string, got ${typeName(o)}`);
  }

  popArray(): PSArray {
    const o = this.pop();
    if (o.t === 'array') return o;
    throw new PSError('typecheck', `expected an array, got ${typeName(o)}`);
  }

  popProc(): PSArray {
    const o = this.pop();
    if (o.t === 'array') return o; // a literal array is executed like a procedure by `exec`-style operators
    throw new PSError('typecheck', `expected a procedure, got ${typeName(o)}`);
  }

  popDict(): PSDict {
    const o = this.pop();
    if (o.t === 'dict') return o;
    throw new PSError('typecheck', `expected a dictionary, got ${typeName(o)}`);
  }

  popName(): string {
    const o = this.pop();
    if (o.t === 'name') return o.v;
    if (o.t === 'string') return strText(o);
    throw new PSError('typecheck', `expected a name, got ${typeName(o)}`);
  }

  popFile(): PSFileObj {
    const o = this.pop();
    if (o.t === 'file') return o;
    throw new PSError('typecheck', `expected a file, got ${typeName(o)}`);
  }

  /** Pop `n` numbers; the first in the result is the deepest. */
  popNums(n: number): number[] {
    this.need(n);
    const out = new Array<number>(n);
    for (let i = n - 1; i >= 0; i--) out[i] = this.popNum();
    return out;
  }

  /** Count operands above the topmost mark; -1 when none. */
  countToMark(): number {
    for (let i = this.sp - 1; i >= 0; i--) if (this.ostack[i].t === 'mark') return this.sp - 1 - i;
    return -1;
  }

  // ---- execution --------------------------------------------------------------------------------------------

  private pushFrame(f: Frame): void {
    if (this.estack.length >= CAPS.execStack) throw new PSError('execstackoverflow');
    this.estack.push(f);
  }

  /** Run a procedure (or any object) as `exec` does: pushed on the execution stack, run by the loop. */
  execObj(o: PSObject): void {
    switch (o.t) {
      case 'name':
        if (!o.exec) {
          this.push(o);
          return;
        }
        this.execName(o);
        return;
      case 'op':
        this.callOp(o);
        return;
      case 'array':
        if (o.exec) {
          if (o.len > 0) this.pushFrame({ k: 'proc', a: o, i: 0 });
        } else this.push(o);
        return;
      case 'string':
        if (o.exec) this.pushFrame({ k: 'file', f: stringFile(o) });
        else this.push(o);
        return;
      case 'file':
        if (o.exec) this.pushFrame({ k: 'file', f: o.f });
        else this.push(o);
        return;
      case 'null':
        return;
      default:
        this.push(o);
    }
  }

  private execName(n: PSName): void {
    if (n.line) this.line = n.line;
    const v = this.lookup(n.v);
    if (v === undefined) {
      this.command = n;
      this.opStart = this.sp;
      throw new PSError('undefined', n.v, n.line);
    }
    switch (v.t) {
      case 'op':
        this.callOp(v);
        return;
      case 'array':
        if (v.exec) {
          if (v.len > 0) this.pushFrame({ k: 'proc', a: v, i: 0 });
        } else this.push(v);
        return;
      case 'name':
        if (v.exec) this.pushFrame({ k: 'obj', o: v });
        else this.push(v);
        return;
      default:
        if ((v.t === 'string' || v.t === 'file') && v.exec) this.pushFrame({ k: 'obj', o: v });
        else this.push(v);
    }
  }

  private callOp(op: PSOperator): void {
    this.command = op;
    this.opStart = this.sp;
    op.fn(this);
  }

  /** An item met inside a procedure or read from a file: procedures are pushed, names and operators run. */
  private execItem(o: PSObject): void {
    switch (o.t) {
      case 'name':
        if (o.exec) this.execName(o);
        else this.push(o);
        return;
      case 'op':
        this.callOp(o);
        return;
      case 'string':
      case 'file':
        if (o.exec) this.execObj(o);
        else this.push(o);
        return;
      default:
        this.push(o);
    }
  }

  pushLoop(name: string, step: (ip: Interp) => boolean): void {
    this.pushFrame({ k: 'loop', name, step });
  }

  pushStopped(): void {
    this.pushFrame({ k: 'stopped' });
  }

  pushNative(fn: (ip: Interp) => void): void {
    this.pushFrame({ k: 'native', fn });
  }

  pushFile(f: PSFile): void {
    this.pushFrame({ k: 'file', f });
  }

  /** The file currently being executed (for `currentfile`), or null. */
  currentFile(): PSFile | null {
    for (let i = this.estack.length - 1; i >= 0; i--) {
      const f = this.estack[i];
      if (f.k === 'file') return f.f;
    }
    return null;
  }

  /** `exit`: leave the innermost loop. */
  exitLoop(): void {
    for (let i = this.estack.length - 1; i >= 0; i--) {
      const f = this.estack[i];
      if (f.k === 'loop') {
        this.estack.length = i;
        return;
      }
      if (f.k === 'stopped' || f.k === 'sentinel' || f.k === 'file') break;
    }
    throw new PSError('invalidexit');
  }

  /** Execution-stack depth (countexecstack). */
  execDepth(): number {
    return this.estack.length;
  }

  /** Run `o` now and return when it has finished (an operator's callback into PostScript). */
  runNested(o: PSObject): void {
    if (this.nested >= CAPS.nestedRuns) throw new PSError('limitcheck', 'procedures nested too deeply');
    const base = this.estack.length;
    const savedOpStart = this.opStart;
    const savedCommand = this.command;
    this.pushFrame({ k: 'sentinel' });
    this.nested++;
    try {
      this.execObj(o);
      this.loop(base + 1);
    } finally {
      this.nested--;
      this.estack.length = base;
      this.opStart = savedOpStart;
      this.command = savedCommand;
    }
  }

  /** Run the whole program. Errors not caught by `stopped` end the run with a Fatal. */
  runProgram(f: ProgramFile): void {
    this.program = f;
    this.pushFrame({ k: 'file', f });
    try {
      this.loop(0);
    } catch (e) {
      if (e instanceof QuitSignal) return;
      throw e;
    }
  }

  /** Run a piece of PostScript text (the interpreter's own prologue). */
  runText(text: string): void {
    this.pushFrame({ k: 'file', f: stringFile(this.newStringText(text)) });
    this.loop(0);
  }

  private loop(base: number): void {
    for (;;) {
      try {
        this.steps(base);
        return;
      } catch (e) {
        this.handle(e, base);
      }
    }
  }

  private steps(base: number): void {
    const es = this.estack;
    while (es.length > base) {
      if ((++this.ticks & 1023) === 0 && now() > this.deadline) {
        throw new Fatal(`the figure took longer than the converter allows (${this.limits.timeMs} ms)`, this.line);
      }
      const fr = es[es.length - 1];
      this.opStart = this.sp;
      switch (fr.k) {
        case 'proc': {
          const a = fr.a;
          if (fr.i >= a.len) {
            es.pop();
            break;
          }
          const o = a.a.items[a.off + fr.i++];
          if (fr.i >= a.len) es.pop(); // tail call: the frame is gone before its last item runs
          this.execItem(o);
          break;
        }
        case 'file': {
          if (fr.f === this.program) this.line = this.program.line();
          const tok = this.scanner.next(fr.f);
          if (tok === null) {
            es.pop();
            break;
          }
          this.execItem(tok);
          break;
        }
        case 'loop':
          if (!fr.step(this)) {
            // The step pushed nothing; the loop is over. It is still on top.
            es.pop();
          }
          break;
        case 'obj':
          es.pop();
          this.execObj(fr.o);
          break;
        case 'stopped':
          es.pop();
          this.push(bool(false));
          break;
        case 'native':
          es.pop();
          fr.fn(this);
          break;
        case 'sentinel':
          return;
      }
    }
  }

  /** An exception from a step: PostScript errors go through errordict; `stop` unwinds to `stopped`. */
  private handle(e: unknown, base: number): void {
    if (e instanceof PSError) {
      // Undo the failed operator's pops, push the command (PLRM 3.11.1) and record $error.
      this.sp = this.opStart;
      const cmd = this.command;
      const line = e.line ?? this.line;
      this.recordError(e, cmd, line);
      try {
        this.push(cmd);
      } catch {
        // stack full: leave it
      }
      const handler = this.dictGet(this.errordict, e.errorName);
      if (handler && handler.t === 'array' && handler.exec) {
        // A handler the program installed: run it in place of the default (which is `stop`).
        this.pushFrame({ k: 'proc', a: handler, i: 0 });
        return;
      }
      this.unwind(base, new PSError(e.errorName, e.detail, line), cmd);
      return;
    }
    if (e instanceof StopSignal) {
      this.unwind(base, (e as StopSignal & { error?: PSError }).error ?? null, NULL);
      return;
    }
    throw e;
  }

  private recordError(e: PSError, cmd: PSObject, line: number): void {
    const ed = this.errorInfo;
    this.dictPut(ed, 'newerror', bool(true));
    this.dictPut(ed, 'errorname', litName(e.errorName));
    this.dictPut(ed, 'command', cmd);
    this.dictPut(ed, 'errorinfo', NULL);
    this.dictPut(ed, 'ostack', NULL);
    this.dictPut(ed, 'estack', NULL);
    this.dictPut(ed, 'dstack', NULL);
    this.dictPut(ed, 'recordstacks', bool(false));
    this.dictPut(ed, 'binary', bool(false));
    this.lastError = { e, cmd, line };
  }

  lastError: { e: PSError; cmd: PSObject; line: number } | null = null;

  /** Unwind the execution stack to the nearest `stopped` (push true) or out of this run. */
  private unwind(base: number, err: PSError | null, cmd: PSObject): void {
    const es = this.estack;
    while (es.length > base) {
      const f = es.pop() as Frame;
      if (f.k === 'stopped') {
        this.push(bool(true));
        return;
      }
      if (f.k === 'sentinel') {
        es.push(f);
        break;
      }
    }
    // Not caught inside this run: leave it (the nested run's caller fails, or the program ends).
    const sig = new StopSignal() as StopSignal & { error?: PSError; cmd?: PSObject };
    sig.error = err ?? undefined;
    sig.cmd = cmd;
    if (base === 0) {
      if (!err) throw new QuitSignal(); // `stop` outside any `stopped` ends the job
      throw new Fatal(errorMessage(err, cmd), err.line ?? this.line);
    }
    throw sig;
  }
}

function checkLength(n: number, cap: number): number {
  if (!Number.isInteger(n) || n < 0) throw new PSError('rangecheck', 'negative length');
  if (n > cap) throw new PSError('limitcheck', `length ${n} is over the converter's limit`);
  return n;
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** A string object read as a file. */
export function stringFile(o: PSString): PSFile {
  const bytes = o.s.data.subarray(o.off, o.off + o.len);
  let pos = 0;
  let closed = false;
  return {
    name: '%string',
    read: () => (closed || pos >= bytes.length ? -1 : bytes[pos++]),
    unread: () => {
      if (pos > 0) pos--;
    },
    line: () => 0,
    close: () => {
      closed = true;
    },
    get closed() {
      return closed;
    },
  };
}

/** Operators the PostScript language has that this converter does not run: named in the failure message. */
const KNOWN_UNSUPPORTED = new Set([
  'file',
  'run',
  'deletefile',
  'renamefile',
  'filenameforall',
  'setfileposition',
  'fileposition',
  'write',
  'writestring',
  'writehexstring',
  'writeobject',
  'printobject',
  'setobjectformat',
  'currentobjectformat',
  'defineuserobject',
  'execuserobject',
  'undefineuserobject',
  'composefont',
  'setucacheparams',
  'ucachestatus',
  'ucache',
  'uappend',
  'ufill',
  'ueofill',
  'ustroke',
  'ustrokepath',
  'inufill',
  'inueofill',
  'inustroke',
  'infill',
  'ineofill',
  'instroke',
  'startjob',
  'superexec',
]);

export function errorMessage(err: PSError, cmd: PSObject): string {
  const name = cmd.t === 'name' ? cmd.v : cmd.t === 'op' ? cmd.name : err.detail;
  if (err.errorName === 'undefined') {
    const what = cmd.t === 'name' ? cmd.v : err.detail;
    if (KNOWN_UNSUPPORTED.has(what)) return `the PostScript operator \`${what}\` is not supported by this converter`;
    return `the PostScript name \`${what}\` is not defined (an operator this converter does not support, or a broken file)`;
  }
  if (err.errorName === 'unsupported') return `the PostScript operator \`${name}\` is not supported by this converter${err.detail ? ` (${err.detail})` : ''}`;
  return `PostScript error ${err.errorName} in \`${name}\`${err.detail && err.detail !== name ? ` (${err.detail})` : ''}`;
}

export { MARK, NULL, execName, int, isNumber, litName };
