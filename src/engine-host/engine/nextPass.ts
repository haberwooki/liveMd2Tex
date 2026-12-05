// The next quick pass started early (docs/DESIGN.md#live-behaviour; docs/DEVELOPING.md, "Live preview"). After a
// quick pass whose job carried `prepareNext.early`, the engine host starts a second standby worker, the early run, on
// the text that pass compiled and the state files the next pass will carry. It runs TeX through the preamble and
// waits where the main file's line with \begin{document} starts. When the next quick pass of the same document comes
// and everything TeX has read so far is the same for it, the host hands the job over and the early run reads the new
// text from that line on; otherwise the early run is ended and the job runs in the standby worker, as before.
//
// This file holds the parts both sides share and the unit tests drive without an engine: the shared buffer's
// layout, where the run waits, the host's match, the time limits, and the worker's record of what TeX looked up and
// opened for writing before the wake, with its check. The engine host's side is in core.ts (EngineCore: startEarly,
// runEarly), the worker's in worker.ts (setUpEarly).
//
// The worker relies on the shape of the in-memory file system of the Emscripten glue we ship (engine.js), which a
// unit test pins (test/unit/nextPass.test.ts): a file node's bytes are `node.contents` up to `node.usedBytes`;
// FS.open copies `node.stream_ops` into each stream it opens, and FS.read calls `stream.stream_ops.read(stream,
// buffer, offset, length, position)`; FS.lookupPath resolves a relative path against FS.cwd() and, with
// `noent_okay`, answers a missing last part with no node instead of an error.

import { posix } from 'node:path';
import { imageKey, STATE_FILE, type CompileJob, type EarlyOutcome, type ProjectFile } from '../../shared/engineJobs';
import { figureOutputPaths } from '../../shared/figureFiles';

// ---- The shared buffer -------------------------------------------------------------------------------------------

/** Bytes of the buffer the host and the early run share: two 32-bit words, then four 64-bit numbers. */
export const EARLY_SHARED_BYTES = 40;
/**
 * Word 0: what the early run should do at the wait. The host writes GO (the job is on the port) or CANCEL; the run
 * claims a GO by turning it into TAKEN, and the host takes a GO back only by turning it into CANCEL, both with
 * Atomics.compareExchange, so a job is either run by the early run or sent to the standby worker, never both.
 */
export const CONTROL = { NONE: 0, GO: 1, CANCEL: 2, TAKEN: 3 } as const;
/** Word 1, written by the worker: where the early run is. */
export const STATE = { STARTING: 0, PREAMBLE: 1, WAITING: 2, WOKE: 3, ENDED: 4, THROWN: 5 } as const;
export const STATE_NAMES = ['starting', 'preamble', 'waiting', 'woke', 'ended', 'thrown'] as const;
export type EarlyStateName = (typeof STATE_NAMES)[number];

/** Views on the shared buffer: the two words, and the run's times (TIME). */
export function earlyViews(shared: SharedArrayBuffer): { words: Int32Array; times: Float64Array } {
  return { words: new Int32Array(shared, 0, 2), times: new Float64Array(shared, 8, 4) };
}
/**
 * The run's times, written by the worker: TeX's start, the wait reached and the wake, in ms since the epoch
 * (performance.timeOrigin + performance.now(), the same clock in both threads); and the worker thread's CPU time at
 * the wait (ms; the speed probe's, else 0).
 */
export const TIME = { TEX_STARTED: 0, REACHED: 1, WOKE: 2, CPU_AT_WAIT: 3 } as const;

/** What the early run tells the host through its port (the result itself comes as any compile's does). */
export type EarlyNotice =
  | { kind: 'waiting'; reachMs: number }
  | { kind: 'ended'; reason: string; exitCode: number | null }
  | { kind: 'thrown'; reason: string; repeats: boolean };

/**
 * The host's hand-over: the job, with every file it carries, and the paths of the files that are not the arrays the
 * early run mounted (the project's and the carried state files, relative to the project folder; the package
 * folder's, relative to it). The worker checks the files TeX looked up and writes only the changed ones at the wake,
 * so the wake's cost does not grow with a large project's unchanged files.
 */
