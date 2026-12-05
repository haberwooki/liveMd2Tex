// Numbers a PDF can hold. Overflowing input (1e400 reads as Infinity, scale(1e300) times scale(1e300) overflows)
// must not reach the PDF writer, which refuses the whole figure for one bad number. Operations with a number that
// is not finite, or larger than MAX_COORD, are left out: a bad transform or clip takes everything up to its
// matching restore with it, since what it would place cannot be placed.

import type { Op, Paint, Segment } from '../displayList';

/** The largest magnitude kept, far beyond any drawing that fits a page of 14,400 pt. */
export const MAX_COORD = 1e12;

export function ok(v: number): boolean {
  return Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
}

export function okAll(vs: readonly number[]): boolean {
  for (const v of vs) if (!ok(v)) return false;
  return true;
}

export function okPath(path: readonly Segment[]): boolean {
  for (const s of path) {
    if (s.op === 'Z') continue;
    if (!ok(s.x) || !ok(s.y)) return false;
    if (s.op === 'C' && !(ok(s.x1) && ok(s.y1) && ok(s.x2) && ok(s.y2))) return false;
  }
  return true;
}

function okPaint(p: Paint): boolean {
  if (p.kind === 'color') return okAll(p.color.v);
  if (!okAll(p.coords) || !okAll(p.matrix)) return false;
  for (const s of p.stops) if (!ok(s.offset) || !okAll(s.color.v) || (s.alpha !== undefined && !ok(s.alpha))) return false;
  return true;
}

function okAlpha(a: number | undefined): boolean {
  return a === undefined || ok(a);
}

/** One operation's own numbers (a group's content is checked separately). */
export function okOp(o: Op): boolean {
  switch (o.op) {
    case 'transform':
      return okAll(o.m);
    case 'clip':
      return okPath(o.path);
    case 'fill':
      return okPath(o.path) && okPaint(o.paint) && okAlpha(o.alpha);
    case 'stroke':
      return okPath(o.path) && okPaint(o.paint) && okAlpha(o.alpha) && ok(o.style.width) && ok(o.style.miterLimit) && ok(o.style.dashPhase) && okAll(o.style.dash);
    case 'image':
      return okAlpha(o.alpha);
    case 'group':
      return ok(o.alpha);
    default:
      return true;
  }
}

/** The operations with every bad one left out; `dropped` counts the painting operations lost. */
export function dropNonFinite(ops: readonly Op[]): { ops: Op[]; dropped: number } {
  const out: Op[] = [];
  let dropped = 0;
  let depth = 0;
  let skipping = false;
  let skipLevel = 0;
  for (const o of ops) {
    if (skipping) {
      if (o.op === 'save') depth++;
      else if (o.op === 'restore') {
        depth--;
        if (depth < skipLevel) {
          skipping = false;
          out.push(o);
        }
      } else if (o.op !== 'transform' && o.op !== 'clip') dropped++;
      continue;
    }
    if (o.op === 'save') {
      depth++;
      out.push(o);
    } else if (o.op === 'restore') {
      depth--;
      out.push(o);
    } else if (!okOp(o)) {
      dropped++;
      if (o.op === 'transform' || o.op === 'clip') {
        skipping = true;
        skipLevel = depth;
      }
    } else if (o.op === 'group') {
      const inner = dropNonFinite(o.ops);
      dropped += inner.dropped;
      out.push({ ...o, ops: inner.ops });
    } else out.push(o);
  }
  return { ops: out, dropped };
}
