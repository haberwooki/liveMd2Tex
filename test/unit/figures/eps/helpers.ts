// Helpers for the EPS interpreter tests: run a bit of PostScript and look at the operand stack or the figure.

import type { ConvertFailure, ConvertLimits, Figure, Op } from '../../../../src/shared/figures/displayList';
import { ProgramFile } from '../../../../src/shared/figures/eps/files';
import { convertEps, makeInterpreter } from '../../../../src/shared/figures/eps/index';
import type { Interp } from '../../../../src/shared/figures/eps/interpreter';
import type { PSObject } from '../../../../src/shared/figures/eps/objects';
import { cvsText } from '../../../../src/shared/figures/eps/ops-core';

export const LIMITS: ConvertLimits = { timeMs: 10_000, memoryBytes: 256 * 1024 * 1024 };

export const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

/** Run PostScript; the interpreter afterwards. Throws what the run throws. */
export function run(src: string, limits: ConvertLimits = LIMITS): Interp {
  const { ip } = makeInterpreter(limits, [0, 0, 612, 792]);
  ip.runProgram(new ProgramFile(enc(src)));
  return ip;
}

function show(o: PSObject): string {
  switch (o.t) {
    case 'string':
      return `(${cvsText(o)})`;
    case 'name':
      return o.exec ? o.v : `/${o.v}`;
    case 'array':
      return `${o.exec ? '{' : '['}${o.a.items
        .slice(o.off, o.off + o.len)
        .map(show)
        .join(' ')}${o.exec ? '}' : ']'}`;
    case 'mark':
      return '-mark-';
    case 'null':
      return 'null';
    case 'dict':
      return '-dict-';
    default:
      return cvsText(o);
  }
}

/** The operand stack after running `src`, bottom first, as text. */
export function stack(src: string): string[] {
  const ip = run(src);
  return ip.ostack.slice(0, ip.sp).map(show);
}

/** The stack as one string, items separated by spaces. */
export const st = (src: string): string => stack(src).join(' ');

export function eps(body: string, box = '0 0 100 100', limits: ConvertLimits = LIMITS): Figure | ConvertFailure {
  return convertEps(enc(`%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: ${box}\n%%EndComments\n${body}\n`), limits);
}

export function figure(body: string, box?: string): Figure {
  const r = eps(body, box);
  if ('failed' in r) throw new Error(`conversion failed: ${r.message} (line ${r.line})`);
  return r;
}

/** Ops of a kind. */
export function opsOf<K extends Op['op']>(f: Figure, kind: K): Extract<Op, { op: K }>[] {
  return f.ops.filter((o): o is Extract<Op, { op: K }> => o.op === kind);
}

export function round(v: number, d = 4): number {
  return Math.round(v * 10 ** d) / 10 ** d;
}
