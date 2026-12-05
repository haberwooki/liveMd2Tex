// Affine matrices [a b c d e f] as PostScript and PDF use them: a point (x, y) maps to (a x + c y + e, b x + d y + f).

import type { Matrix } from '../displayList';

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `m` then `n`: the matrix that applies m first (PostScript's `concat` makes CTM = M x CTM). */
export function mul(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (det === 0 || !Number.isFinite(det)) return null;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function applyDelta(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y, m[1] * x + m[3] * y];
}

export function translate(tx: number, ty: number): Matrix {
  return [1, 0, 0, 1, tx, ty];
}

export function scale(sx: number, sy: number): Matrix {
  return [sx, 0, 0, sy, 0, 0];
}

export function rotate(deg: number, cos: (d: number) => number, sin: (d: number) => number): Matrix {
  const c = cos(deg);
  const s = sin(deg);
  return [c, s, -s, c, 0, 0];
}

/** The uniform scale of a matrix that is a rotation and scale (similarity), or null when it is not one. */
export function similarityScale(m: Matrix): number | null {
  const [a, b, c, d] = m;
  const s1 = Math.hypot(a, b);
  const s2 = Math.hypot(c, d);
  if (s1 === 0) return null;
  const tol = 1e-9 * Math.max(1, s1);
  // Columns orthogonal, same length and not mirrored-or-mirrored alike: a similarity (a mirror is fine too).
  if (Math.abs(s1 - s2) > tol * 10 || Math.abs(a * c + b * d) > tol * s1 * 10) return null;
  return s1;
}
