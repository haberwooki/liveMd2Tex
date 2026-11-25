// Compile jobs and results exchanged with the engine host (docs/DESIGN.md#architecture, #engine-and-data). Plain data only, so the
// same types serve the IPC channel and the worker_threads channel.

import type { StubReport } from './engineProtocol';

/** The engines a compile runs: pdfLaTeX and XeLaTeX, each with its format from the core data. */
export type EngineName = 'pdflatex' | 'xelatex';

export interface ProjectFile {
  /** Path relative to the project root, with "/" separators. */
  path: string;
  data: Uint8Array;
}

export interface CompileJob {
  id: number;
  /** The main .tex file, relative to the project root. */
  main: string;
  /** The project's files; with `project`, only the files that changed since the base version. */
  files: ProjectFile[];
  /**
   * A change set (docs/DESIGN.md#engine-and-data, #live-behaviour: only changed files cross the process boundary). The engine host
   * keeps each project's files; `base` is the version this change set applies to (null: `files` is the whole
   * project), `version` the one it makes, and `removed` the paths that are gone. A host that does not hold
   * `base` answers with error 'need-full'.
   */
  project?: { key: string; base: number | null; version: number; removed: string[] };
  engine: EngineName;
  /**
   * 'auto' runs bibtex8 when the first pass wrote \bibdata to the .aux file and the bibliography may have
   * changed: no .bbl from an earlier compile, different citations than last time, or bibChanged.
   */
  bibtex: 'auto' | 'never';
  /** A .bib file changed since the state's compile (the extension compares their contents). */
  bibChanged?: boolean;
  /**
   * Auxiliary files from the previous compile of the same document (.aux, .bbl, .toc ...), written after the
   * project files, so a save usually needs a single pass (docs/DESIGN.md#engine-and-data, persistent aux state).
   */
  state?: ProjectFile[];
  /**
   * The user's own package files (the user's package folder; docs/DESIGN.md#engine-and-data), with texmf-relative paths
   * ("tex/latex/tensor/tensor.sty"). The worker writes them into a texmf tree of their own (TEXMFHOME), which TeX
   * searches first, before the data images and the bundle, without an ls-R file. They cross as change sets with
   * the project files.
   */
  texmfFiles?: ProjectFile[];
  /**
   * Data extension images to mount (the Extra Packages add-on): each one's `.data` file and
   * index on this computer, by the data set's id. The engine host reads each image once and mounts it whole in
   * every worker under /texmf-extra, searched after TEXMFHOME and before the bundle, so files a package loads
   * indirectly (.fd, .def, .cfg, .ldf) are found too.
   */
  dataImages?: DataImageRef[];
  /**
   * The keys (imageKey) of every data image installed now, needed by this job or not. The engine host forgets
   * any image it has read that is not in this list: an add-on that was removed or updated.
   */
  knownImages?: string[];
  /** TeX passes in all; 1 is the quick pass of docs/DESIGN.md#live-behaviour. */
  maxPasses: number;
  synctex: boolean;
  /** Fixtures only: -shell-escape instead of -no-shell-escape, to test the engine's stubs on their own. */
  forceShellEscape?: boolean;
  /**
   * Explicit tool runs instead of the recipe (each an argv without the program name), for builds such as
   * docstrip's .ins files (docs/DESIGN.md#engine-and-data) and for diagnostics. Never a shell: each is one callMain.
   */
  steps?: string[][];
  /** Extra files to return as text after the run (paths relative to the main file's folder, or absolute in MEMFS). */
  readBack?: string[];
  /**
   * Return every file the steps made in the project folder (except logs), as bytes: what a docstrip run of an
   * .ins file generates ("Add a package from a file", docs/DESIGN.md#engine-and-data).
   */
  returnNewFiles?: boolean;
  /**
   * What the engine host may prepare, after this job, for the next quick pass of the same document
   * (docs/DESIGN.md#live-behaviour). `early`: start that pass at once in a second standby worker, which runs the
   * preamble and waits at \begin{document} (the setting livemd2tex.nextPassEarly). `preamble`: keep a format of the
   * preamble (docs/DESIGN.md, "The preamble format"; the setting livemd2tex.preambleFormat). The extension sets a part
   * only in a trusted workspace, in live mode, for a quick pass, with its setting on (pipeline.ts, prepareNextFor);
   * the engine host ignores the field on any other pass and on a job with a fixture-only field (forceShellEscape,
   * steps, readBack, returnNewFiles).
   */
  prepareNext?: { early?: boolean; preamble?: boolean };
}

