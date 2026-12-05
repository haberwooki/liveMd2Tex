// The figure step before TeX, in the engine worker (docs/DESIGN.md, "Figures"). For each figure of the job
// (CompileJob.figures), in order:
// - the engine host's cache had its outputs (`ready`): they were mounted with the project files, nothing to do;
// - the cache knows it fails (`failed`), or the job takes figures from the cache only (the preamble format's check):
//   a placeholder;
// - otherwise it is converted, within the pass's limits (figureFiles.ts: 300 ms per figure and 2 s in all in a quick
//   pass, 10 s per figure in a full one); a figure past a limit, over the size cap, or that its converter cannot
//   convert gets a placeholder of its own size, and a failure the extension shows on the figure's line.
// The outputs are written with the files' own names, after the source's time, so svg.sty sees them as up to date.
// Pure apart from the converter and the writes it is given, so the unit tests drive it without the engine.

import { posix } from 'node:path';
import type { CompileJob, FigureFailure, FigureOutcome, FigureRequest, ProjectFile } from '../../shared/engineJobs';
import { figureLimits, outputRole, SOURCE_CAP_BYTES, type FigureLimits } from '../../shared/figureFiles';
import { figureSize, placeholderPdf, svgPdfTex, type FigureSize } from './figurePlaceholder';
import type { ConvertExtra, FigureConverter } from './figureThread';

/** What the step may do with the engine's file system: write an output (a project-relative path). */
export interface FigureWrites {
  write(path: string, data: Uint8Array): void;
}

export interface FigureStepOptions {
  /** The converter, made on first use (the thread starts only when a figure needs it). */
  converter: () => FigureConverter;
  writes: FigureWrites;
  /** The clock, ms (tests pass their own). */
  now?: () => number;
  /** Limits other than the job's own (tests). */
  limits?: FigureLimits;
  /**
   * Figures this worker converted earlier (an early run, before its wake), by source path: reused when the job's
   * source has the same bytes. The step adds what it converts.
   */
  done?: Map<string, DoneFigure>;
}

/**
 * A figure this worker converted: the bytes it was made from (the source, then each file its images name, in the
 * request's order), the outputs it was made for, and what it gave.
 */
export interface DoneFigure {
  bytes: Uint8Array;
  uses?: (Uint8Array | undefined)[];
  outputs?: string[];
  outcome: FigureOutcome;
  files: ProjectFile[];
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.length === b.length && Buffer.compare(a, b) === 0);

/** The files an SVG's images name, as the job has them (undefined where it does not), in the request's order. */
const usesOf = (request: FigureRequest, files: Map<string, Uint8Array>): (Uint8Array | undefined)[] => (request.uses ?? []).map((p) => files.get(posix.normalize(p)));

/** Whether an earlier conversion was made from the same bytes, for the same outputs. */
function sameInputs(earlier: DoneFigure, request: FigureRequest, source: Uint8Array, files: Map<string, Uint8Array>): boolean {
  const uses = usesOf(request, files);
  const before = earlier.uses ?? [];
  return (
    sameBytes(earlier.bytes, source) &&
    (earlier.outputs ?? request.outputs).join('\n') === request.outputs.join('\n') &&
    before.length === uses.length &&
    uses.every((u, i) => sameBytes(u, before[i]))
  );
}

/** The PDF file a request's .pdf_tex names (svg.sty's default mode), by its file name. */
function texPdfName(request: FigureRequest): string {
  const pdf = request.outputs.find((o) => outputRole(o) === 'pdf') ?? request.outputs[0].replace(/_tex$/, '');
  return posix.basename(pdf);
}

/**
 * The files for one figure, one for each output path by its role (figureFiles.ts, outputRole): the PDF; for an SVG
 * the .pdf_tex svg.sty reads (the converter's, else one that places the PDF alone) and the PDF for
 * inkscapelatex=false (the converter's, else the same PDF).
 */
function filesFor(request: FigureRequest, made: { pdf: Uint8Array; pdfTex?: string; raw?: Uint8Array }, size: FigureSize): ProjectFile[] {
  return request.outputs.map((path) => {
    const role = outputRole(path);
    if (role === 'pdfTex') {
      return { path, data: new TextEncoder().encode(made.pdfTex ?? svgPdfTex(texPdfName(request), size, request.source)) };
    }
    return { path, data: role === 'raw' ? (made.raw ?? made.pdf) : made.pdf };
  });
}

