// The engine host's long-lived state (docs/DESIGN.md#architecture): the compiled WebAssembly module and the image bytes,
// read once with fs (never fetch) into a SharedArrayBuffer; a worker_thread per compile, which cancel
// terminates while the process, the module and the image stay.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { basename, dirname, join, posix } from 'node:path';
import {
  carriedState,
  failedResult as failed,
  imageKey,
  TEXMF_PREFIX,
  type CompileJob,
  type CompileResult,
  type DataImageRef,
  type EarlyOutcome,
  type EarlyStatus,
  type EngineAssetPaths,
  type EngineInitInfo,
  type EngineMemory,
  type ProjectFile,
} from '../../shared/engineJobs';
import { isReady, STOP, STOP_BYTES } from './checkStop';
import { FigureCache } from './figureCache';
import { CHECK_STOPPED, checkEnvOverrides, WORKER_PREPARED } from './layout';
import {
  blockLine,
  CONTROL,
  docKey,
  ageLimitMs,
  EARLY_MAX_AGE_MS,
  EARLY_SHARED_BYTES,
  earlyBudgetMs,
  earlyKey,
  earlyViews,
  matchProblem,
  mountedFiles,
  notEligible,
  notUsed,
  reachLimitMs,
  runFields,
  STATE,
  TIME,
  tooOld,
  type EarlyHandOver,
  type EarlyKey,
  type EarlyNotice,
} from './nextPass';
import { buildImageIndex, DamagedData, damagedMessage, packedMismatch, type CompressedTable, type PackageMetadata } from './packageMeta';
import { PREAMBLE_CAP_BYTES, PreambleFormats, texDay, type CheckClock, type PreambleEntry } from './preamble';
// The speed probe's host switches (test/speed/README.md): built in only by --speed-probe; every
// other build bundles its stand-in, whose switches are all off.
import * as speed from './speedProbe';
import type { ExtraImage, WorkerEarly, WorkerJob, WorkerSetup } from './worker';

/**
 * The V8 stack of each compile's worker thread, MiB. TeX's recursion runs on it (WebAssembly calls use the
 * JavaScript engine's own stack). With Node's default of 4 MB, the shipped engine (-O3) ends a deep but legal
 * recursion with a RangeError before TeX's own expand_depth (10,000) stops a runaway macro: in pdfLaTeX's second run
 * and in XeLaTeX's first (measured 2026-11-02; at -Oz only pdfLaTeX's second). An engine built at another level can
 * need another size (test/engine/fixtures/recursion.tex; docs/DEVELOPING.md, "The TeX engine").
 */
export const WORKER_STACK_MB = 16;

/**
 * The V8 heap of each compile's worker thread, MiB (its old generation). TeX's memory is WebAssembly memory and the
 * project's files are byte arrays, neither counted here; the heap holds the worker's own objects, a few MB. The limit
 * is a backstop: a figure converter runs in a thread of its own with a smaller one (figureThread.ts), so a hostile
 * figure that allocates without end ends only that thread.
 */
export const WORKER_HEAP_MB = 1024;

/** The figure converter's own bundle, beside the worker's (docs/DEVELOPING.md, "Figures (PostScript and .svg)"). */
export const FIGURES_BUNDLE = 'engine-figures.js';

export interface LoadedEngine {
  setup: Omit<WorkerSetup, 'createdAt'>;
  info: EngineInitInfo;
}

function readIntoShared(file: string): SharedArrayBuffer {
  const size = statSync(file).size;
  const shared = new SharedArrayBuffer(size);
  const view = new Uint8Array(shared);
  const fd = openSync(file, 'r');
  try {
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, view, offset, Math.min(16 * 1024 * 1024, size - offset), offset);
      if (n <= 0) {
        throw new Error(`${file}: short read at ${offset} of ${size}`);
      }
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  return shared;
}

/**
 * An image's packed list must agree with the data set's manifest beside its index (packedMismatch):
 * the engine host checks only the files the index lists. `id` is null for the core image.
 */
function checkPackedList(indexPath: string, metadata: PackageMetadata, id: string | null): void {
  const manifestPath = join(dirname(indexPath), 'manifest.json');
  if (!existsSync(manifestPath)) {
    return;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    manifest = metadata.packed ? { image: { index: basename(indexPath) } } : null;
  }
  const files = packedMismatch(metadata, manifest, basename(indexPath));
  if (files !== null) {
    throw new DamagedData(damagedMessage(id, 'its index and its manifest list different packed fonts', 'so the engine does not use it'), files);
  }
}

/**
 * Reads a data extension's image (CompileJob.dataImages) into a SharedArrayBuffer, as the core image is read. Its
 * file names must be plain texmf paths under the image's root (they are mounted under /texmf-extra).
 */
export function loadDataImage(ref: DataImageRef): ExtraImage {
  const image = readIntoShared(ref.data);
  const { metadata, compressed } = JSON.parse(readFileSync(ref.index, 'utf8')) as { metadata: PackageMetadata; compressed: CompressedTable };
  if (metadata.remote_package_size !== image.byteLength) {
    throw new Error(`data image ${ref.id}: ${image.byteLength} bytes, its index says ${metadata.remote_package_size}`);
  }
  for (const f of metadata.files) {
    if (!f.filename.startsWith('/') || posix.normalize(f.filename) !== f.filename || f.filename.split('/').includes('..')) {
      throw new Error(`data image ${ref.id}: not a plain texmf path: ${f.filename}`);
    }
  }
  checkPackedList(ref.index, metadata, ref.id);
  return { id: ref.id, key: imageKey(ref), image, index: buildImageIndex(metadata, compressed) };
}

export async function loadEngine(paths: EngineAssetPaths): Promise<LoadedEngine> {
  const t0 = performance.now();
  const module = await WebAssembly.compile(readFileSync(paths.wasm));
  const t1 = performance.now();
  const image = readIntoShared(paths.data);
  const t2 = performance.now();
  // The image's index: Emscripten's file_packager metadata as JSON (the data set's .index.json).
  const { metadata, compressed } = JSON.parse(readFileSync(paths.index, 'utf8')) as { metadata: PackageMetadata; compressed: CompressedTable };
  const t3 = performance.now();
  if (metadata.remote_package_size !== image.byteLength) {
    throw new Error(`image is ${image.byteLength} bytes, its metadata says ${metadata.remote_package_size}`);
  }
  checkPackedList(paths.index, metadata, null);
  // A tool or a test may set only a few variables over the engine's environment, never shell escape (layout.ts).
  checkEnvOverrides(paths.env);
  return {
    setup: {
      module,
      image,
      index: buildImageIndex(metadata, compressed),
      gluePath: paths.glue,
      cnfOverride: readFileSync(paths.cnfOverride, 'utf8'),
      ...(paths.env ? { env: paths.env } : {}),
    },
    info: {
      compileMs: Math.round(t1 - t0),
      readImageMs: Math.round(t2 - t1),
      metadataMs: Math.round(t3 - t2),
      imageBytes: image.byteLength,
      files: metadata.files.length,
    },
  };
}

/** Engine loads so far in this process: each EngineCore is one (an early run matches only its own). */
let generations = 0;