/**
 * Auxiliary files that carry over to the next compile of the same document (CompileJob.state): the worker collects
 * them after each compile, and the runner gives them to the next one.
 */
export const STATE_FILE = /\.(aux|bbl|toc|lof|lot|loa|out|nav|snm|vrb|idx|ind|bcf|thm)$/i;

/**
 * The state files the next compile of a document carries, by the runner's rule: the result's after a compile that
 * gave a PDF (`ok`), else the ones this compile carried. The runner (pipeline.ts, nextState) and the engine host
 * (an early run's expected job, core.ts) both use this one function.
 */
export function carriedState(previous: ProjectFile[] | undefined, result: Pick<CompileResult, 'ok' | 'state'>): ProjectFile[] {
  return result.ok ? result.state : (previous ?? []);
}

/**
 * In a change set (CompileJob.project), the user's package files travel with the project files under this
 * prefix, which no file name can hold; the engine host splits them out again.
 */
export const TEXMF_PREFIX = '\u0000texmf/';

/**
 * The one way a data image may store some of its files packed (its manifest's and index's "packed"): t1c, the Type 1
 * fonts decrypted (src/engine-host/engine/t1c.ts). A data set packed any other way is refused.
 */
export const PACKING_T1C = 't1c';

/** A data extension's image on this computer (see CompileJob.dataImages). */
export interface DataImageRef {
  id: string;
  /** The data set's version and its image's SHA-256 (from its manifest): with the id, the image's identity. */
  version: string;
  sha256: string;
  /** The image's `.data` file. */
  data: string;
  /** Its index: the JSON with the file list and chunk table ({ compressed, metadata }). */
  index: string;
}

/** An image's identity: an update of an add-on (a new version or new content) is a new image. */
export function imageKey(ref: Pick<DataImageRef, 'id' | 'version' | 'sha256'>): string {
  return `${ref.id}@${ref.version}#${ref.sha256}`;
}

/** The prebuilt formats inside the engine's file system, for explicit steps such as a docstrip run. */
export const ENGINE_FORMATS = {
  pdflatex: '/texlive/texmf-dist/texmf-var/web2c/pdftex/pdflatex.fmt',
  xelatex: '/texlive/texmf-dist/texmf-var/web2c/xetex/xelatex.fmt',
} as const;

export interface StepRecord {
  argv: string[];
  exitCode: number;
  ms: number;
  /** Size of the WebAssembly memory after the step. */
  heapBytes: number;
  /** The speed probe's counters (src/engine-host/engine/speedProbe.ts); absent unless the probe is built in and on. */
  probe?: Record<string, number>;
}

export interface CompileTimings {
  /** From the host's new Worker() to the worker's first line of code. */
  workerBootMs: number;
  /** Emscripten runtime and WebAssembly instance from the compiled module. */
  instantiateMs: number;
  /** Mounting the image's file list (LZ4, nothing decompressed yet) and writing the project files. */
  mountMs: number;
  /** The tool runs. */
  runMs: number;
  /** Host side, from the job's arrival to the result. */
  totalMs: number;
  /**
   * True when the job went to a standby worker that had already instantiated and mounted (the boot, instantiate
   * and mount times were then spent before the job arrived and are not in totalMs).
   */
  warm?: boolean;
}