export interface EarlyHandOver {
  job: CompileJob;
  changed: { files: string[]; texmf: string[] };
}

// ---- Where the run waits -----------------------------------------------------------------------------------------

/**
 * The start of the line that holds the main file's first `\begin{document}` (a byte offset), or null when there is
 * none. The early run serves the main file up to this byte and waits there, so TeX has not reached
 * \begin{document}: the .aux and the other state files are read only after the wake. A `\begin{document}` in a
 * comment above the real one only makes the run wait sooner; the result is the same, because the host checks every
 * byte before this point.
 */
export function blockLine(main: Uint8Array): number | null {
  const hit = Buffer.from(main.buffer, main.byteOffset, main.byteLength).indexOf('\\begin{document}');
  if (hit < 0) {
    return null;
  }
  return main.lastIndexOf(10, hit) + 1;
}

// ---- The host's match --------------------------------------------------------------------------------------------

/** The document a job compiles: its project's key and its main file. */
export function docKey(job: Pick<CompileJob, 'project' | 'main'>): string {
  return `${job.project?.key ?? ''}\n${job.main}`;
}

/**
 * Why a job may not start or use an early run (null: it may). Only a quick pass that carries `prepareNext`, which the
 * extension sets only in a trusted workspace, in live mode, with the setting on; never a job with a fixture-only
 * field (shell escape forced, explicit steps, read-back files, new files returned).
 */
export function notEligible(job: CompileJob): string | null {
  if (job.prepareNext?.early !== true) {
    return 'the job does not ask for it';
  }
  return notPlainQuickPass(job);
}

/**
 * Why a job is not a plain quick pass (null: it is): one TeX pass with no BibTeX, and no fixture-only field. The rule
 * every job that prepares a next pass must meet, for an early run (notEligible) and for the preamble format
 * (preamble.ts, preambleEligible).
 */
export function notPlainQuickPass(job: CompileJob): string | null {
  if (job.maxPasses !== 1 || job.bibtex !== 'never') {
    return 'not a quick pass';
  }
  if (job.forceShellEscape === true || job.steps !== undefined || (job.readBack?.length ?? 0) > 0 || job.returnNewFiles === true) {
    return 'a fixture-only field';
  }
  return null;
}

/**
 * The job fields that change TeX's run, the data images in mount order and the installed ones, the environment
 * override and the host's asset generation, as one text: two jobs with the same text start TeX the same way.
 */
export function runFields(job: CompileJob, env: Record<string, string> | undefined, generation: number): string {
  return JSON.stringify({
    engine: job.engine,
    synctex: job.synctex,
    shellEscape: job.forceShellEscape === true,
    xetexEpsRule: job.xetexEpsRule === true,
    maxPasses: job.maxPasses,
    bibtex: job.bibtex,
    steps: job.steps !== undefined,
    readBack: job.readBack?.length ?? 0,
    returnNewFiles: job.returnNewFiles === true,
    images: (job.dataImages ?? []).map(imageKey),
    known: [...(job.knownImages ?? [])].sort(),
    env: Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    generation,
  });
}

/**
 * The sorted path lists the early run mounted: the project's files, the carried state files and the outputs of the
 * job's figures (all under the project folder; a figure's outputs are there whether the engine host's cache had them
 * or the worker made them), then the package folder's. Any file added, removed or renamed in either changes it.
 */
export function pathList(job: Pick<CompileJob, 'files' | 'state' | 'texmfFiles' | 'figures'>): string {
  const own = [...job.files, ...(job.state ?? [])].map((f) => posix.normalize(f.path));
  const have = new Set(own);
  const outputs = [...new Set(figureOutputPaths(job).map((p) => posix.normalize(p)))].filter((p) => !have.has(p));
  const project = [...own, ...outputs].sort();
  const texmf = (job.texmfFiles ?? []).map((f) => posix.normalize(f.path)).sort();
  return `${project.join('\n')}\n\u0000\n${texmf.join('\n')}`;
}

/** What the host keeps of an early run to match the next job against it. */
export interface EarlyKey {
  doc: string;
  fields: string;
  /** The main file's bytes before the line where the run waits. */
  prefix: Uint8Array;
  paths: string;
}

