// Helpers for the SVG converter's unit tests: convert a string, flatten the operations, and make small PNG files.

import * as assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import type { ConvertFailure, ConvertLimits, Figure, Matrix, Op, Segment } from '../../../../src/shared/figures/displayList';
import { convertSvg, convertSvgForLatex, type LatexSvgOptions, type SvgOptions } from '../../../../src/shared/figures/svg/index';

export const LIMITS: ConvertLimits = { timeMs: 10_000, memoryBytes: 256 * 1024 * 1024 };

export function svg(body: string, attrs = 'width="100" height="100"'): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${body}</svg>`;
}

export function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function isFailure(r: unknown): r is ConvertFailure {
  return typeof r === 'object' && r !== null && (r as ConvertFailure).failed === true;
}

export function convert(source: string, options: SvgOptions = {}, limits: ConvertLimits = LIMITS): Figure {
  const r = convertSvg(bytes(source), limits, options);
  if (isFailure(r)) assert.fail(`conversion failed: ${r.message} (line ${r.line})`);
  return r;
}

export function convertLatex(source: string, options: Partial<LatexSvgOptions> = {}, limits: ConvertLimits = LIMITS): { figure: Figure; pdfTex: string } {
  const r = convertSvgForLatex(bytes(source), limits, { pdfName: 'fig_svg-tex.pdf', ...options });
  if (isFailure(r)) assert.fail(`conversion failed: ${r.message} (line ${r.line})`);
  return r;
}

export function fail(source: string | Uint8Array, options: SvgOptions = {}, limits: ConvertLimits = LIMITS): ConvertFailure {
  const r = convertSvg(typeof source === 'string' ? bytes(source) : source, limits, options);
  if (!isFailure(r)) assert.fail('conversion was expected to fail');
  return r;
}

/** Every operation, groups opened, in drawing order. */
export function flat(ops: Op[]): Op[] {
  const out: Op[] = [];
  for (const o of ops) {
    out.push(o);
    if (o.op === 'group') out.push(...flat(o.ops));
  }
  return out;
}

export function ofKind<K extends Op['op']>(fig: Figure, kind: K): Extract<Op, { op: K }>[] {
  return flat(fig.ops).filter((o) => o.op === kind) as Extract<Op, { op: K }>[];
}

/** Paint operations with the full matrix (PDF space) in force when each is drawn. */
export function painted(fig: Figure): { op: Op; m: Matrix }[] {
  const out: { op: Op; m: Matrix }[] = [];
  const walk = (ops: Op[], start: Matrix): void => {
    let m = start;
    const stack: Matrix[] = [];
    for (const o of ops) {
      if (o.op === 'save') stack.push(m);
      else if (o.op === 'restore') m = stack.pop() ?? m;
      else if (o.op === 'transform') m = mul(o.m, m);
      else if (o.op === 'group') walk(o.ops, m);
      else if (o.op === 'fill' || o.op === 'stroke' || o.op === 'image') out.push({ op: o, m });
    }
  };
  walk(fig.ops, [1, 0, 0, 1, 0, 0]);
  return out;
}

export function mul(a: Matrix, b: Matrix): Matrix {
  return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
}

export function pt(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** The end points of a path's segments, rounded, as "M x y L x y ..." for easy comparison. */
export function pathText(path: Segment[], digits = 3): string {
  const f = (v: number): string => {
    const r = Number(v.toFixed(digits));
    return String(Object.is(r, -0) ? 0 : r);
  };
  return path
    .map((s) => {
      if (s.op === 'Z') return 'Z';
      if (s.op === 'C') return `C ${f(s.x1)} ${f(s.y1)} ${f(s.x2)} ${f(s.y2)} ${f(s.x)} ${f(s.y)}`;
      return `${s.op} ${f(s.x)} ${f(s.y)}`;
    })
    .join(' ');
}

export function near(actual: number, expected: number, tol = 1e-6, what = 'value'): void {
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual} is not within ${tol} of ${expected}`);
}

// ---- PNG files for tests ---------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const v of b) c = CRC_TABLE[(c ^ v) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export interface PngSpec {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  depth: number;
  /** Rows of samples at the bit depth (unpacked: one number per sample). */
  samples: number[][];
  palette?: number[];
  trns?: number[];
  interlace?: boolean;
  /** Row filter to use for every row (0-4). */
  filter?: number;
}

function packRow(samples: number[], depth: number): number[] {
  if (depth === 8) return samples.slice();
  if (depth === 16) return samples.flatMap((v) => [v >> 8, v & 255]);
  const out: number[] = [];
  let byte = 0;
  let bits = 0;
  for (const v of samples) {
    byte = (byte << depth) | v;
    bits += depth;
    if (bits === 8) {
      out.push(byte);
      byte = 0;
      bits = 0;
    }
  }
  if (bits) out.push(byte << (8 - bits));
  return out;
}

function filterRow(row: number[], prev: number[], bpp: number, f: number): number[] {
  const out = [f];
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i] ?? 0;
    const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
    let p = 0;
    if (f === 1) p = a;
    else if (f === 2) p = b;
    else if (f === 3) p = (a + b) >> 1;
    else if (f === 4) {
      const q = a + b - c;
      const pa = Math.abs(q - a);
      const pb = Math.abs(q - b);
      const pc = Math.abs(q - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out.push((row[i] - p) & 255);
  }
  return out;
}

export function makePng(spec: PngSpec): Uint8Array {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[spec.colorType];
  const bpp = Math.max(1, (channels * spec.depth) >> 3);
  const filter = spec.filter ?? 0;
  const raw: number[] = [];
  const passes = spec.interlace
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  for (const [x0, y0, dx, dy] of passes) {
    let prev: number[] = [];
    for (let y = y0; y < spec.height; y += dy) {
      const samples: number[] = [];
      for (let x = x0; x < spec.width; x += dx) samples.push(...spec.samples[y].slice(x * channels, x * channels + channels));
      if (!samples.length) continue;
      const row = packRow(samples, spec.depth);
      raw.push(...filterRow(row, prev, bpp, filter));
      prev = row;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, spec.width);
  dv.setUint32(4, spec.height);
  ihdr[8] = spec.depth;
  ihdr[9] = spec.colorType;
  ihdr[12] = spec.interlace ? 1 : 0;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (spec.palette) parts.push(chunk('PLTE', new Uint8Array(spec.palette)));
  if (spec.trns) parts.push(chunk('tRNS', new Uint8Array(spec.trns)));
  parts.push(chunk('IDAT', deflateSync(new Uint8Array(raw))), chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function dataUri(mime: string, b: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(b).toString('base64')}`;
}