export interface CompileResult {
  id: number;
  ok: boolean;
  error?: string;
  pdf: Uint8Array | null;
  synctex: Uint8Array | null;
  /** The .log of the last TeX pass. */
  log: string;
  blg: string | null;
  /** Auxiliary files to give the next compile of this document (see CompileJob.state). */
  state: ProjectFile[];
  /** TeX passes run, and whether bibtex8 ran. */
  passes: number;
  bibtexRan: boolean;
  /** The job's files that TeX opened (its -recorder list) or BibTeX read: what the extension watches. */
  readFiles?: string[];
  /** The last pass's log asks for another pass (labels, citations or outlines changed). */
  rerunRequested?: boolean;
  /** bibtex8 did not run (bibtex 'never', the quick pass) but the bibliography may have changed. */
  bibtexNeeded?: boolean;
  /** The files named in the job's readBack that exist, as text. */
  readBack?: Record<string, string>;
  /** With returnNewFiles: the files the steps made, project-relative. */
  newFiles?: ProjectFile[];
  /**
   * The TeX data is damaged (t1c): a packed font did not pass its check, or an image's packed list does not
   * match its manifest. The files concerned (image paths); `error` holds the plain message, and there is no PDF.
   */
  damaged?: string[];
  /** Everything the tools printed, step by step, and kpathsea's TEXMFLOG. */
  transcript: string;
  steps: StepRecord[];
  timings: CompileTimings;
  /** The worker thread's own stub record (null when no stub is loaded, as in production). */
  stubs: StubReport | null;
  /** The speed probe's figures for the worker's own phases, ms (speedProbe.ts); absent unless it is built in and on. */
  probe?: Record<string, number>;
  /**
   * What happened to the early run (CompileJob.prepareNext) when this job came: absent when there was none and the
   * job did not ask for one.
   */
  early?: EarlyOutcome;
  /** This quick pass ran on a stored preamble format: merge these into the log's problems and readFiles. */
  preamble?: PreambleUse;
  /**
   * A pass on a stored format was thrown away and the job ran again normally (this result is the normal pass's):
   * why. The format is then marked "not cacheable" unless the normal pass showed the same problem.
   */
  preambleFallback?: string;
  /** Between the worker and the engine host only: what a preamble dump made (worker.ts, preambleDump). */
  dump?: PreambleDump;
}

/** A job and the early run of its document (docs/DESIGN.md#live-behaviour). */
export interface EarlyOutcome {
  /** The job ran in the early run, which had already read the preamble (else in the standby worker). */
  used: boolean;
  /** Why it did not (`used` false): the first difference the match found, or what the early run was doing. */
  reason?: string;
  /** How long ago the early run had started when the job came, ms. */
  ageMs?: number;
  /** `used`: from the job's arrival to the wake, ms: 0 when the run was waiting, more when it was still in the preamble. */
  joinMs?: number;
  /** `used`: from the early run's start to the wait, ms. */
  reachMs?: number;
  /** Not used: the time spent ending the early run before the job went to the standby worker, ms. */
  discardMs?: number;
  /**
   * Not used: what the early run had spent, which is lost. Its TeX time until the wait or until it was ended, ms, and
   * the worker thread's CPU time until the wait (the speed probe's only; absent without it or before the wait).
   */
  discardedTexMs?: number;
  discardedCpuMs?: number;
}

/** A compile that produced nothing: `error` says why (the engine host and its worker both answer with it). */
export function failedResult(id: number, error: string, stubs: StubReport | null = null): CompileResult {
  return {
    id,
    ok: false,
    error,
    pdf: null,
    synctex: null,
    log: '',
    blg: null,
    transcript: '',
    steps: [],
    state: [],
    passes: 0,
    bibtexRan: false,
    timings: { workerBootMs: 0, instantiateMs: 0, mountMs: 0, runMs: 0, totalMs: 0 },
    stubs,
  };
}

export interface EngineAssetPaths {
  /** The engine's JavaScript glue (engine.js, Emscripten's own output). */
  glue: string;
  /** The engine (engine.wasm). */
  wasm: string;
  /** The core data image (.data) and its index (.index.json, Emscripten's file_packager metadata as JSON). */
  data: string;
  index: string;
  /** Our texmf.cnf override (engine/texmf-override.cnf). */
  cnfOverride: string;
  /**
   * Variables set over the engine's environment in every compile worker, for a tool that compares runs or a test:
   * only LIVEMD2TEX_FONT_LIST_CHECK and the fixed dates (ENV_OVERRIDES, src/engine-host/engine/layout.ts), never
   * shell escape; the engine host refuses any other. The extension sets none.
   */
  env?: Record<string, string>;
}

export interface EngineInitInfo {
  compileMs: number;
  readImageMs: number;
  metadataMs: number;
  imageBytes: number;
  files: number;
}

/**
 * One compile as the engine host saw it (the speed probe's record, measuring build only): when the job arrived and
 * when it ended or was cancelled (ms since the epoch), the standby worker's state at its arrival, whether it started
 * the next standby early, and which order the host used. The measuring tools derive the sequence of a session from
 * these.
 */