export function earlyKey(job: CompileJob, blockAt: number, env: Record<string, string> | undefined, generation: number): EarlyKey {
  const main = job.files.find((f) => posix.normalize(f.path) === posix.normalize(job.main));
  return { doc: docKey(job), fields: runFields(job, env, generation), prefix: (main?.data ?? new Uint8Array(0)).slice(0, blockAt), paths: pathList(job) };
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && Buffer.compare(a, b) === 0;

/**
 * Why `job` cannot take the early run made for `key` (null: it can), checked in the host before the hand-over: the
 * document, every job field that changes TeX's run, the images, the environment and the asset generation, the main
 * file's bytes before the wait, and the sorted path lists. The worker checks the rest at the wake (wakeProblem).
 */
export function matchProblem(key: EarlyKey, job: CompileJob, env: Record<string, string> | undefined, generation: number): string | null {
  const why = notEligible(job);
  if (why) {
    return why;
  }
  if (docKey(job) !== key.doc) {
    return 'another document';
  }
  if (runFields(job, env, generation) !== key.fields) {
    return 'another engine, setting, data image or engine load';
  }
  const main = job.files.find((f) => posix.normalize(f.path) === posix.normalize(job.main));
  if (!main || main.data.length < key.prefix.length || !sameBytes(main.data.subarray(0, key.prefix.length), key.prefix)) {
    return 'the preamble changed';
  }
  if (pathList(job) !== key.paths) {
    return 'a file was added, removed or renamed';
  }
  return null;
}

// ---- The time limits ---------------------------------------------------------------------------------------------

/**
 * The early run's budget to reach the wait: 3 times the document's last quick-pass TeX time, at least 2 s, counted
 * from TeX's start (core.ts), so a slow worker start bars nothing.
 */
export const EARLY_BUDGET_FACTOR = 3;
export const EARLY_MIN_BUDGET_MS = 2000;
export function earlyBudgetMs(lastTexMs: number): number {
  return Math.max(EARLY_MIN_BUDGET_MS, EARLY_BUDGET_FACTOR * lastTexMs);
}

/**
 * A job that comes while the early run is still in the preamble is handed over only while the run has been going
 * less than 1.5 times the document's last time from an early start to the wait; past that (a busy machine), the run
 * is ended and the job takes the standby worker. Before any early run of the document has reached the wait, the last
 * quick pass's TeX time plus its worker's start stands for that time.
 */
export const EARLY_REACH_FACTOR = 1.5;
export function reachLimitMs(lastReachMs: number | undefined, lastTexMs: number, lastWorkerStartMs: number): number {
  return EARLY_REACH_FACTOR * (lastReachMs ?? lastTexMs + lastWorkerStartMs);
}

/**
 * A job that comes more than 5 minutes after the early run started, or on another day, does not use it; and the
 * engine host ends an early run at that age, so it frees its memory and starts nothing (ageLimitMs).
 */
export const EARLY_MAX_AGE_MS = 5 * 60 * 1000;
export function tooOld(startedAt: Date, now: Date, maxAgeMs = EARLY_MAX_AGE_MS): boolean {
  return now.getTime() - startedAt.getTime() > maxAgeMs || now.toDateString() !== startedAt.toDateString();
}

/** From an early run's start to its age limit: the maximum age, or the next local midnight if that comes first. */
export function ageLimitMs(startedAt: Date, maxAgeMs = EARLY_MAX_AGE_MS): number {
  const midnight = new Date(startedAt.getFullYear(), startedAt.getMonth(), startedAt.getDate() + 1).getTime();
  return Math.max(0, Math.min(maxAgeMs, midnight - startedAt.getTime()));
}

/** The outcome a result carries when the job did not use an early run. */
export function notUsed(reason: string, extra: Omit<EarlyOutcome, 'used' | 'reason'> = {}): EarlyOutcome {
  return { used: false, reason, ...extra };
}

// ---- The worker's record before the wake -------------------------------------------------------------------------

/** O_ACCMODE, O_CREAT and O_TRUNC in the glue's flags (musl's values, which Emscripten uses). */
const O_ACCMODE = 3;
const O_CREAT = 64;
const O_TRUNC = 512;

/** fopen's mode strings as the glue reads them (FS_modeStringToFlags): only whether they write matters here. */
function writes(flags: number | string): boolean {
  if (typeof flags === 'string') {
    return /[wa+]/.test(flags);
  }
  return (flags & O_ACCMODE) !== 0 || (flags & O_CREAT) !== 0 || (flags & O_TRUNC) !== 0;
}

/**
 * What TeX did with the job's files before the wake: every path under the project folder or the package folder it
 * looked up (found or not), opened for reading, or opened for writing (and whether it had opened that file for
 * reading first). Paths are absolute in the engine's file system.
 */
export class FileRecord {
  readonly lookedUp = new Map<string, boolean>();
  readonly readOpened = new Set<string>();
  /** Opened for writing: whether the file had been opened for reading before. */
  readonly writeOpened = new Map<string, boolean>();
  active = false;

  constructor(private readonly roots: string[]) {}

  private ours(path: string): boolean {
    return this.roots.some((r) => path === r || path.startsWith(`${r}/`));
  }

  lookup(path: string, found: boolean): void {
    if (this.active && this.ours(path) && !this.lookedUp.has(path)) {
      this.lookedUp.set(path, found);
    }
  }

  open(path: string, flags: number | string): void {
    if (!this.active || !this.ours(path)) {
      return;
    }
    if (writes(flags)) {
      if (!this.writeOpened.has(path)) {
        this.writeOpened.set(path, this.readOpened.has(path));
      }
    } else {
      this.readOpened.add(path);
    }
  }
}

/** The parts of the glue's FS the record wraps (worker.ts passes M.FS). */
export interface RecordedFS {
  lookupPath(path: string, opts?: Record<string, unknown>): { path?: string; node?: unknown };
  open(path: string | object, flags: number | string, mode?: number): unknown;
  cwd(): string;
}

/** An absolute, normalised path, as lookupPath resolves a relative one (against FS.cwd()). */
function absolute(fs: RecordedFS, path: string): string {
  return posix.normalize(path.startsWith('/') ? path : `${fs.cwd()}/${path}`);
}

/**
 * Wraps FS.lookupPath and FS.open so that `record` sees every lookup and open while it is active (record.active).
 * A lookup that throws (the file is not there) and one that answers with no node (noent_okay) both count as missing.
 */
export function installRecord(fs: RecordedFS, record: FileRecord): void {
  const lookupPath = fs.lookupPath;
  fs.lookupPath = function (this: unknown, path: string, opts?: Record<string, unknown>) {
    if (!record.active || typeof path !== 'string' || opts?.parent) {
      return lookupPath.call(this, path, opts);
    }
    const where = absolute(fs, path);
    let found: { path?: string; node?: unknown };
    try {
      found = lookupPath.call(this, path, opts);
    } catch (err) {
      record.lookup(where, false);
      throw err;
    }
    record.lookup(where, found.node !== undefined && found.node !== null);
    return found;
  };
  const open = fs.open;
  fs.open = function (this: unknown, path: string | object, flags: number | string, mode?: number) {
    if (record.active && typeof path === 'string') {
      record.open(absolute(fs, path), flags);
    }
    return open.call(this, path, flags, mode);
  };
}

/** What the worker reads of its own file system at the wake. */
export interface WakeFS {
  /** The bytes of a file now, or null when the path is a folder or is not there. */
  bytes(path: string): Uint8Array | null;
}

/**
 * The project files a worker writes into the project folder, in order: the job's files, then the figure outputs the
 * engine host's cache gave (CompileJob.figures.ready). A user's file under an output name is in the job's figures only
 * when it is stale (FigureRequest.replace), so ours is written over it; otherwise the user's file wins and the figure
 * is not requested at all.
 */
export function mountedFiles(job: Pick<CompileJob, 'files' | 'figures'>): ProjectFile[] {
  const ready = job.figures?.ready ?? [];
  return ready.length === 0 ? job.files : [...job.files, ...ready];
}

/**
 * The job's files by their absolute path in the engine's file system: the project's files, the figure outputs the
 * engine host's cache gave (mountedFiles: after the project's, so a stale file of the user's under an output name
 * loses) and the carried state files under `project`, the package folder's under `texmfHome`.
 */
export function jobFileMap(job: Pick<CompileJob, 'files' | 'state' | 'texmfFiles' | 'figures'>, project: string, texmfHome: string): { files: Map<string, Uint8Array>; state: Set<string> } {
  const files = new Map<string, Uint8Array>();
  const state = new Set<string>();
  const put = (root: string, list: ProjectFile[] | undefined, isState = false) => {
    for (const f of list ?? []) {
      const p = posix.join(root, posix.normalize(f.path));
      files.set(p, f.data);
      if (isState) {
        state.add(p);
      }
    }
  };
  put(project, mountedFiles(job));
  put(project, job.state, true);
  put(texmfHome, job.texmfFiles);
  return { files, state };
}

/**
 * The worker's check at the wake. Null with the files to leave as they are, or the problem and whether the next job
 * will meet it again:
 * - a carried file the early run opened for writing: a state file it opened without reading it first is left as the
 *   run made it (\makeindex truncates \jobname.idx in the preamble, and a normal run truncates the carried copy the
 *   same way before anything reads it); any other ends the run, and so would every later early run of that preamble;
 * - every other file looked up before the wake must be there, or not, as in the job, and hold the job's bytes.
 * The main file is left out here: the host checks its bytes up to the wait, and its size and date, which depend on
 * the bytes after it, are watched by installBlockingRead: a preamble that asks for them (\pdffilesize{\jobname.tex},
 * embedfile's \embedfile{\jobname.tex}, \pdffilemoddate) throws the run away. A preamble that reads the main file
 * again (\openin, \pdfmdfivesum file) reads through the wait, so it gets the job's text.
 */
export function wakeProblem(record: FileRecord, main: string, now: WakeFS, job: { files: Map<string, Uint8Array>; state: Set<string> }): { problem: string; repeats: boolean } | { keep: Set<string> } {
  const keep = new Set<string>();
  const rel = (p: string) => p.replace(/^\/[^/]+\//, '');
  for (const [path, readFirst] of record.writeOpened) {
    if (!job.files.has(path)) {
      continue; // a file this run made, which a fresh run makes the same way
    }
    if (job.state.has(path) && !readFirst && STATE_FILE.test(path)) {
      keep.add(path);
      continue;
    }
    return { problem: `the preamble wrote ${rel(path)}, which the job carries${readFirst ? ' (after reading it)' : ''}`, repeats: true };
  }
  const folders = new Set<string>();
  for (const p of job.files.keys()) {
    for (let d = posix.dirname(p); d !== '/' && !folders.has(d); d = posix.dirname(d)) {
      folders.add(d);
    }
  }
  for (const [path, found] of record.lookedUp) {
    if (path === main || record.writeOpened.has(path)) {
      continue;
    }
    const wanted = job.files.get(path);
    if (!found) {
      if (wanted !== undefined || folders.has(path)) {
        return { problem: `${rel(path)} is there now`, repeats: false };
      }
      continue;
    }
    const had = now.bytes(path);
    if (had === null) {
      continue; // a folder: the host's path lists matched
    }
    if (wanted === undefined) {
      return { problem: `${rel(path)} is gone`, repeats: false };
    }
    if (!sameBytes(had, wanted)) {
      return { problem: `${rel(path)} changed`, repeats: false };
    }
  }
  return { keep };
}

// ---- The main file's read ----------------------------------------------------------------------------------------

/** A file node of the glue's in-memory file system, as the read function and the size watch use it. */
export interface MemNode {
  contents: Uint8Array;
  usedBytes: number;
  stream_ops: { read(stream: unknown, buffer: Uint8Array, offset: number, length: number, position: number): number } & Record<string, unknown>;
  /** The node's operations: FS.stat and FS.fstat call its getattr, which gives the size (usedBytes) and the dates. */
  node_ops: { getattr(node: unknown): unknown } & Record<string, unknown>;
}

/**
 * Makes the main file's reads stop at `blockAt`: a read before it is cut there; the first read at it calls `wake`,
 * which waits for the job and returns the job's main file (or throws, to end the run). The node then holds the
 * job's bytes, and that read and every later one serve them, from `blockAt` on. Install before TeX opens the file:
 * FS.open copies the node's stream operations into each stream.
 *
 * It also watches the file's size and dates, which before the wake are the early run's text's, not the job's. A stat
 * of the main file that an open of it follows is a lookup: kpathsea finds the file (its size unused) and TeX opens it,
 * and every read then goes through the wait above. A stat that no open follows, before the next stat or the wake, is
 * a size or date read (\pdffilesize, \pdffilemoddate: kpathsea's lookup, then a stat of their own):
 * `statBeforeWake`. Each run looks the main file up twice before the wait, both followed by an open (web2c reads its
 * first line for a %& line, then TeX opens it). The node gets operations of its own, so the glue's table, which every
 * other file shares, is untouched; FS.open calls the stream operations' open, which MEMFS files do not have.
 */
export function installBlockingRead(node: MemNode, blockAt: number, wake: () => Uint8Array): { woken(): boolean; statBeforeWake(): boolean } {
  const base = node.stream_ops;
  const prefix = node.contents.slice(0, blockAt);
  let woken = false;
  /** A stat of the main file that no open has followed yet. */
  let pending = false;
  let statted = false;
  const ops = node.node_ops;
  node.node_ops = {
    ...ops,
    getattr(n: unknown): unknown {
      if (!woken) {
        statted ||= pending;
        pending = true;
      }
      return ops.getattr(n);
    },
  };
  const baseOpen = base.open as ((stream: unknown) => void) | undefined;
  node.stream_ops = {
    ...base,
    open(stream: unknown): void {
      if (!woken) {
        pending = false;
      }
      baseOpen?.(stream);
    },
    read(stream: unknown, buffer: Uint8Array, offset: number, length: number, position: number): number {
      if (!woken) {
        if (position >= blockAt) {
          const fresh = wake();
          // The host checked these bytes; the worker checks them again before it serves a byte of the new text.
          if (fresh.length < blockAt || !sameBytes(fresh.subarray(0, blockAt), prefix)) {
            throw new Error('the job\'s main file differs before the line with \\begin{document}');
          }
          node.contents = fresh;
          node.usedBytes = fresh.length;
          woken = true;
        } else {
          length = Math.min(length, blockAt - position);
        }
      }
      return base.read(stream, buffer, offset, length, position);
    },
  };
  return { woken: () => woken, statBeforeWake: () => statted || pending };
}

/** The early run was told to stop at the wait (the cancel word), or the hand-over did not come. */
export class EarlyStop extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * The wait: marks the run as waiting, tells the host, and blocks the worker thread until the host writes a control
 * word. GO: the run claims it (TAKEN), takes the hand-over from the port (it is posted before the word) and returns
 * it. CANCEL, or a GO the host took back: throws EarlyStop. `take` reads one message from the port without the event
 * loop (receiveMessageOnPort).
 */
export function waitForHandOver(words: Int32Array, take: () => { message: unknown } | undefined, onWaiting: () => void, sliceMs = 60000): EarlyHandOver {
  Atomics.store(words, 1, STATE.WAITING);
  onWaiting();
  while (Atomics.load(words, 0) === CONTROL.NONE) {
    Atomics.wait(words, 0, CONTROL.NONE, sliceMs);
  }
  if (Atomics.compareExchange(words, 0, CONTROL.GO, CONTROL.TAKEN) !== CONTROL.GO) {
    throw new EarlyStop('cancelled at the wait');
  }
  let got = take();
  for (let tries = 0; got === undefined && tries < 400; tries++) {
    Atomics.wait(words, 0, CONTROL.TAKEN, 5);
    got = take();
  }
  if (got === undefined) {
    throw new EarlyStop('the hand-over did not come');
  }
  Atomics.store(words, 1, STATE.WOKE);
  return got.message as EarlyHandOver;
}
