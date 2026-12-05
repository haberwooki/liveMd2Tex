// One figure through its converter and the PDF writer (docs/DESIGN.md, "Figures"), inside the converter thread. Bad
// input gives a failure the engine worker turns into a placeholder and a warning, never an exception.
//
// A converter checks its own time and gives up with a ConvertFailure when it runs out (displayList.ts,
// ConvertLimits.timeMs). That answer depends on the time the pass had, not on the file, so any failure (or throw)
// that comes at or past 90% of the figure's time counts as a time limit: never kept in the engine host's cache, and
// tried again by the next full pass.
//
// An SVG can be wanted in three files (figureFiles.ts, OutputRole): svg.sty's default mode needs the drawing without
// its text (`pdf`) and the .pdf_tex that sets the text (`pdfTex`); inkscapelatex=false needs the drawing with the
// text as outlines (`raw`). Both drawings are made within the figure's one time limit; when the SVG has no text at
// all, the two drawings are the same and the first is used for both.

import { deflateSync } from 'node:zlib';
import type { FigureKind, FigureOutcome } from '../../shared/engineJobs';
import { CONVERTER_MEMORY_BYTES, OUTPUT_CAP_BYTES, type OutputRole } from '../../shared/figureFiles';
import type { ConvertFailure, ConvertLimits, Figure } from '../../shared/figures/displayList';
import { PdfNumberError, PdfTooLargeError, writeFigurePdf } from '../../shared/figures/pdfWriter';
import { converterFor, type ConvertContext } from './registry';

type Failure = NonNullable<FigureOutcome['failure']>;
type Warning = { message: string; line?: number; rawOnly?: boolean };
export type ConvertResult =
  | { ok: true; pdf: Uint8Array; pdfTex?: string; raw?: Uint8Array; width: number; height: number; warnings: Warning[] }
  | { ok: false; failure: Failure };

/** What a figure is to become, besides its bytes and its time. */
export interface ConvertOptions {
  memoryBytes?: number;
  /** The files to make; without it, the PDF alone. */
  wants?: readonly OutputRole[];
  /** The PDF's file name, which an SVG's .pdf_tex names. */
  pdfName?: string;
  /** The source's file name, for comments in the outputs. */
  sourceName?: string;
  /** Reads a file the figure names, relative to it (the caller confines it). */
  resolveFile?: (href: string) => Uint8Array | undefined;
  /** Fonts for text drawn as outlines (ConvertLimits.fonts). */
  fonts?: ReadonlyMap<string, Uint8Array>;
}

const NAMES: Record<FigureKind, string> = { eps: 'EPS (PostScript)', svg: 'SVG' };

/** A failure that comes at or past this share of the figure's time counts as running out of time. */
export const TIME_OUT_SHARE = 0.9;

/** Flate for the PDF's streams: Node's own zlib, at its highest level (the same bytes for the same input). */
const deflate = (data: Uint8Array): Uint8Array => new Uint8Array(deflateSync(data, { level: 9 }));

/** Writes a Figure as PDF, or gives the failure the placeholder shows (bad numbers, size caps). */
function writePdf(figure: Figure): { pdf: Uint8Array } | { failure: Failure } {
  try {
    return { pdf: writeFigurePdf(figure, { deflate, maxBytes: OUTPUT_CAP_BYTES }) };
  } catch (err) {
    if (err instanceof PdfTooLargeError) {
      return { failure: { message: `its drawing is too large to write: its PDF would pass ${OUTPUT_CAP_BYTES / 1048576} MB` } };
    }
    if (err instanceof PdfNumberError) {
      // The whole figure becomes a placeholder, with this warning: one bad number cannot be drawn around safely.
      return { failure: { message: `its drawing holds a number a PDF cannot hold (${err.value}), so it cannot be written` } };
    }
    return { failure: { message: `its drawing could not be written as PDF: ${err instanceof Error ? err.message : String(err)}` } };
  }
}

const toWarnings = (figure: Figure): Warning[] => figure.warnings.map((w) => ({ message: w.message, ...(w.line !== undefined ? { line: w.line } : {}) }));