/** An early run, as the engine host holds it (nextPass.ts; startEarly). */
interface EarlyHost {
  worker: Worker;
  /** The shared buffer's views: the control word and the run's state; TeX's start, the wait and the wake. */
  words: Int32Array;
  times: Float64Array;
  /** The host's end of the run's port: the hand-over goes out on it, the run's notices come in. */
  port: MessagePort;
  key: EarlyKey;
  /** The preamble's identity, for noEarly. */
  preamble: string;
  startedAt: number;
  startedWall: Date;
  /** A job handed over while the run is in its preamble waits at most until this long after the run's start. */
  reachLimitMs: number;
  /** From the run's start to the wait, once it waits. */
  reachMs?: number;
  /** The files the run mounted, by path (the arrays themselves): a job's file that is another array changed. */
  expected: { files: Map<string, Uint8Array>; texmf: Map<string, Uint8Array> };
  budget?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
  /** Ends the run at its age limit (5 minutes, or midnight), so it frees its memory; it starts nothing. */
  ageTimer?: NodeJS.Timeout;
  dead: boolean;
  endedWhy?: string;
  /** Set while a job is handed over: its result, and a failure before the wake (then the job takes the standby). */
  onResult?: (result: CompileResult) => void;
  onFail?: (reason: string, noAgain: boolean) => void;
}

interface Standby {
  worker: Worker;
  /** The data images this worker mounted when it started. */
  extras: Set<string>;
  dead: boolean;
  /** The worker said its preparation is done (the measuring build's worker only; the host's standby state). */
  ready: boolean;
}

/** When a compile arrived (wall clock) and the state of the standby at that moment, for the measuring build's records. */
interface Arrival {
  at: number;
  standby: 'none' | 'preparing' | 'ready';
  /** The preamble check this compile cancelled, if one was running (the measuring build's record of its worker's end). */
  check?: CheckEnd;
  /** How long the check cancelled by the compile before this one took to exit after its release, ms. */
  prevCheckExitMs?: number;
}

/**
 * A cancelled preamble check's worker. The times are performance.now() readings, except the two epoch times
 * (`cancelledEpoch`, `ackAt`: ms since 1970, so that the worker's own clock and the host's can be set side by side).
 */
interface CheckEnd {
  cancelledAt: number;
  cancelledEpoch: number;
  /** When the worker said it had stopped (the unwound run), or when its result came after the cancel (the step had ended). */
  ackAt?: number;
  /** True: the cancelled step ended by itself (its result came) before the stop reached TeX; false: the stop unwound it. */
  stepEnded?: boolean;
  /** The bound passed without an acknowledgement and the worker was terminated at once. */
  fellBack?: boolean;
  releasedAt?: number;
  exitedAt?: number;
}

/**
 * How long a cancelled check's worker has to stop (core.ts, runOwn) before it is terminated at once. The stop comes
 * at the next line TeX prints, file it reads or writes (checkStop.ts), which in a check is every few milliseconds;
 * the longest stretch without any is the worker's start (mounting the image, up to a few hundred ms, no TeX yet) or
 * a document's own long computation. Past the bound the worker is ended as before this stop existed.
 */
export const CHECK_STOP_BOUND_MS = 100;

/** The bound for a check worker cancelled while it is still starting: it sees the stop right after it is prepared. */
export const CHECK_START_BOUND_MS = 3000;

/** The order the host starts the next standby in: 'settle' (main's, the only one in the shipped build) or, by the probe's switch, 'start'. */
const standbyOrder = (): 'start' | 'settle' => (speed.switchValue('standby') === 'start' ? 'start' : 'settle');

/** A check worker's stop acknowledgement (layout.ts, CHECK_STOPPED): not a compile result either. */
const isCheckStopped = (message: unknown): message is { type: string; at: number; cpuMs?: number } => typeof message === 'object' && message !== null && (message as { type?: unknown }).type === CHECK_STOPPED;

/** The worker's "prepared" message (layout.ts, WORKER_PREPARED), which is not a compile result: every listener for a result skips it. */
const isPrepared = (message: unknown): boolean => typeof message === 'object' && message !== null && (message as { type?: unknown }).type === WORKER_PREPARED;

/** The engine's environment override without its fixed dates (the preamble format's dump runs on the real clock). */
function withoutFixedDates(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) {
    return env;
  }
  const { SOURCE_DATE_EPOCH: _epoch, FORCE_SOURCE_DATE: _force, ...rest } = env;
  return rest;
}

export class EngineCore {
  private running: { worker: Worker; jobId: number; settle: (r: CompileResult) => void } | null = null;
  /** The early run's start, deferred past the quick pass's result (afterJob); null when none is waiting. */
  private pendingEarly: (() => void) | null = null;
  /** The document key (project, then a newline) of the job the pending start is for. */
  private pendingDoc = '';
  /**
   * The next compile's worker, started ahead of time: it instantiates the engine and mounts the image while the
   * current compile runs (it starts when a compile takes the previous one), so a live edit's job, and a job that
   * follows a cancel, pays only for its own files and the TeX run (docs/DESIGN.md#live-behaviour).
   */
  private standby: Standby | null = null;
  /**
   * Data extension images read so far, by key (id, version and content). Only images still
   * installed are kept (CompileJob.knownImages), and a worker mounts exactly the images its job lists.
   */
  private readonly extras = new Map<string, ExtraImage>();
  /** The images the last job mounted: the next standby worker mounts them ahead of time. */
  private lastImages: ExtraImage[] = [];
  /** The last worker's termination: the next job waits for it, so two workers never run a job at once. */
  private stopping: Promise<void> = Promise.resolve();
  /**
   * Each project's files as the extension last sent them (CompileJob.project), each in a SharedArrayBuffer of its
   * own, so the worker gets them without a copy. The most recently used projects are kept, at most 8 and at most
   * KEPT_BYTES together (the project being compiled always stays); a project dropped here costs one full resend
   * ("need-full") at its next compile.
   */
  private readonly projects = new Map<string, { version: number; files: Map<string, Uint8Array> }>();
  private static readonly KEPT_PROJECTS = 8;
  static readonly KEPT_BYTES = 256 * 1024 * 1024;

  /**
   * Converted figures, in this host's memory only, for this engine load (figureCache.ts; docs/DESIGN.md, "Figures"):
   * each job gets the outputs it holds, and the worker converts the rest.
   */
  readonly figures = new FigureCache();

  /** Forgets a project's kept files, ends its document's early run, and drops its preamble formats. */
  dropProject(key: string): boolean {
    if (this.pendingDoc.startsWith(`${key}\n`)) {
      this.pendingEarly = null; // a start deferred for this project's document
    }
    if (this.early?.key.doc.startsWith(`${key}\n`)) {
      this.endEarly('the project was dropped');
    }
    this.preamble.dropProject(key);
    // A check it cancelled ends now unless a job runs (that job's end releases it: a worker held back with no job to
    // release it would stay for ever, and every later job would wait for it).
    if (this.running === null) {
      this.releaseDeferred();
    }
    return this.projects.delete(key);
  }

  // ---- The preamble formats (preamble.ts; docs/DESIGN.md, "The preamble format") ----------------------------------

  /**
   * The stored formats, in this host's memory only. Made with the host, so new assets or a restart drop them. A pass's
   * day is the one TeX sees with this engine's environment (a fixed date there, as the benchmark sets: test/speed/
   * assets.ts; else today).
   */
  readonly preamble = new PreambleFormats(
    () => texDay(this.engine.setup.env),
    PREAMBLE_CAP_BYTES,
    // The key reads the run's fields as the early run's match does: this engine's environment and load.
    (job) => runFields(job, this.engine.setup.env, this.generation),
  );

  /** The formats and the last checks; with `wait`, after the running check has ended. */
  async preambleStatus(wait: boolean) {
    if (wait) {
      await this.preamble.idle();
    }
    return this.preamble.status();
  }

  /**
   * After a pass settled: a check starts if this was the second eligible pass in a row with the same key (after a
   * cancelled check, only after a quiet time; preamble.ts, startCheck).
   */
  private preambleAfterPass(job: CompileJob, images: ExtraImage[], result: CompileResult): void {
    const next = this.disposed ? null : this.preamble.afterPass(job, result);
    if (next !== null) {
      // The check's passes take figures from the cache only (what this pass converted is in it by now), so the two
      // cannot differ because a figure's time ran out in one of them.
      this.preamble.startCheck(this.figures.resolve(job, true), next.key, (message, clock) => this.runOwn(message, images, clock), next.delayMs);
    }
  }

