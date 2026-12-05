// The messages between the engine worker and its figure converter thread (docs/DESIGN.md, "Figures"). The converter
// runs in a worker thread of its own, started by the engine worker only when a job has a figure to convert, from its
// own bundle (dist/engine-figures.js). The engine worker waits for each answer synchronously (TeX's file reads are
// synchronous, and an early run converts at its wake), on a shared word the thread sets after posting its answer.

import type { FigureFailure, FigureKind } from '../../shared/engineJobs';
import type { OutputRole } from '../../shared/figureFiles';

/** The shared word: 0 until the thread has started, then the number of the last request it answered. */
export const THREAD_WORD_BYTES = 4;
/** The value the thread stores once it has started and can take requests. */
export const THREAD_READY = -1;

export interface ThreadSetup {
  port: import('node:worker_threads').MessagePort;
  shared: SharedArrayBuffer;
}

export interface ConvertRequest {
  /** Numbered from 1: the thread stores this number in the shared word after it has posted the answer. */
  seq: number;
  kind: FigureKind;
  /** The source's project path, for messages. */
  source: string;
  bytes: Uint8Array;
  /** The time this figure may take, ms. */
  timeMs: number;
  memoryBytes: number;
  /** What to make (figureFiles.ts, OutputRole); without it, the PDF alone. */
  wants?: OutputRole[];
  /** The PDF's file name, which an SVG's .pdf_tex names. */
  pdfName?: string;
  /** For an SVG: the project files its images name (FigureRequest.uses), by project path. */
  files?: Record<string, Uint8Array>;
  /**
   * The fonts the converters draw text with (figureFiles.ts, FIGURE_FONT_FILES), by file name: sent with the first
   * figure a thread gets that may need them (mayNeedFonts), and kept by the thread for the rest.
   */
  fonts?: [string, Uint8Array][];
}

export type ConvertAnswer =
  | {
      seq: number;
      ok: true;
      /** The PDF: role `pdf` when it was wanted, else `raw`. */
      pdf: Uint8Array;
      /** The .pdf_tex text, when it was wanted. */
      pdfTex?: string;
      /** svg.sty's PDF for inkscapelatex=false, when it was wanted with the others (may be the same bytes as `pdf`). */
      raw?: Uint8Array;
      /** The page's width and height in points. */
      width: number;
      height: number;
      warnings: FigureFailure[];
    }
  | { seq: number; ok: false; failure: FigureFailure & { limit?: boolean; slow?: boolean } };
