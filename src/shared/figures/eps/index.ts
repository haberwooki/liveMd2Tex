// The EPS converter: an Encapsulated PostScript figure to a Figure (src/shared/figures/displayList.ts). Our own
// PostScript interpreter runs the program; nothing outside the extension is called. A program that fails, runs
// too long or asks for too much memory gives a ConvertFailure that names the cause and, when known, the line.

import { SOURCE_CAP_BYTES } from '../../figureFiles';
import { InputError } from '../codecs/errors';
import { gunzip, isGzip } from '../codecs/gzip';
import type { ConvertFailure, ConvertLimits, Converter, Figure } from '../displayList';
import { pageBox, readHeader } from './dsc';
import { ProgramFile } from './files';
import { Graphics } from './graphics';
import { Interp, errorMessage } from './interpreter';
import { Fatal, PSError } from './objects';
import { installCore } from './ops-core';
import { fileOperators } from './ops-file';
import { graphicsOperators } from './ops-graphics';
import { installImages } from './images';
import { installResources } from './ops-resource';
import { installShading } from './shading';
import { installFonts } from './fonts';

export interface EpsOptions {
  /** Use %%HiResBoundingBox for the page box when the file has one (default: %%BoundingBox, as epstopdf). */
  hiResBox?: boolean;
}

/** A fresh interpreter with every operator installed, drawing into a Graphics with this page box. */
export function makeInterpreter(limits: ConvertLimits, box: [number, number, number, number]): { ip: Interp; g: Graphics } {
  const ip = new Interp(limits);
  const g = new Graphics(ip);
  g.pageBox = box;
  ip.ext.graphics = g;
  ip.graphics = g;
  installCore(ip);
  ip.defineOps(fileOperators());
  ip.defineOps(graphicsOperators());
  installResources(ip);
  installImages(ip);
  installShading(ip);
  installFonts(ip);
  return { ip, g };
}

function failure(e: unknown, ip: Interp | null): ConvertFailure {
  if (e instanceof Fatal) return { failed: true, message: e.message, line: e.line || undefined };
  if (e instanceof PSError) {
    return { failed: true, message: errorMessage(e, { t: 'null' }), line: e.line ?? (ip?.line || undefined) };
  }
  if (e instanceof RangeError) {
    // Only a JavaScript stack overflow means deep nesting; other range errors are sizes JavaScript refused.
    const deep = /call stack/i.test(e.message);
    return { failed: true, message: deep ? 'the PostScript program nests too deeply' : 'the PostScript program asks for something too large', line: ip?.line || undefined };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { failed: true, message: `the converter stopped on an internal error: ${msg}`, line: ip?.line || undefined };
}

/**
 * The figure with its page at 0 0, as epstopdf writes it: the box moved to the origin and the drawing moved with it
 * (one save, a translation, the ops, a restore). XeTeX's xdvipdfmx shifts a PDF page whose box does not start at
 * 0 0 by a small fraction of the origin, so a figure would sit slightly off its place; pdfTeX does not, but both get
 * the same page.
 */
function atOrigin(box: [number, number, number, number], ops: Figure['ops'], warnings: Figure['warnings']): Figure {
  const [x0, y0, x1, y1] = box;
  if (x0 === 0 && y0 === 0) return { box, ops, warnings };
  const moved: Figure['ops'] = ops.length > 0 ? [{ op: 'save' }, { op: 'transform', m: [1, 0, 0, 1, -x0, -y0] }, ...ops, { op: 'restore' }] : [];
  return { box: [0, 0, x1 - x0, y1 - y0], ops: moved, warnings };
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * A gzipped program (.eps.gz, .ps.gz) inflated with our own gzip reader, within the figure's time and memory and at
 * most the EPS source cap (SOURCE_CAP_BYTES), so a small file cannot become a huge one; the limits left for the
 * program after it. A program that is not gzipped comes back as it is.
 */
function gunzipped(input: Uint8Array, limits: ConvertLimits): { ps: Uint8Array; limits: ConvertLimits; notes: string[] } | ConvertFailure {
  if (!isGzip(input)) return { ps: input, limits, notes: [] };
  const started = now();
  let charged = 0;
  try {
    const r = gunzip(input, {
      maxOutput: SOURCE_CAP_BYTES.eps,
      tick: () => {
        if (now() - started > limits.timeMs) throw new InputError(`the figure took longer than the converter allows (${limits.timeMs} ms)`);
      },
      charge: (bytes) => {
        charged += bytes;
        if (charged > limits.memoryBytes) throw new InputError("inflating the gzip file needs more memory than the converter's limit");
      },
    });
    const left: ConvertLimits = { ...limits, timeMs: Math.max(1, limits.timeMs - (now() - started)), memoryBytes: Math.max(0, limits.memoryBytes - r.out.length) };
    return { ps: r.out, limits: left, notes: r.notes };
  } catch (e) {
    if (e instanceof InputError) return { failed: true, message: e.message };
    throw e;
  }
}

/**
 * Convert EPS bytes to a Figure, or a failure naming what stopped it. The same converter takes a PostScript page
 * (.ps) and either one gzipped (.eps.gz, .ps.gz, told by gzip's magic bytes). Drawing ends at the first showpage: a
 * file of many pages gives its first, as TeX includes the first page of a converted file.
 */
export function convertEps(source: Uint8Array, sourceLimits: ConvertLimits, options: EpsOptions = {}): Figure | ConvertFailure {
  const unzipped = gunzipped(source, sourceLimits);
  if ('failed' in unzipped) return unzipped;
  const { ps: input, limits } = unzipped;
  const head = readHeader(input);
  if ('error' in head) return { failed: true, message: head.error };
  const warnings: Figure['warnings'] = [...unzipped.notes, ...head.notes].map((message) => ({ message }));
  if (head.pages !== undefined && head.pages > 1) {
    warnings.push({ message: `the file has ${head.pages} pages; the figure is the first, as TeX includes the first page of a converted file` });
  }
  let box = pageBox(head, options.hiResBox === true);
  if (!box) {
    box = [0, 0, 612, 792];
    warnings.push({ message: 'the file has no usable %%BoundingBox; the figure uses a US Letter page' });
  }
  let ip: Interp | null = null;
  try {
    const made = makeInterpreter(limits, box);
    ip = made.ip;
    ip.runProgram(new ProgramFile(head.ps));
    const ops = made.g.finish();
    for (const w of ip.warnings) warnings.push(w.line ? { message: w.message, line: w.line } : { message: w.message });
    return atOrigin(box, ops, warnings);
  } catch (e) {
    return failure(e, ip);
  }
}

export const epsConverter: Converter = {
  kind: 'eps',
  convert: (input, limits) => convertEps(input, limits),
};