  /** One message on a worker of its own that mounts `images` as it starts, on the real clock or at a fixed date. */
  private runOwn(message: WorkerJob, images: ExtraImage[], clock: CheckClock): { result: Promise<CompileResult>; cancel(): void } {
    const { worker } = this.spawn(images, clock);
    // The shared word that asks the worker to stop (checkStop.ts), and the record of a cancel (set at the cancel).
    const word = new Int32Array(new SharedArrayBuffer(STOP_BYTES));
    let record: CheckEnd | null = null;
    let timer: NodeJS.Timeout | undefined;
    /** The worker has stopped, finished its step, or is gone: the bound no longer applies. */
    const acknowledge = (at: number, stepEnded: boolean): void => {
      if (record && record.ackAt === undefined && !record.fellBack) {
        record.ackAt = at;
        record.stepEnded = stepEnded;
        clearTimeout(timer);
      }
    };
    const result = new Promise<CompileResult>((resolve) => {
      const onMessage = (answer: unknown) => {
        // The measuring build's "prepared" message is not an answer: a check worker's three jobs wait for their results.
        if (isPrepared(answer)) {
          return;
        }
        if (isCheckStopped(answer)) {
          // The cancelled run unwound. The caller drops the result; the CPU the run used is in `probe` for the check's record.
          acknowledge(answer.at, false);
          const cpu = typeof answer.cpuMs === 'number' && answer.cpuMs > 0 ? { probe: { jobCpuMs: answer.cpuMs } } : {};
          resolve({ ...failed(message.job.id, 'cancelled'), ...cpu });
          return;
        }
        worker.off('message', onMessage);
        acknowledge(performance.timeOrigin + performance.now(), true);
        resolve(answer as CompileResult);
      };
      worker.on('message', onMessage);
      worker.once('error', (err) => {
        acknowledge(performance.timeOrigin + performance.now(), true);
        resolve(failed(message.job.id, `worker error: ${String(err)}`));
      });
      worker.once('exit', (code) => {
        acknowledge(performance.timeOrigin + performance.now(), true);
        resolve(failed(message.job.id, `worker exited with code ${code}`));
      });
      worker.postMessage({ ...message, stop: word.buffer as SharedArrayBuffer });
    });
    // A check that ends on its own ends its worker at once. A cancelled one does not: see deferCheckEnd.
    let ended = false;
    void result.then(() => {
      if (!ended) {
        ended = true;
        void worker.terminate();
      }
    });
    return {
      result,
      cancel: () => {
        if (ended) {
          return;
        }
        ended = true;
        const mine: CheckEnd = { cancelledAt: performance.now(), cancelledEpoch: performance.timeOrigin + performance.now() };
        record = mine;
        let exit: Promise<void> | null = null;
        const end = (): Promise<void> => {
          if (exit === null) {
            exit = worker.terminate().then(
              () => undefined,
              () => undefined,
            );
            void exit.then(() => {
              mine.exitedAt = performance.now();
            });
          }
          return exit;
        };
        // Cooperative stop: TeX unwinds at its next print, read or write and the worker goes idle, holding its memory.
        Atomics.store(word, 0, STOP.STOP);
        Atomics.notify(word, 0);
        // A worker that does not stop within the bound (a long stretch with no print, read or write) is ended now. A
        // worker still starting (not yet prepared) sees the word as soon as it is, so it gets the longer start bound:
        // terminating it here would put its teardown back in the job.
        timer = setTimeout(
          () => {
            if (mine.ackAt === undefined) {
              mine.fellBack = true;
              void end();
            }
          },
          isReady(word) ? this.checkStopBoundMs : this.checkStartBoundMs,
        );
        timer.unref?.();
        this.deferCheckEnd(mine, () => {
          clearTimeout(timer);
          return end();
        });
      },
    };
  }

  /** How long a cancelled check's worker has to stop before it is terminated at once (tests set it). */
  private checkStopBoundMs = CHECK_STOP_BOUND_MS;

  /** The same for a worker cancelled before its engine was prepared (tests set it). */
  private checkStartBoundMs = CHECK_START_BOUND_MS;

  /** The last cancelled check's worker (the measuring build reports it with the compile that cancelled it). */
  private checkEnd: CheckEnd | null = null;

  /**
   * A cancelled check's worker is not terminated while the timed job runs. Nothing it sends is used (preamble.ts
   * drops it), but terminate() frees its 64 MiB of memory and closes its port on another thread, and that landed
   * on the job's post or on its TeX (+17 to +26 ms in a few of 16 saves). The worker is busy at a cancel (a check
   * step is a TeX run), so runOwn first asks it to stop (the shared word, checkStop.ts): within milliseconds it
   * is idle and holds only its memory. Its end (`end`, which terminates it) then waits for releaseDeferred(), after
   * the job's result, like a parked early run's. A worker that has not stopped within checkStopBoundMs is
   * terminated at once (runOwn), as it was before the stop existed.
   *
   * The check is recorded as cancelled at the cancel, so the back-off is in place before the next pass settles, not
   * when its worker answers. The worker reports the CPU the cancelled step used (the measuring build's thread CPU)
   * with its acknowledgement, and it is added to that record afterwards, so the check's CPU range (compare.js's
   * pay-back: the lower bound is the workers' CPU, the upper bound the host process's CPU measured at the cancel)
   * holds the cancelled step. The host-process CPU between the cancel and the stop (a few ms) is not in the upper
   * bound, which is loose anyway (it also holds the standby worker's start). After a cancel there may briefly be one
   * more live worker: the held-back check worker (idle, memory only) stays until the job's result has gone out, so
   * it lives beside the job's worker and, just after the job settles, beside the new standby. A new check for the
   * same key never starts at once after a cancel (the key waits out its back-off, and any check starts on the turn
   * after the pass's result is sent); only another document's check could.
   */
  private deferCheckEnd(record: CheckEnd, end: () => Promise<void>): void {
    this.checkEnd = record;
    this.deferEnd(() => {
      record.releasedAt = performance.now();
      return end();
    });
  }

  // ---- end of the preamble formats' block ---------------------------------------------------------------------------

  /** The keys of the kept projects, oldest first (for the tests). */
  keptProjects(): string[] {
    return [...this.projects.keys()];
  }

  /** Applies a job's change set; returns the job with the project's full file list, or null when the base is missing. */
  private withProjectFiles(job: CompileJob): CompileJob | null {
    const p = job.project;
    if (!p) {
      return job;
    }
    let entry = this.projects.get(p.key);
    if (p.base !== null && (!entry || entry.version !== p.base)) {
      return null;
    }
    if (p.base === null || !entry) {
      entry = { version: 0, files: new Map() };
    }
    for (const path of p.removed) {
      entry.files.delete(path);
    }
    for (const file of job.files) {
      const shared = new Uint8Array(new SharedArrayBuffer(file.data.length));
      shared.set(file.data);
      entry.files.set(file.path, shared);
    }
    entry.version = p.version;
    this.projects.delete(p.key);
    this.projects.set(p.key, entry);
    const bytes = (e: { files: Map<string, Uint8Array> }) => [...e.files.values()].reduce((n, d) => n + d.length, 0);
    let total = [...this.projects.values()].reduce((n, e) => n + bytes(e), 0);
    while (this.projects.size > 1 && (this.projects.size > EngineCore.KEPT_PROJECTS || total > this.keptBytes)) {
      const oldest = this.projects.keys().next().value as string;
      total -= bytes(this.projects.get(oldest) as { files: Map<string, Uint8Array> });
      this.projects.delete(oldest);
    }
    // The user's package files came in the same change set, under a prefix.
    const files = [...entry.files].map(([path, data]) => ({ path, data }));
    return {
      ...job,
      files: files.filter((f) => !f.path.startsWith(TEXMF_PREFIX)),
      texmfFiles: files.filter((f) => f.path.startsWith(TEXMF_PREFIX)).map((f) => ({ path: f.path.slice(TEXMF_PREFIX.length), data: f.data })),
    };
  }