/** Converts one figure's bytes to its files (a one-page PDF, and for an SVG what svg.sty's modes need), within `timeMs`. */
export function convertFigure(kind: FigureKind, bytes: Uint8Array, timeMs: number, options: ConvertOptions | number = {}): ConvertResult {
  const o: ConvertOptions = typeof options === 'number' ? { memoryBytes: options } : options;
  const entry = converterFor(kind);
  if (!entry) {
    return { ok: false, failure: { message: `this extension cannot yet convert ${NAMES[kind]} figures` } };
  }
  const wants = new Set<OutputRole>(o.wants && o.wants.length > 0 ? o.wants : ['pdf']);
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const outOfTime = () => elapsed() >= timeMs * TIME_OUT_SHARE;
  const timeLimit = (): ConvertResult => ({ ok: false, failure: { message: `converting it took longer than ${timeMs} ms`, limit: true, slow: true } });
  const limits = (): ConvertLimits => ({ timeMs: Math.max(1, timeMs - elapsed()), memoryBytes: o.memoryBytes ?? CONVERTER_MEMORY_BYTES, ...(o.fonts ? { fonts: o.fonts } : {}) });
  const context: ConvertContext = { ...(o.resolveFile ? { resolveFile: o.resolveFile } : {}), ...(o.sourceName !== undefined ? { sourceName: o.sourceName } : {}) };
  /** Runs one conversion; a throw or a failure becomes the figure's failure (a time limit when it came late). */
  const run = <T extends object>(convert: () => T | ConvertFailure): T | ConvertResult => {
    let r: T | ConvertFailure;
    try {
      r = convert();
    } catch (err) {
      if (outOfTime()) {
        return timeLimit();
      }
      return { ok: false, failure: { message: `the ${NAMES[kind]} converter stopped: ${err instanceof Error ? err.message : String(err)}` } };
    }
    if ('failed' in r) {
      if (outOfTime()) {
        return timeLimit();
      }
      return { ok: false, failure: { message: r.message, ...(r.line !== undefined ? { line: r.line } : {}) } };
    }
    return r;
  };
  const failed = (r: object): r is ConvertResult => 'ok' in r;

  let pdf: Uint8Array | undefined;
  let pdfTex: string | undefined;
  let raw: Uint8Array | undefined;
  let main: Figure | undefined;
  let warnings: Warning[] = [];
  let hasText = true;
  if ((wants.has('pdf') || wants.has('pdfTex')) && entry.latex) {
    const latex = entry.latex;
    const r = run(() => latex(bytes, limits(), { ...context, pdfName: o.pdfName ?? 'figure.pdf' }));
    if (failed(r)) {
      return r;
    }
    const written = writePdf(r.figure);
    if ('failure' in written) {
      return { ok: false, failure: written.failure };
    }
    pdf = written.pdf;
    pdfTex = r.pdfTex;
    main = r.figure;
    hasText = r.hasText;
    warnings = toWarnings(r.figure);
  }
  if (wants.has('raw') || pdf === undefined) {
    if (pdf !== undefined && !hasText) {
      // No text anywhere: the drawing with its text as outlines is the same drawing.
      raw = pdf;
    } else {
      if (elapsed() > timeMs) {
        return timeLimit();
      }
      const plain = entry.plain ?? ((input: Uint8Array, l: ConvertLimits) => entry.converter.convert(input, l));
      const r = run(() => plain(bytes, limits(), context));
      if (failed(r)) {
        return r;
      }
      const written = writePdf(r);
      if ('failure' in written) {
        return { ok: false, failure: written.failure };
      }
      raw = written.pdf;
      if (main === undefined) {
        main = r;
        warnings = toWarnings(r);
      } else {
        // Notes the outline drawing alone gives (its fonts) apply to inkscapelatex=false only.
        const seen = new Set(warnings.map((w) => w.message));
        for (const w of toWarnings(r)) {
          if (!seen.has(w.message)) {
            warnings.push({ ...w, message: `with inkscapelatex=false: ${w.message}`, rawOnly: true });
          }
        }
      }
    }
  }
  if (elapsed() > timeMs) {
    return timeLimit();
  }
  const figure = main as Figure;
  const [x0, y0, x1, y1] = figure.box;
  return {
    ok: true,
    pdf: pdf ?? (raw as Uint8Array),
    ...(pdfTex !== undefined && wants.has('pdfTex') ? { pdfTex } : {}),
    ...(raw !== undefined && wants.has('raw') && pdf !== undefined ? { raw } : {}),
    width: Math.abs(x1 - x0),
    height: Math.abs(y1 - y0),
    warnings,
  };
}
