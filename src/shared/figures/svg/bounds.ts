// The box of a list of drawing operations: the geometric box (fills, the area of strokes' paths, images) or the
// visual one (strokes widened by half their width, as Inkscape's "drawing" area does), cut by the clips in force.

import type { Matrix, Op } from '../displayList';
import { addPoint, emptyBox, intersectBox, isEmptyBox, multiply, pathBox, transformBox, unionBox, type Box } from './geometry';

export function opsBox(ops: Op[], m: Matrix, visual: boolean, tick?: () => void): Box {
  const box = emptyBox();
  walk(ops, m, undefined, visual, box, tick);
  return box;
}

function walk(ops: Op[], start: Matrix, startClip: Box | undefined, visual: boolean, box: Box, tick?: () => void): void {
  let m = start;
  let clip = startClip;
  const stack: { m: Matrix; clip: Box | undefined }[] = [];
  const add = (b: Box): void => {
    if (isEmptyBox(b)) return;
    unionBox(box, clip ? intersectBox(b, clip) : b);
  };
  for (const op of ops) {
    tick?.();
    switch (op.op) {
      case 'save':
        stack.push({ m, clip });
        break;
      case 'restore': {
        const s = stack.pop();
        if (s) ({ m, clip } = s);
        break;
      }
      case 'transform':
        m = multiply(op.m, m);
        break;
      case 'clip': {
        const b = pathBox(op.path, m);
        clip = clip ? intersectBox(clip, b) : b;
        break;
      }
      case 'fill':
        add(pathBox(op.path, m));
        break;
      case 'stroke': {
        const b = pathBox(op.path, m);
        if (visual && !isEmptyBox(b)) {
          const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
          const half = (op.style.width * scale) / 2;
          b[0] -= half;
          b[1] -= half;
          b[2] += half;
          b[3] += half;
        }
        add(b);
        break;
      }
      case 'image':
        add(transformBox([0, 0, 1, 1], m));
        break;
      case 'group': {
        const inner = emptyBox();
        walk(op.ops, m, clip, visual, inner, tick);
        add(inner);
        break;
      }
    }
  }
}

/** Adds a point to a box (re-exported for callers that grow boxes by hand). */
export { addPoint };