  constructor(
    private readonly engine: LoadedEngine,
    private readonly workerFile: string,
    private readonly keepStandby = true,
    /** The most bytes of kept project files (tests pass less). */
    private readonly keptBytes = EngineCore.KEPT_BYTES,
    /**
     * For the tests: the time of day (the early run's age limit) and the age limit itself; the defaults are the clock
     * and 5 minutes.
     */
    options: { clock?: () => Date; earlyMaxAgeMs?: number; figuresBundle?: string } = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.figuresBundle = options.figuresBundle ?? join(dirname(workerFile), FIGURES_BUNDLE);
    this.earlyMaxAgeMs = options.earlyMaxAgeMs ?? EARLY_MAX_AGE_MS;
    if (keepStandby) {
      this.standby = this.spawn([]);
    }
  }

  /**
   * A worker that mounts `extras` (data images) while it prepares, before any job. `clock` (the preamble check only):
   * the real clock with no fixed date (its dump), or a fixed date over the engine's environment (its passes).
   */
  private spawn(extras: ExtraImage[], clock?: CheckClock): Standby {
    const dates = clock && 'env' in clock ? { env: { ...this.engine.setup.env, ...clock.env } } : clock ? { env: withoutFixedDates(this.engine.setup.env) } : {};
    const worker = new Worker(this.workerFile, {
      workerData: { ...this.engine.setup, extras, createdAt: Date.now(), figuresBundle: this.figuresBundle, ...dates } satisfies WorkerSetup,
      resourceLimits: { stackSizeMb: WORKER_STACK_MB, maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    const standby: Standby = { worker, dead: false, ready: false, extras: new Set(extras.map((e) => e.key)) };
    worker.on('message', (message: unknown) => {
      if (isPrepared(message)) {
        standby.ready = true;
      }
    });
    // A worker that fails before it gets a job is replaced by the next compile.
    worker.on('error', () => {
      standby.dead = true;
    });
    worker.on('exit', () => {
      standby.dead = true;
    });
    return standby;
  }

  /**
   * Runs one compile: in the early run when it was started for this job's document and matches (takeEarly), else in
   * the standby worker (or a fresh one). A compile already running is cancelled first, and the job is posted only
   * after that worker has exited. The job does not wait for the worker of a discarded early
   * run: that worker is idle and reads the image only, so it may still be ending while the job runs (see runOnSpare).
   */
  compile(incoming: CompileJob): Promise<CompileResult> {
    const arrival: Arrival = { at: Date.now(), standby: this.standbyState() };
    this.cancel();
    this.startPendingEarly(); // a job that arrives before the deferred start finds the early run, as before
    // The job waits for what is in `stopping` here: the worker it cancelled. The cancelled check's worker joins
    // `stopping` below and is released only after the job, so the job must not wait for it.
    const waitFor = this.stopping;
    const earlier = this.checkEnd;
    this.checkEnd = null;
    // The preamble format: any compile cancels a running check.
    this.preamble.cancelCheck();
    arrival.check = this.currentCheckEnd() ?? undefined;
    if (earlier?.releasedAt !== undefined && earlier.exitedAt !== undefined && !earlier.fellBack) {
      arrival.prevCheckExitMs = earlier.exitedAt - earlier.releasedAt;
    }
    let result: Promise<CompileResult>;
    try {
      result = this.compileJob(incoming, arrival, waitFor);
    } catch (err) {
      // A throw after the check was cancelled (the project's files, a worker that cannot start) is a failed result, so
      // the release below still comes: the check's held-back end would otherwise stay until dispose, and every later
      // compile would wait for it.
      result = Promise.resolve(failed(incoming.id, err instanceof Error ? err.message : String(err)));
    }
    // Every way a compile ends (a result, a failure, a cancel, need-full) releases the deferred ends on the next turn.
    // Only the ends held back by now, counted here, before the job's first turn: when this compile cancels the one
    // before it, that one settles at once and its release runs before this compile's ends, but a read in a later turn
    // would also take this compile's own (the check it cancelled, a discarded early run).
    const mine = this.deferred;
    const release = () => setImmediate(() => this.releaseDeferred(mine));
    void result.then(release, release);
    return result;
  }

  private currentCheckEnd(): CheckEnd | null {
    return this.checkEnd;
  }

  private compileJob(incoming: CompileJob, arrival: Arrival, alreadyStopping: Promise<void>): Promise<CompileResult> {
    const withFiles = this.withProjectFiles(incoming);
    if (!withFiles) {
      return Promise.resolve(failed(incoming.id, 'need-full'));
    }
    // The figures the cache holds go with the job; the worker converts the rest (figureCache.ts).
    const job = this.figures.resolve(withFiles);
    // Forget images that are no longer installed, or that an update replaced.
    if (job.knownImages) {
      const known = new Set(job.knownImages);
      for (const key of [...this.extras.keys()]) {
        if (!known.has(key)) {
          this.extras.delete(key);
        }
      }
    }
    let images: ExtraImage[];
    try {
      images = (job.dataImages ?? []).map((ref) => {
        const key = imageKey(ref);
        let image = this.extras.get(key);
        if (!image) {
          image = loadDataImage(ref);
          // A newer image of the same data set replaces the older one.
          for (const [k, old] of this.extras) {
            if (old.id === ref.id) {
              this.extras.delete(k);
            }
          }
          this.extras.set(key, image);
        }
        return image;
      });
    } catch (err) {
      this.endEarly('a data image could not be read');
      const result = failed(incoming.id, err instanceof Error ? err.message : String(err));
      return Promise.resolve(err instanceof DamagedData ? { ...result, damaged: err.files } : result);
    }
    const arrived = performance.now();
    // The early run (nextPass.ts): this job takes it when it matches; any other job ends it, so at most one early run
    // exists beside the standby worker, and no job ever waits for one that does not fit.
    const early = this.early;
    this.early = null;
    // What the job must wait for is the worker it cancelled (alreadyStopping, taken in compile()), not a discarded
    // early run's worker (it is idle at the wait, and its exit is still joined to `stopping` for every later job).
    if (early) {
      const problem = this.earlyProblem(early, job, arrived);
      if (problem === null) {
        return this.runEarly(early, job, images, arrived, arrival);
      }
      const discarded = this.discard(early, problem, arrived);
      return this.runOnSpare(job, images, arrived, discarded.outcome, arrival, alreadyStopping, discarded.exited);
    }
    return this.runOnSpare(job, images, arrived, job.prepareNext?.early === true ? notUsed(notEligible(job) ?? 'no early run was there') : undefined, arrival, alreadyStopping);
  }

  /** Runs `job` in the standby worker, or a fresh worker when the standby cannot take it. */
  private runOnSpare(job: CompileJob, images: ExtraImage[], arrived: number, outcome: EarlyOutcome | undefined, arrival: Arrival, waitFor: Promise<void> = this.stopping, discardExit?: Promise<void>): Promise<CompileResult> {
    const wanted = new Set(images.map((i) => i.key));
    const previous = waitFor;
    // The preamble format: a quick pass may run on a stored format (preamble.ts). Looked up before the standby is
    // taken, so a throw here leaves that worker with its owner.
    const use = this.preamble.lookup(job);
    let standby = this.standby;
    this.standby = null;
    // A standby worker that mounted an image this job does not list would show it: a fresh worker instead.
    if (!standby || standby.dead || [...standby.extras].some((k) => !wanted.has(k))) {
      if (standby) {
        void standby.worker.terminate();
      }
      standby = this.spawn(images);
    }
    this.lastImages = images;
    // The earlier standby start (docs/DEVELOPING.md, "Live preview"), in the measures only: the next compile's standby
    // starts now, while this job runs, not when it settles. A cancel or a compile that follows at once then finds it ready, instead of
    // waiting for a worker to instantiate the engine and mount the image (the probe's waitForPrepareMs and the
    // benchmark's hiddenWaitMs measure that wait). It holds its 64 MiB of WebAssembly memory, its own heap and its
    // file tree beside the running worker, and its start runs on its own thread. It only prepares: no job reaches it
    // before the worker it cancelled has exited (stopping). The early order runs only when the speed probe's switch
    // `standby=start` asks for it, for the measures (docs/DEVELOPING.md). The shipped build bundles the probe's
    // stand-in, whose switchValue gives undefined, so the shipped host always starts the standby when the job settles
    // (main's order).
    const order = standbyOrder();
    const early = this.keepStandby && !this.disposed && order === 'start';
    if (early) {
      this.standby = this.spawn(images);
    }
    const { worker } = standby;
    const mounted = standby.extras;
    return new Promise<CompileResult>((resolve) => {
      let done = false;
      /** The worker running this job now: the standby, or the one that runs a thrown-away pass on a format again. */
      let current = worker;
      const settle = (result: CompileResult) => {
        if (done) {
          return;
        }
        done = true;
        if (this.running?.worker === current) {
          this.running = null;
        }
        // Joined to the chain, not in place of it: a discarded early run's worker may still be ending.
        const exited = current.terminate().then(
          () => undefined,
          () => undefined,
        );
        this.stopping = Promise.all([this.stopping, exited]).then(() => undefined);
        const timings = { ...result.timings, totalMs: Math.round(performance.now() - arrived) };
        // The figures the worker converted go into the cache, and their bytes stay here.
        const settled: CompileResult = { ...this.figures.store(job, result), timings, ...(outcome ? { early: outcome } : {}), ...this.probeRecord(job, result, arrival, early, order) };
        // The outcome's discardMs is set when the discarded early worker has exited. A job that ends before that (a stand-in,
        // or a very short job) holds back only its result until then, so the result always carries the field; a real job
        // takes longer. The standby and the next early run start at once: a compile that arrives meanwhile must not be
        // overtaken by a late start (afterJob ends any early run that is there).
        const holdResult = outcome !== undefined && outcome.discardMs === undefined && discardExit !== undefined;
        if (!holdResult) {
          resolve(settled);
        }
        // A parked early run discarded for this job is torn down after the result has gone out, not while the job ran and
        // not while the caller serialises the result: resolve() only queues the caller's continuation, so the teardown
        // waits for the next turn of the event loop, as afterJob does (also when the job failed or was cancelled: every end
        // of the job comes here). A compile that arrives before then waits on `stopping`, which the release ends.
        const upTo = this.deferred;
        setImmediate(() => this.releaseDeferred(upTo));
        // Normally the standby already started with this job (above); this starts one when none is there (the
        // measuring switch's old order).
        if (this.keepStandby && !this.standby && !this.disposed) {
          this.standby = this.spawn(this.lastImages.filter((i) => this.extras.has(i.key)));
        }
        this.afterJob(job, settled, images);
        if (holdResult) {
          void discardExit.then(() => resolve(settled));
        }
      };
      const watch = (w: Worker, onResult: (result: CompileResult) => void) => {
        // A result that comes after the job settled (a cancel came first) is dropped, never acted on.
        const onMessage = (result: unknown) => {
          // The measuring build's "prepared" message is not a result (it comes when the worker's start is done).
          if (isPrepared(result)) {
            return;
          }
          w.off('message', onMessage);
          if (!done && w === current) {
            onResult(result as CompileResult);
          }
        };
        w.on('message', onMessage);
        w.once('error', (err) => w === current && settle(failed(job.id, `worker error: ${String(err)}`)));
        w.once('exit', (code) => w === current && settle(failed(job.id, `worker exited with code ${code}`)));
      };
      this.running = { worker, jobId: job.id, settle };
      watch(worker, (result) => (use ? this.preambleResult(job, images, use, worker, result, settle, (w) => (current = w), (w, r) => watch(w, r)) : settle(result)));
      const message: WorkerJob = {
        job,
        // Images this worker did not mount when it started (read for this job): it mounts them first.
        extras: images.filter((i) => !mounted.has(i.key)),
        ...(use ? { preamble: { mode: 'use' as const, format: use.format } } : {}),
      };
      void previous.then(() => {
        if (!done) {
          worker.postMessage(message);
        }
      });
    });
  }

  // ---- The next quick pass started early (nextPass.ts; docs/DESIGN.md#live-behaviour) ------------------------------

  /** The early run of the last quick pass's document, while it prepares or waits; at most one. */
  private early: EarlyHost | null = null;
  /** Per document: its last quick pass's TeX time, its worker's start, and the last early run's time to the wait. */
  private readonly lastTexMs = new Map<string, number>();
  private readonly lastWorkerStartMs = new Map<string, number>();
  private readonly lastReachMs = new Map<string, number>();
  /**
   * Preambles (document, engine, the main file's bytes before the wait) that get no early run again in this engine
   * host: one that ended before the wait, looped past its budget, or wrote a file the next job carries.
   */
  private readonly noEarly = new Set<string>();
  private readonly clock: () => Date;
  /** The figure converter's bundle the workers start (a test passes a stand-in). */
  private readonly figuresBundle: string;
  private readonly earlyMaxAgeMs: number;
  /** This engine load: a new init makes a new core, and an early run never outlives the assets it was made with. */
  private readonly generation = ++generations;

  /** What the early run is doing, for the engine host's memory answer (the benchmark and the tests read it). It first runs a deferred early start, if one is waiting. */
  earlyStatus(): EarlyStatus | null {
    this.startPendingEarly();
    const e = this.early;
    if (!e || e.dead) {
      return null;
    }
    const word = Atomics.load(e.words, 1);
    // The worker stores WAITING before the host has handled its notice (which sets reachMs), so the time to the wait
    // is also read from the shared times (the same epoch clock); 'waiting' is reported only with a time to give.
    const reached = e.times[TIME.REACHED];
    const reachMs = e.reachMs ?? (word === STATE.WAITING && reached > 0 ? Math.max(0, Math.round(reached - performance.timeOrigin - e.startedAt)) : undefined);
    const state = word === STATE.WAITING && reachMs !== undefined ? 'waiting' : word === STATE.STARTING ? 'starting' : 'preamble';
    return { state, ageMs: Math.round(performance.now() - e.startedAt), ...(reachMs !== undefined ? { reachMs } : {}) };
  }

  /** Why `job` cannot take `early` now (null: it can): the host's match, the age limit, and a run slower than usual. */
  private earlyProblem(early: EarlyHost, job: CompileJob, now: number): string | null {
    if (early.dead) {
      return early.endedWhy ?? 'the early run had ended';
    }
    if (tooOld(early.startedWall, this.clock(), this.earlyMaxAgeMs)) {
      return 'the early run was too old';
    }
    const problem = matchProblem(early.key, job, this.engine.setup.env, this.generation);
    if (problem) {
      return problem;
    }
    if (Atomics.load(early.words, 1) !== STATE.WAITING && now - early.startedAt >= early.reachLimitMs) {
      return 'the early run was still in the preamble, slower than usual';
    }
    return null;
  }

  /**
   * Ends `early` for a job that does not take it (the job then runs in the standby worker). The job does not wait for
   * the early run's worker to exit: it is idle at the wait (or in its preamble, where terminate() ends it within a few
   * ms), it never had the job, and it reads the image only, into its own buffers (the fix for a cancelled compile), so
   * it cannot change anything the job reads. Its exit stays joined to `stopping`, so every later job and early run
   * still waits for it. An early run that already waits (parked, idle) is discarded logically at once and torn down
   * only after the timed job's result has gone out (deferTeardown): freeing its 64 MiB of memory, 16 MiB stack and heap
   * on another thread measurably slowed the job's own TeX when it overlapped. A run still in its preamble is terminated
   * at once, as it burns CPU. The outcome's discardMs is what the job's path paid for the discard. For a run that was
   * still in its preamble it is the time to end it, filled in when the worker has exited; the result is sent only once
   * it is, so the field is always there (`exited` is that moment). For a parked run it is the time to the logical
   * discard (set now, about 0): the teardown that follows the result is not in it, and the result does not wait for it
   * (`exited` is undefined).
   */
  private discard(early: EarlyHost, reason: string, arrived: number): { outcome: EarlyOutcome; exited?: Promise<void> } {
    const outcome = notUsed(reason, { ageMs: Math.round(arrived - early.startedAt), ...this.spent(early) });
    if (Atomics.load(early.words, 1) === STATE.WAITING) {
      this.deferTeardown(early, reason);
      outcome.discardMs = Math.round(performance.now() - arrived);
      return { outcome };
    }
    const exited = this.stopEarly(early, reason, false);
    const filled = exited.then(() => {
      outcome.discardMs = Math.round(performance.now() - arrived);
    });
    return { outcome, exited: filled };
  }

  /** Parked early runs that are discarded but whose worker is not yet ended: each entry ends one (once). */
  private readonly deferredEnds = new Map<() => void, number>();
  /** The number of ends held back so far: a release covers the ends up to the number read when its job settled. */
  private deferred = 0;

  /**
   * Discards a parked early run now without touching its worker: it is marked dead (nothing it sends is used, it is no
   * early run and no standby), its timers stop, and the worker stays idle in its wait. Its cancel word, port close and
   * terminate() wait for releaseDeferred(), which runs on the event-loop turn after the timed job has settled (so after
   * its result was handed on), or on dispose, so the teardown never runs
   * beside the job's TeX. Its exit is joined to `stopping` at once: every later job and early run waits for
   * it, and releaseDeferred() always comes first, so this cannot wait for ever. (The cancel word is held back too: it
   * would wake the worker, which would unwind its TeX and exit beside the job.)
   */
  private deferTeardown(early: EarlyHost, reason: string): void {
    early.dead = true;
    early.endedWhy = reason;
    clearTimeout(early.budget);
    clearTimeout(early.deadline);
    clearTimeout(early.ageTimer);
    if (this.early === early) {
      this.early = null;
    }
    this.deferEnd(() => {
      Atomics.store(early.words, 0, CONTROL.CANCEL);
      Atomics.notify(early.words, 0);
      early.port.close();
      return early.worker.terminate().then(
        () => undefined,
        () => undefined,
      );
    });
  }

  /**
   * Holds back one worker's end (`end` gives its exit) until releaseDeferred(). The exit is joined to `stopping` at
   * once. After dispose there is no job to protect: it ends now.
   */
  private deferEnd(end: () => Promise<void>): void {
    let release: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      release = () => {
        if (this.deferredEnds.delete(release)) {
          void end().then(resolve);
        }
      };
    });
    this.deferredEnds.set(release, ++this.deferred);
    this.stopping = Promise.all([this.stopping, exited]).then(() => undefined);
    if (this.disposed) {
      release();
    }
  }

  /** Ends the discarded parked early workers (each once): after the timed job's result, on dispose. */
  private releaseDeferred(upTo = Infinity): void {
    for (const [release, n] of [...this.deferredEnds]) {
      if (n <= upTo) {
        release();
      }
    }
  }

  /**
   * What a thrown-away early run had spent: TeX's time until the wait or until now, and the worker thread's CPU time
   * at the wait (the speed probe's only), from the shared buffer.
   */
  private spent(early: EarlyHost): { discardedTexMs?: number; discardedCpuMs?: number } {
    const state = Atomics.load(early.words, 1);
    const texStarted = early.times[TIME.TEX_STARTED];
    if (texStarted <= 0) {
      return {};
    }
    const waited = state === STATE.WAITING || state === STATE.WOKE || state === STATE.THROWN;
    const until = waited ? early.times[TIME.REACHED] : performance.timeOrigin + performance.now();
    const cpu = early.times[TIME.CPU_AT_WAIT];
    return { discardedTexMs: Math.max(0, Math.round(until - texStarted)), ...(waited && cpu > 0 ? { discardedCpuMs: Math.round(cpu) } : {}) };
  }

  /** Ends the current early run, if any, for `reason` (a job of another kind, a dropped project, the host stopping). */
  private endEarly(reason: string): void {
    const early = this.early;
    this.early = null;
    if (early) {
      void this.stopEarly(early, reason, false);
    }
  }

  /**
   * Ends an early run's worker: the cancel word first (the run ends its TeX at the wait), then terminate(), which
   * also ends a run still in its preamble. Its exit is joined to `stopping`: every later job and early run waits for it, but the
   * job that discards this run does not (see discard()). `noAgain`: the preamble
   * gets no early run again in this engine host.
   */
  private stopEarly(early: EarlyHost, reason: string, noAgain: boolean): Promise<void> {
    if (noAgain) {
      this.noEarly.add(early.preamble);
    }
    if (early.dead) {
      return this.stopping;
    }
    early.dead = true;
    early.endedWhy = reason;
    clearTimeout(early.budget);
    clearTimeout(early.deadline);
    clearTimeout(early.ageTimer);
    Atomics.store(early.words, 0, CONTROL.CANCEL);
    Atomics.notify(early.words, 0);
    early.port.close();
    if (this.early === early) {
      this.early = null;
    }
    const exited = early.worker.terminate().then(
      () => undefined,
      () => undefined,
    );
    const before = this.stopping;
    this.stopping = Promise.all([before, exited]).then(() => undefined);
    return exited;
  }

  /**
   * Hands `job` to `early`, which matched: through its port, then the GO word. A run still in its preamble takes it
   * when it reaches the wait, unless it has not by the time 1.5 times the document's last time to the wait is up;
   * then it is ended and the job runs in the standby worker (the one case in which a quick pass of the same document can
   * be slower than without early runs). A difference the worker finds at the wake, or an end before the wake, sends
   * the job to the standby worker too.
   */
  private runEarly(early: EarlyHost, job: CompileJob, images: ExtraImage[], arrived: number, arrival: Arrival): Promise<CompileResult> {
    const ageMs = Math.round(arrived - early.startedAt);
    return new Promise<CompileResult>((resolve) => {
      let done = false;
      const woke = () => Atomics.load(early.words, 1) === STATE.WOKE;
      const finish = (result: CompileResult) => {
        if (done) {
          return;
        }
        done = true;
        if (this.running?.worker === early.worker) {
          this.running = null;
        }
        void this.stopEarly(early, 'the job ended', false);
        // The wake's time comes from the worker, through the shared buffer (both clocks count from the same epoch).
        const wokeAt = early.times[TIME.WOKE] - performance.timeOrigin;
        const outcome: EarlyOutcome = { used: true, ageMs, joinMs: early.times[TIME.WOKE] > 0 ? Math.max(0, Math.round(wokeAt - arrived)) : 0, ...(early.reachMs !== undefined ? { reachMs: early.reachMs } : {}) };
        // The early run takes no standby: the witness says no early standby started, whatever the order.
        const settled: CompileResult = { ...this.figures.store(job, result), timings: { ...result.timings, totalMs: Math.round(performance.now() - arrived) }, early: outcome, ...this.probeRecord(job, result, arrival, false, standbyOrder()) };
        resolve(settled);
        this.afterJob(job, settled, images);
      };
      const fallBack = (reason: string, noAgain: boolean) => {
        if (done) {
          return;
        }
        if (woke()) {
          // TeX had the job already: a failure now is the job's own, as in any worker.
          finish(failed(job.id, reason));
          return;
        }
        done = true;
        if (this.running?.worker === early.worker) {
          this.running = null;
        }
        const outcome = notUsed(reason, { ageMs, joinMs: Math.round(performance.now() - arrived), ...this.spent(early) });
        void this.stopEarly(early, reason, noAgain);
        // This job waits for `stopping`, so no deferred end may be in it: they end now (a rare path, as before).
        this.releaseDeferred();
        resolve(this.runOnSpare(job, images, arrived, outcome, arrival));
      };
      early.onResult = finish;
      early.onFail = fallBack;
      this.running = { worker: early.worker, jobId: job.id, settle: finish };
      if (Atomics.load(early.words, 1) !== STATE.WAITING) {
        const left = early.startedAt + early.reachLimitMs - performance.now();
        early.deadline = setTimeout(() => {
          // Take the job back only if the run has not claimed it (CONTROL in nextPass.ts).
          if (Atomics.compareExchange(early.words, 0, CONTROL.GO, CONTROL.CANCEL) === CONTROL.GO) {
            fallBack('the early run was still in the preamble, slower than usual', false);
          }
        }, Math.max(0, left));
      }
      // Only the files that are not the arrays the run mounted are written at the wake (the project store keeps the
      // same array for a file that did not change); the carried state files always come anew.
      const changedIn = (list: ProjectFile[] | undefined, mounted: Map<string, Uint8Array>) => (list ?? []).filter((f) => mounted.get(posix.normalize(f.path)) !== f.data).map((f) => f.path);
      const handOver: EarlyHandOver = { job, changed: { files: changedIn([...mountedFiles(job), ...(job.state ?? [])], early.expected.files), texmf: changedIn(job.texmfFiles, early.expected.texmf) } };
      early.port.postMessage(handOver);
      Atomics.store(early.words, 0, CONTROL.GO);
      Atomics.notify(early.words, 0);
    });
  }

  /**
   * After a job settles: the document's times, the preamble format's check when the job asked for a format (never
   * with an early run: preamble.ts, preambleEligible), and the next early run when the job asked for one.
   */
  private afterJob(job: CompileJob, result: CompileResult, images: ExtraImage[]): void {
    const doc = docKey(job);
    if (result.steps.length > 0 && job.maxPasses === 1) {
      this.lastTexMs.set(doc, result.steps.reduce((n, s) => n + s.ms, 0));
      if (!result.timings.warm || result.early?.used !== true) {
        this.lastWorkerStartMs.set(doc, result.timings.instantiateMs + result.timings.mountMs);
      }
    }
    this.preambleAfterPass(job, images, result);
    if (
      this.disposed ||
      !this.keepStandby ||
      notEligible(job) !== null ||
      result.error === 'cancelled' ||
      result.error === 'need-full' ||
      speed.switchValue('early') === 'off'
    ) {
      return;
    }
    // After the result has gone out: creating a worker is synchronous work on this thread, and the quick pass's result
    // is sent only when it returns (about 1.5 ms). A compile that arrives first runs the start itself (compile()),
    // and so does earlyStatus() (a status query may therefore create the worker a tick early).
    const start = () => {
      if (this.pendingEarly === start) {
        this.pendingEarly = null;
        if (!this.disposed) {
          this.startEarly(job, result, images);
        }
      }
    };
    this.pendingEarly = start;
    this.pendingDoc = docKey(job);
    setImmediate(start);
  }

  private startPendingEarly(): void {
    this.pendingEarly?.();
  }

  /**
   * Starts the early run of `job`'s next quick pass: a second worker beside the standby worker, that mounts what the next pass would get
   * (the same files, and the state files the runner will carry: the result's after an ok result, else the job's own,
   * as the runner's nextState does) and runs TeX up to the line with \begin{document}. It keeps the 16 MiB worker
   * stack, mounts the job's data images, uses the worker's normal arguments (-no-shell-escape) and starts only once
   * the last worker has exited.
   */
  private startEarly(job: CompileJob, result: CompileResult, images: ExtraImage[]): void {
    this.endEarly('a newer quick pass');
    // The state files the runner will carry: its own rule (engineJobs.ts, carriedState).
    // Its figures from the cache as it is now, with what this pass converted: the next pass will find the same.
    const expected: CompileJob = this.figures.resolve({ ...job, id: -1, state: carriedState(job.state, result) });
    const main = expected.files.find((f) => posix.normalize(f.path) === posix.normalize(expected.main));
    const blockAt = main ? blockLine(main.data) : null;
    if (blockAt === null) {
      return; // no line with \begin{document}: nothing to start (the main file's text is in another file)
    }
    const key = earlyKey(expected, blockAt, this.engine.setup.env, this.generation);
    // A bar on this preamble lifts when the data images or the installed sets change (a missing package's add-on).
    const preamble = `${key.doc}\n${key.fields}\n${createHash('sha256').update(key.prefix).digest('hex')}`;
    if (this.noEarly.has(preamble)) {
      return;
    }
    const doc = key.doc;
    const lastTex = this.lastTexMs.get(doc) ?? 0;
    const shared = new SharedArrayBuffer(EARLY_SHARED_BYTES);
    const { words, times } = earlyViews(shared);
    const { port1, port2 } = new MessageChannel();
    const { worker } = this.spawn(images);
    const early: EarlyHost = {
      worker,
      words,
      times,
      port: port1,
      key,
      preamble,
      startedAt: performance.now(),
      startedWall: this.clock(),
      reachLimitMs: reachLimitMs(this.lastReachMs.get(doc), lastTex, this.lastWorkerStartMs.get(doc) ?? 0),
      expected: {
        files: new Map([...mountedFiles(expected), ...(expected.state ?? [])].map((f) => [posix.normalize(f.path), f.data])),
        texmf: new Map((expected.texmfFiles ?? []).map((f) => [posix.normalize(f.path), f.data])),
      },
      dead: false,
    };
    this.early = early;
    // The budget: a run whose TeX has not reached the wait in 3 times the last TeX time (at least 2 s) loops or is
    // stuck. It counts from TeX's start (the worker writes it in the shared buffer), so a slow worker start (a busy
    // machine, the last worker still ending) bars nothing; the age timer bounds a run that never starts.
    const budgetMs = earlyBudgetMs(lastTex);
    const checkBudget = () => {
      const state = Atomics.load(words, 1);
      if (early.dead || state === STATE.WAITING || state === STATE.WOKE) {
        return;
      }
      const texStarted = times[TIME.TEX_STARTED];
      const ranMs = texStarted > 0 ? performance.timeOrigin + performance.now() - texStarted : 0;
      if (ranMs < budgetMs) {
        early.budget = setTimeout(checkBudget, budgetMs - ranMs);
        return;
      }
      const why = 'the early run did not reach \\begin{document} within its time';
      if (early.onFail) {
        // A job is handed over: take it back unless the run has just claimed it.
        if (Atomics.compareExchange(words, 0, CONTROL.GO, CONTROL.CANCEL) === CONTROL.GO) {
          early.onFail(why, true);
        }
      } else {
        void this.stopEarly(early, why, true);
      }
    };
    early.budget = setTimeout(checkBudget, budgetMs);
    // The age limit: an early run that no job can use any more ends, and frees its memory. Nothing starts a new one
    // until the next quick pass. A job already handed over keeps it.
    early.ageTimer = setTimeout(() => {
      if (!early.onFail) {
        void this.stopEarly(early, 'the early run was too old', false);
      }
    }, ageLimitMs(early.startedWall, this.earlyMaxAgeMs));
    early.ageTimer.unref?.();
    port1.on('message', (notice: EarlyNotice) => {
      if (notice.kind === 'waiting') {
        early.reachMs = Math.round(performance.now() - early.startedAt);
        this.lastReachMs.set(doc, early.reachMs);
        clearTimeout(early.budget);
        clearTimeout(early.deadline);
      } else if (notice.kind === 'ended' || notice.kind === 'thrown') {
        // Ended before the wait (\endinput or \stop in the preamble, a missing package, a trap): no early run again
        // for this preamble. Thrown at the wake: again only when the cause will come back (a carried file written).
        const noAgain = notice.kind === 'ended' ? !early.dead && notice.reason !== 'cancelled at the wait' : notice.repeats;
        if (early.onFail) {
          early.onFail(notice.reason, noAgain);
        } else {
          void this.stopEarly(early, notice.reason, noAgain);
        }
      }
    });
    const lost = (why: string) => {
      if (early.onFail) {
        early.onFail(why, false);
      } else if (!early.dead) {
        void this.stopEarly(early, why, true);
      }
    };
    // A result counts only once the run has the job (WOKE): anything the worker posts before that is a failure before
    // the wake, and a job handed over then runs in the standby worker.
    const onAnswer = (message: unknown) => {
      // The measuring build's "prepared" message is not an answer: it comes when the run's start is done.
      if (isPrepared(message)) {
        return;
      }
      worker.off('message', onAnswer);
      const r = message as CompileResult;
      if (Atomics.load(words, 1) === STATE.WOKE) {
        early.onResult?.(r);
      } else {
        lost(`the early run answered before its wake${r.error ? `: ${r.error.split('\n')[0]}` : ''}`);
      }
    };
    worker.on('message', onAnswer);
    worker.once('error', (err) => lost(`worker error: ${String(err)}`));
    worker.once('exit', (code) => lost(`worker exited with code ${code}`));
    const message: WorkerEarly = { early: { job: expected, shared, port: port2 } };
    void this.stopping.then(() => {
      if (!early.dead) {
        worker.postMessage(message, [port2]);
      }
    });
  }

  /**
   * The preamble format: a pass on a stored format came back. Kept, with what the format's preamble logged and read; or
   * thrown away, and the job runs again normally on a fresh worker, which cancel then ends.
   */
  private preambleResult(
    job: CompileJob,
    images: ExtraImage[],
    use: PreambleEntry,
    /** The worker that ran the pass on the format. */
    first: Worker,
    result: CompileResult,
    settle: (r: CompileResult) => void,
    setCurrent: (w: Worker) => void,
    watch: (w: Worker, onResult: (r: CompileResult) => void) => void,
  ): void {
    const why = this.preamble.judge(use, result);
    if (!why) {
      settle({ ...result, preamble: { log: use.log, readFiles: use.readFiles } });
      return;
    }
    if (this.running?.worker !== first) {
      return; // the job was cancelled meanwhile: nothing to run again
    }
    const { worker } = this.spawn(images);
    setCurrent(worker);
    this.running = { worker, jobId: job.id, settle };
    const stopped = first.terminate().then(
      () => undefined,
      () => undefined,
    );
    watch(worker, (normal) => {
      this.preamble.afterFallback(use, result, normal, why);
      settle({ ...normal, preambleFallback: why });
    });
    void stopped.then(() => {
      if (this.running?.worker === worker) {
        worker.postMessage({ job, extras: [] } satisfies WorkerJob);
      }
    });
  }

  /**
   * Terminates the running compile, if any; the module, the image and the standby worker stay. With `jobId`,
   * only that job's compile: a cancel meant for a job that already ended never stops the next one. An
   * early run that has the job is ended with it.
   */
  cancel(jobId?: number): boolean {
    const running = this.running;
    if (!running || (jobId !== undefined && running.jobId !== jobId)) {
      return false;
    }
    this.running = null;
    running.settle(failed(running.jobId, 'cancelled'));
    return true;
  }

  private disposed = false;

  /** Whether the standby worker is not there (or dead), still preparing, or ready for a job. */
  standbyState(): 'none' | 'preparing' | 'ready' {
    return !this.standby || this.standby.dead ? 'none' : this.standby.ready ? 'ready' : 'preparing';
  }

  /** What the measuring build adds to the host's memory answer: the standby's state and the compiles seen. Nothing else builds. */
  probeReport(): Pick<EngineMemory, 'standby' | 'compiles'> {
    return speed.PROBE ? { standby: this.standbyState(), compiles: speed.compileRecords() } : {};
  }

  /**
   * The measuring build's record of a compile, the same on every path: it notes the compile in the host's list
   * (arrival, end, order, the standby's state at arrival) and returns the result's probe fields: whether this compile
   * started the next standby early, which order the host used, and the standby's state at the compile's arrival
   * (0 none, 1 preparing, 2 ready). Nothing else builds.
   */
  private probeRecord(job: CompileJob, result: CompileResult, arrival: Arrival, earlyStandby: boolean, order: 'start' | 'settle'): Pick<CompileResult, 'probe'> | Record<string, never> {
    if (!speed.PROBE) {
      return {};
    }
    speed.noteCompile({ jobId: job.id, main: job.main, project: job.project?.key ?? null, arrivedAt: arrival.at, endedAt: Date.now(), cancelled: result.error === 'cancelled', warm: result.timings.warm ?? null, waitForPrepareMs: result.probe?.waitForPrepareMs ?? null, standbyAtArrival: arrival.standby, standbyEarly: earlyStandby, order });
    const code = { none: 0, preparing: 1, ready: 2 }[arrival.standby];
    // The cancelled check's worker: whether it had stopped by the result, how long its stop took, whether its step
    // had ended by itself, whether the bound terminated it, how long ago it was cancelled, and how long the previous
    // compile's cancelled check took to exit after its release.
    const check = arrival.check;
    const checkFields = {
      ...(check
        ? {
            checkCancelled: 1,
            checkCancelledMs: Math.round(performance.now() - check.cancelledAt),
            // Whether the worker had stopped by the job's result (it said so, finished its step, or was terminated at the
            // bound), how long the stop took after the cancel (only when the stop unwound the run), whether the step ended
            // by itself first, and whether the bound passed and the worker was terminated at once.
            checkStoppedAtResult: check.ackAt !== undefined || check.fellBack ? 1 : 0,
            ...(check.ackAt !== undefined && check.stepEnded === false ? { checkStopAckMs: Math.round((check.ackAt - check.cancelledEpoch) * 10) / 10 } : {}),
            ...(check.stepEnded !== undefined ? { checkStepEnded: check.stepEnded ? 1 : 0 } : {}),
            ...(check.fellBack ? { checkStopFellBack: 1 } : {}),
          }
        : {}),
      ...(arrival.prevCheckExitMs !== undefined ? { prevCheckExitMs: Math.round(arrival.prevCheckExitMs * 10) / 10 } : {}),
    };
    return { probe: { ...result.probe, standbyEarly: earlyStandby ? 1 : 0, standbyOrder: order === 'start' ? 1 : 0, standbyAtArrival: code, ...checkFields } };
  }

  /** Stops every worker (the engine host is shutting down). */
  dispose(): void {
    this.disposed = true;
    this.pendingEarly = null;
    this.cancel();
    this.endEarly('the engine host is stopping');
    this.preamble.dispose();
    this.releaseDeferred();
    if (this.standby) {
      void this.standby.worker.terminate();
      this.standby = null;
    }
  }
}
