// The engine host's cache of converted figures (docs/DESIGN.md, "Figures"), in memory only. Before a job goes to a
// worker, resolve() puts the outputs the cache holds for its figures into `figures.ready` (and the failures it knows
// into `figures.failed`), so the worker converts only the rest. After the job, store() keeps what the worker
// converted and takes the outputs off the result before it goes to the extension.
//
// - Key: the SHA-256 of the source's bytes, its kind, the converter's version, the output names (the .pdf_tex
//   names its PDF), and for an SVG the SHA-256 of each file its images name (FigureRequest.uses). The cache belongs
//   to one engine load (EngineCore), so a new engine or new core data (whose fonts a converter draws text from)
//   starts an empty one.
// - A converted figure's notes (the converter's warnings) are kept with its outputs and handed to the job in
//   `figures.notes`, so a figure from the cache shows the same notes. Notes on the inkscapelatex=false drawing alone
//   (`rawOnly`) reach the extension only when TeX read that drawing (FigureOutcome.rawRead, set by the worker).
// - A placeholder is never kept as a result. A failure is kept when it depends on the file's bytes alone: the
//   converter cannot convert something in it, or the file or its PDF is over a size cap. It is never kept when the
//   time ran out (a failure that comes at or past 90% of the figure's time counts as that, convertOne.ts), when the
//   converter thread did not start, or when the pass takes figures from the cache only (the preamble format's check).
// - Figures that ran out of their whole time in a quick pass (figureStep.ts drops the mark when the pass's total
//   gave a figure less) are remembered apart (`slow`): later quick passes give them a placeholder at once instead of
//   spending their time again, and full passes still convert them. This is no result; an entry leaves when a
//   conversion of that key is stored.
// - At most CAP_BYTES of outputs together; the entry used longest ago leaves first.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { CompileJob, CompileResult, FigureFailure, FigureRequest, ProjectFile } from '../../shared/engineJobs';
import { CONVERTER_VERSION, figureLimits, QUICK_LIMITS } from '../../shared/figureFiles';

/** The most bytes of figure outputs the engine host keeps. */
export const FIGURE_CACHE_BYTES = 128 * 1024 * 1024;
/** The most keys remembered as too slow for a quick pass. */
const SLOW_KEYS = 1024;

type Entry = { kind: 'outputs'; files: ProjectFile[]; warnings: FigureFailure[]; bytes: number } | { kind: 'failed'; failure: FigureFailure; bytes: number };

/** SHA-256 of each source array, kept per array: the project store keeps the same array while a file does not change. */
const hashes = new WeakMap<Uint8Array, string>();
function hashOf(data: Uint8Array): string {
  let h = hashes.get(data);
  if (h === undefined) {
    h = createHash('sha256').update(data).digest('hex');
    hashes.set(data, h);
  }
  return h;
}

/** A copy in a SharedArrayBuffer of its own, so every worker that mounts it reads the same bytes without a copy. */
function shared(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(new SharedArrayBuffer(data.length));
  out.set(data);
  return out;
}

/** Whether a job is a quick pass (the limits it gets). */
const isQuick = (job: CompileJob): boolean => figureLimits(job) === QUICK_LIMITS;