export interface HostCompileRecord {
  jobId: number;
  main: string;
  project: string | null;
  arrivedAt: number;
  endedAt: number;
  cancelled: boolean;
  warm: boolean | null;
  waitForPrepareMs: number | null;
  standbyAtArrival: 'none' | 'preparing' | 'ready';
  standbyEarly: boolean;
  order: 'start' | 'settle';
}

export interface EngineMemory {
  rss: number;
  /** Peak resident set size of the engine-host process so far (bytes). */
  maxRss: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  /** Measuring build only: whether the standby worker is not there, still preparing, or ready for a job. */
  standby?: 'none' | 'preparing' | 'ready';
  /** Measuring build only: the compiles the host has seen, oldest first. */
  compiles?: HostCompileRecord[];
  /** The engine host's CPU time so far, all its threads (ms); absent from an older engine host. */
  cpuMs?: number;
  /** The engine host's process id (the speed tools read its private bytes on Windows). */
  pid?: number;
  /** The early run that is waiting for the next quick pass, if any (docs/DESIGN.md#live-behaviour). */
  early?: EarlyStatus | null;
}

/** An early run, as the engine host reports it: what it is doing, and since when. */
export interface EarlyStatus {
  /** starting: the worker prepares; preamble: TeX runs the preamble; waiting: at \begin{document}. */
  state: 'starting' | 'preamble' | 'waiting';
  /** Since the early run started, ms. */
  ageMs: number;
  /** From its start to the wait, ms, once it waits. */
  reachMs?: number;
}

// ---- The preamble format (docs/DESIGN.md, "The preamble format") ----------------------------------------------------

/**
 * A quick pass that ran on a stored preamble format (CompileResult.preamble): what its log and file list lack, kept
 * with the format from the run that made it. The extension merges both into the pass's own (pipeline.ts).
 */
export interface PreambleUse {
  /** The log of the run that made the format: the preamble's own messages, for the Problems panel. */
  log: string;
  /** The project files that the preamble read (that run's -recorder list), for the files the extension watches. */
  readFiles: string[];
}

/** What a preamble dump made (worker.ts): never sent to the extension. */
export interface PreambleDump {
  /** The format, gunzipped; null when there is none (reason says why). */
  format: Uint8Array | null;
  reason: string | null;
  /** The dump-time check's line ("stacks 0; forms 0; ..."), or null when the run never reached it. */
  check: string | null;
  /** The dump's log, kept with the format for the Problems panel (PreambleUse.log). */
  log: string;
  /** Project and state files the dump read (PreambleUse.readFiles), and the user's package files it read. */
  readFiles: string[];
  texmfRead: string[];
}

/** The engine host's preamble formats, for the tests and the benchmark (engineProtocol.ts, 'preamble'). */
export interface PreambleStatus {
  /** The stored formats, the most recently used last. */
  formats: { key: string; document: string; bytes: number; inputs: number; day: string }[];
  /** Their bytes together, and the most the host keeps (PREAMBLE_CAP_BYTES). */
  bytes: number;
  capBytes: number;
  /** A check is running now, or waits to start (after a cancelled one, it starts only after a quiet time). */
  checking: boolean;
  waiting: boolean;
  /** Preamble keys this session will not try again, with the reason (until a file the preamble read changes). */
  notCacheable: { key: string; reason: string }[];
  /** The last checks (at most 20), oldest first, and how many checks ended since the engine host started. */
  checks: PreambleCheckRecord[];
  checksRun: number;
  /** Per key, the checks started, cancelled, refused and stored since the engine host started. */
  counts: { key: string; started: number; cancelled: number; refused: number; stored: number }[];
  /** The engine host's CPU while checks ran, all checks together, cancelled ones included, ms. */
  checkProcessCpuMs: number;
}

export interface PreambleCheckRecord {
  key: string;
  document: string;
  /** stored: the format passed the check; refused: it did not (reason); cancelled: a compile came first. */
  outcome: 'stored' | 'refused' | 'cancelled';
  reason?: string;
  /** The dump-time check's own line from the run that made the format ("stacks 0; objects 3; ..."). */
  dumpCheck?: string;
  /** Wall time of the check (up to three runs). */
  ms: number;
  /** The worker threads' CPU of the runs that ended, when the speed probe reports it. */
  cpuMs?: number;
  /**
   * The engine host process's CPU while the check ran (process.cpuUsage), cancelled checks too: it includes the
   * host's other threads in that time (a spare worker that starts), so it is an upper bound.
   */
  processCpuMs: number;
}