/** What the converter is to make for a request, and the images an SVG names (from the job's files). */
function extraFor(request: FigureRequest, files: Map<string, Uint8Array>): ConvertExtra {
  const wants = [...new Set(request.outputs.map(outputRole))];
  // No prototype: a file named "__proto__" is only a key.
  const uses: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  for (const p of request.uses ?? []) {
    const data = files.get(posix.normalize(p));
    if (data) {
      uses[posix.normalize(p)] = data;
    }
  }
  return { wants, ...(wants.includes('pdfTex') ? { pdfName: texPdfName(request) } : {}), ...(Object.keys(uses).length > 0 ? { files: uses } : {}) };
}

/** Runs the figure step for `job`; returns one outcome per request, in order. */
export function runFigures(job: CompileJob, options: FigureStepOptions): FigureOutcome[] {
  const figures = job.figures;
  if (!figures || figures.requests.length === 0) {
    return [];
  }
  const now = options.now ?? (() => performance.now());
  const limits = options.limits ?? figureLimits(job);
  const files = new Map(job.files.map((f) => [posix.normalize(f.path), f.data]));
  const ready = new Set((figures.ready ?? []).map((f) => posix.normalize(f.path)));
  const started = now();
  let converter: FigureConverter | null = null;
  const outcomes: FigureOutcome[] = [];
  try {
    for (const request of figures.requests) {
      const t0 = now();
      const source = files.get(posix.normalize(request.source)) ?? null;
      const placeholder = (failure: FigureFailure & { limit?: boolean; slow?: boolean }): FigureOutcome => {
        const size = figureSize(request.kind, source);
        for (const f of filesFor(request, { pdf: placeholderPdf(size) }, size)) {
          options.writes.write(f.path, f.data);
        }
        return { source: request.source, kind: request.kind, status: 'placeholder', failure, ms: Math.round(now() - t0) };
      };
      if (request.outputs.length > 0 && request.outputs.every((o) => ready.has(posix.normalize(o)))) {
        const notes = figures.notes?.[request.source];
        outcomes.push({ source: request.source, kind: request.kind, status: 'cached', ...(notes && notes.length > 0 ? { warnings: notes } : {}), ms: 0 });
        continue;
      }
      const known = figures.failed?.[request.source];
      if (known) {
        outcomes.push(placeholder(known));
        continue;
      }
      if (source === null) {
        outcomes.push(placeholder({ message: 'the file is not in the project' }));
        continue;
      }
      const earlier = options.done?.get(request.source);
      if (earlier && sameInputs(earlier, request, source, files)) {
        for (const f of earlier.files) {
          options.writes.write(f.path, f.data);
        }
        outcomes.push({ ...earlier.outcome, ms: 0 });
        continue;
      }
      if (figures.cacheOnly) {
        outcomes.push(placeholder({ message: 'it is not converted yet', limit: true }));
        continue;
      }
      if (figures.slow?.includes(request.source)) {
        outcomes.push(placeholder({ message: 'converting it takes longer than a quick pass allows', limit: true }));
        continue;
      }
      if (source.length > SOURCE_CAP_BYTES[request.kind]) {
        outcomes.push(placeholder({ message: `the file is larger than ${SOURCE_CAP_BYTES[request.kind] / 1048576} MB, the most this extension converts` }));
        continue;
      }
      const left = limits.totalMs - (t0 - started);
      if (left <= 0) {
        outcomes.push(placeholder({ message: 'the figures of this pass used up its time', limit: true }));
        continue;
      }
      const timeMs = Math.max(1, Math.min(limits.perFigureMs, left));
      converter ??= options.converter();
      const answer = converter.convert(request.kind, request.source, source, timeMs, extraFor(request, files));
      if (!answer.ok) {
        // "Too slow for a quick pass" only when the figure had its whole time: one squeezed by what was left of the
        // pass's total would convert in time on its own, so later quick passes still try it.
        const { slow, ...rest } = answer.failure as FigureFailure & { limit?: boolean; slow?: boolean };
        outcomes.push(placeholder(slow && timeMs >= limits.perFigureMs ? { ...rest, slow } : rest));
        continue;
      }
      const made = filesFor(request, answer, { width: answer.width, height: answer.height });
      for (const f of made) {
        options.writes.write(f.path, f.data);
      }
      const outcome: FigureOutcome = {
        source: request.source,
        kind: request.kind,
        status: 'converted',
        ...(answer.warnings.length > 0 ? { warnings: answer.warnings } : {}),
        ms: Math.round(now() - t0),
        outputs: made,
      };
      options.done?.set(request.source, { bytes: source, uses: usesOf(request, files), outputs: request.outputs, outcome, files: made });
      outcomes.push(outcome);
    }
  } finally {
    converter?.close();
  }
  return outcomes;
}