export class FigureCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  /** Keys that ran out of their time in a quick pass, oldest first. */
  private readonly slow = new Set<string>();
  /** Lookups that found an entry, and those that did not (for the tests). */
  hits = 0;
  misses = 0;

  constructor(private readonly capBytes = FIGURE_CACHE_BYTES) {}

  /** A function that gives each request's key in `job`, or null when the job lacks its source (one map per job). */
  keyer(job: Pick<CompileJob, 'files'>): (request: FigureRequest) => string | null {
    let files: Map<string, Uint8Array> | null = null;
    return (request) => {
      files ??= new Map(job.files.map((f) => [posix.normalize(f.path), f.data]));
      const source = files.get(posix.normalize(request.source));
      if (!source) {
        return null;
      }
      // The files an SVG's images name, by their path relative to the SVG's folder (as the SVG names them) and bytes.
      const dir = posix.dirname(posix.normalize(request.source));
      const uses = (request.uses ?? []).map((p) => {
        const data = files?.get(posix.normalize(p));
        return [posix.relative(dir, posix.normalize(p)), data ? hashOf(data) : null];
      });
      return createHash('sha256')
        .update(JSON.stringify({ v: CONVERTER_VERSION[request.kind], kind: request.kind, source: hashOf(source), outputs: request.outputs.map((o) => posix.basename(o)), ...(uses.length > 0 ? { uses } : {}) }))
        .digest('hex');
    };
  }

  /** The key of one request in a job, or null when the job lacks its source. */
  key(job: Pick<CompileJob, 'files'>, request: FigureRequest): string | null {
    return this.keyer(job)(request);
  }

  private get(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  /**
   * The job with `figures.ready`, `figures.failed` and, on a quick pass, `figures.slow` from the cache (any the job
   * brought are replaced: only the engine host sets them), and `cacheOnly` as given.
   */
  resolve(job: CompileJob, cacheOnly = false): CompileJob {
    if (!job.figures) {
      return job;
    }
    const keyOf = this.keyer(job);
    const quick = isQuick(job);
    const ready: ProjectFile[] = [];
    const notes: Record<string, FigureFailure[]> = {};
    const failed: Record<string, FigureFailure> = {};
    const slow: string[] = [];
    for (const request of job.figures.requests) {
      const key = keyOf(request);
      const entry = key === null ? undefined : this.get(key);
      if (!entry) {
        this.misses++;
        if (quick && key !== null && this.slow.has(key)) {
          slow.push(request.source);
        }
        continue;
      }
      this.hits++;
      if (entry.kind === 'outputs') {
        // Under this request's own output paths (the same names; the folder may differ).
        for (const [i, f] of entry.files.entries()) {
          ready.push({ path: request.outputs[i] ?? f.path, data: f.data });
        }
        if (entry.warnings.length > 0) {
          notes[request.source] = entry.warnings;
        }
      } else {
        failed[request.source] = entry.failure;
      }
    }
    return {
      ...job,
      figures: {
        requests: job.figures.requests,
        ...(ready.length > 0 ? { ready } : {}),
        ...(Object.keys(notes).length > 0 ? { notes } : {}),
        ...(Object.keys(failed).length > 0 ? { failed } : {}),
        ...(cacheOnly ? { cacheOnly: true } : {}),
        ...(slow.length > 0 ? { slow } : {}),
      },
    };
  }

  private put(key: string, entry: Entry): void {
    this.slow.delete(key);
    if (entry.bytes > this.capBytes) {
      return;
    }
    const old = this.entries.get(key);
    if (old) {
      this.bytes -= old.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    this.bytes += entry.bytes;
    while (this.bytes > this.capBytes) {
      const [oldest, e] = this.entries.entries().next().value as [string, Entry];
      this.entries.delete(oldest);
      this.bytes -= e.bytes;
    }
  }

  private markSlow(key: string): void {
    this.slow.delete(key);
    this.slow.add(key);
    while (this.slow.size > SLOW_KEYS) {
      this.slow.delete(this.slow.values().next().value as string);
    }
  }

  /**
   * Keeps what the worker converted for `job` (the job the result answers), its failures that will come back, and the
   * figures a quick pass ran out of time on, and returns the result without the outputs (they stay in the engine host).
   */
  store(job: CompileJob, result: CompileResult): CompileResult {
    if (!result.figures) {
      return result;
    }
    const keyOf = this.keyer(job);
    const quick = isQuick(job);
    const requests = new Map((job.figures?.requests ?? []).map((r) => [r.source, r]));
    for (const outcome of result.figures) {
      const request = requests.get(outcome.source);
      const key = request ? keyOf(request) : null;
      if (!request || key === null || job.figures?.cacheOnly) {
        continue;
      }
      if (outcome.status === 'converted' && outcome.outputs) {
        // Only the request's own outputs, all of them.
        const byPath = new Map(outcome.outputs.map((f) => [posix.normalize(f.path), f.data]));
        const files = request.outputs.map((p) => byPath.get(posix.normalize(p)));
        if (files.every((d): d is Uint8Array => d !== undefined)) {
          // One shared copy of each distinct array (an SVG without text has one PDF for both of svg.sty's modes).
          const copies = new Map<Uint8Array, Uint8Array>();
          const kept = request.outputs.map((p, i) => {
            let copy = copies.get(files[i]);
            if (!copy) {
              copy = shared(files[i]);
              copies.set(files[i], copy);
            }
            return { path: p, data: copy };
          });
          const warnings = outcome.warnings ?? [];
          const bytes = [...copies.values()].reduce((n, d) => n + d.length, 0) + warnings.reduce((n, w) => n + w.message.length + 64, 0);
          this.put(key, { kind: 'outputs', files: kept, warnings, bytes });
        }
      } else if (outcome.status === 'placeholder' && outcome.failure && !outcome.failure.limit) {
        const { message, line } = outcome.failure;
        this.put(key, { kind: 'failed', failure: { message, ...(line !== undefined ? { line } : {}) }, bytes: message.length + 64 });
      } else if (quick && outcome.status === 'placeholder' && outcome.failure?.slow) {
        this.markSlow(key);
      }
    }
    // The extension gets each figure without its outputs, and the notes on the inkscapelatex=false drawing only when
    // TeX read that drawing (the cache keeps them all).
    return {
      ...result,
      figures: result.figures.map(({ outputs: _outputs, rawRead, warnings, ...rest }) => {
        const shown = (warnings ?? []).filter((w) => rawRead === true || !w.rawOnly);
        return shown.length > 0 ? { ...rest, warnings: shown } : rest;
      }),
    };
  }

  /** Whether a key is remembered as too slow for a quick pass (for the tests). */
  isSlow(key: string): boolean {
    return this.slow.has(key);
  }

  /** The bytes kept now, and the number of entries (for the tests). */
  size(): { bytes: number; entries: number } {
    return { bytes: this.bytes, entries: this.entries.size };
  }
}
