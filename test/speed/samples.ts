// The shape of the speed benchmark's result files and the pairing of their samples (docs/DEVELOPING.md, "Measuring
// speed"). It imports nothing from the engine host or the extension, so compare.ts, which reads these files, does
// not change when the engine's files are renamed. bench.ts writes the files.

/**
 * follow: a quick pass that comes at once after an untimed quick pass of the same document in the same host, which is
 * cancelled after --follow-cancel ms if still running: a compile right after another, or after a cancel, whose wait
 * for a worker the earlier standby start removes (bench.ts).
 * alternate: a quick pass of the document right after a quick pass of another one (bench.ts): with early runs on, the
 * other document's early run is ended by this pass (the realistic throw-away).
 */
export type Mode = 'warmup' | 'cold' | 'quick' | 'save' | 'fresh' | 'follow' | 'alternate';

export interface Sample {
  doc: string;
  mode: Mode;
  rep: number;
  /** Paired runs: 'A' or 'B'. */
  variant?: 'A' | 'B';
  /** Which try of its pair (or single compile) this is: 0, then 1 after a busy try was set aside, and so on. */
  attempt?: number;
  /** Set aside: the machine was busier than --max-busy, or lower on memory than --min-free-mb; the unit ran again. */
  discarded?: boolean;
  /** Kept although the machine was busy (every try was busy). */
  noisy?: boolean;
  /** Markdown to LaTeX (Markdown documents only). */
  convertMs: number | null;
  /** prepareCompile: collect the project, scan references, choose the engine (conversion excluded). */
  collectMs: number;
  /** engine.compile() as the extension host sees it: IPC both ways, the engine host, the worker. */
  serviceMs: number;
  hostTotalMs: number;
  ipcMs: number;
  engineStartMs: number;
  /** The job's wait for its worker: the engine host's total minus the programs, the restores and the worker's own work. */
  hiddenWaitMs: number;
  /** This job's worker's start, whether or not the job waited for it: instantiate and mount, ms. */
  prepInstantiateMs: number;
  prepMountMs: number;
  /**
   * The start's parts (fix 1i; absent before it): the thread's boot (new Worker() to the worker's first line), the
   * image and font-list mount, and the header copy (prepMountMs is the last two together, with the probe's install).
   */
  workerBootMs?: number;
  prepMountFilesMs?: number;
  prepHeaderCopyMs?: number;
  /**
   * The witness (fix 1m): whether this compile started the next standby early, which order the host used, and the
   * state of its standby when the job arrived. A compile run in an early run says "no early standby". Absent in older result files; the queue treats a missing one as a tool fault.
   */
  standbyEarly?: boolean;
  standbyOrder?: 'start' | 'settle';
  standbyAtArrival?: 'none' | 'preparing' | 'ready';
  /**
   * The cancelled preamble check's worker (probe fields; absent when the compile cancelled no check): that it was
   * cancelled, how long by the result, whether it had stopped by the result, how long its stop took after the cancel
   * (only when the stop unwound its run), whether its step had ended by itself first, whether it was terminated at the
   * bound, and the previous check's exit time after its release, ms.
   */
  checkCancelled?: boolean;
  checkCancelledMs?: number;
  checkStoppedAtResult?: boolean;
  checkStopAckMs?: number;
  checkStepEnded?: boolean;
  checkStopFellBack?: boolean;
  prevCheckExitMs?: number;
  /** Fix 1h: the wait for a ready standby before this timed compile (outside its timing), ms. */
  standbyWaitMs?: number;
  /**
   * An XeLaTeX job's time from the last TeX pass's end to the PDF in hand, in its parts (fix 1l; absent for pdfLaTeX
   * and before the fix): the restore before xdvipdfmx, its start-up to its first open of the .xdv, its run and its
   * CPU, the restore after it, the read of the PDF.
   */
  afterTex?: AfterTex;
  mountProjectMs: number;
  /** The programs, per program: total ms and number of runs. */
  tools: Record<string, { ms: number; runs: number }>;
  callMainMs: number;
  /** The worker thread's CPU time in the programs (null in the file when the worker had no probe). */
  callMainCpuMs: number | null;
  /** The worker thread's CPU time for the whole job (null in the file when the worker had no probe). */
  jobCpuMs: number | null;
  /** The memory restore, all programs; null when a program's probe record lacks it (stepTotals). */
  restoreMs: number | null;
  lz4DecodeMs: number;
  lz4ReadMs: number;
  lz4Bytes: number;
  lz4Chunks: number;
  fsMs: number;
  lookups: number;
  lookupMisses: number;
  opens: number;
  openMisses: number;
  t1cFiles: number;
  t1cMs: number;
  resultMs: number;
  passes: number;
  heapMB: number;
  pdfBytes: number;
  pages: number | null;
  errors: number;
  /** The final pass's log: its first line that asks for a rerun or names an undefined reference or citation, else null. */
  unresolved?: string | null;
  /** The final pass's log: the characters reported missing from a font other than nullfont, as code points ("U+2081"). */
  missingChars?: string[];
  /** Hashes (SHA-256, first 16 hex digits) of the PDF, the .aux, the problems list and the SyncTeX text. */
  pdfSha: string | null;
  /**
   * Whether our PDF ends as a complete file does (pdfTailOk: `%%EOF` last, `startxref` just before it). Absent in a
   * sample with no PDF and in result files made before the check existed; false is a fault of the engine's output.
   */
  pdfTail?: boolean;
  auxSha: string | null;
  problemsSha: string;
  synctexSha: string | null;
  /**
   * The preamble format's output rule (compare.ts, samePreambleOutputs; filled by the benchmark when it records
   * them): the SyncTeX records of the project's own files keyed by path and line (synctexByPathAndLine), every state
   * file (.aux, .bbl, .toc ...: path and bytes), and the files read after the merge (pipeline.ts, mergedReadFiles).
   * The problems list (problemsSha) is the merged one already (pipeline.ts, diagnosticsFor).
   */
  synctexLinesSha?: string | null;
  stateSha?: string | null;
  readFilesSha?: string | null;
  /**
   * Whether the pass ran on a preamble format, and why a pass on one was thrown away (CompileResult.preamble and
   * preambleFallback; filled by the benchmark when it records them).
   */
  preambleUsed?: boolean | null;
  preambleFallback?: string | null;
  /** Machine-wide CPU use during the compile, and the machine's free memory before it. */
  cpuBusyPct: number;
  freeMemMB: number;
  /** With LIVEMD2TEX_SPEED_FILES=1 or all: the image files read, bytes each. */
  files?: Record<string, number>;
  /**
   * Clock times (milliseconds since the epoch, Date.now()): when the compile was sent to the engine service and when
   * its result came back. They tie a pair to an event or to a power reading, and give a flagged compile's end
   * (measuring-tool fix 1a). Absent in result files written before the fix.
   */
  startedAt?: number;
  endedAt?: number;
  /**
   * Follow mode: the untimed pass that came right before this one, in the same host: its clock times, how long it
   * ran, and whether it was cancelled after --follow-cancel ms (false: it ended on its own).
   */
  untimed?: UntimedPass;
  /**
   * With --prepare-next (early runs of the next quick pass, docs/DESIGN.md#live-behaviour): what happened to the
   * document's early run (CompileResult.early), the early run's CPU before the wake and its time to the wait (the
   * probe's earlyCpuMs, earlyReachMs; null when the job did not run in one), and how long the benchmark waited before
   * this compile for both hosts to be idle (no early run still in its preamble).
   */
  earlyUsed?: boolean;
  earlyReason?: string | null;
  earlyJoinMs?: number | null;
  earlyDiscardMs?: number | null;
  earlyCpuMs?: number | null;
  earlyReachMs?: number | null;
  /** The wake's own work: the check of the files TeX looked up and the writes of the changed ones (the probe's). */
  earlyWakeMs?: number | null;
  /** A thrown-away early run's TeX time until the wait or its end, and its thread's CPU at the wait (the probe's). */
  earlyDiscardedTexMs?: number | null;
  earlyDiscardedCpuMs?: number | null;
  idleWaitMs?: number;
  /** A shard's compile (ledger runs, shards.ts): the shard's id, set when shards are merged into one run. */
  shard?: string;
}

export interface AfterTex {
  restoreBeforeMs: number;
  startupMs: number;
  runMs: number;
  runCpuMs: number;
  restoreAfterMs: number;
  readPdfMs: number;
}

/** The untimed pass before a follow row's timed compile (fix 1a). */
export interface UntimedPass {
  startedAt: number;
  endedAt: number;
  ms: number;
  cancelled: boolean;
}

/** What a result file says about the run as a whole (bench.ts's `machine`). */
/** What a calling script saw at the start (LIVEMD2TEX_SPEED_START_LOAD). */
export interface ReportedLoad {
  wslLoad?: number;
  windowsCpuPct?: number;
  power?: string;
}

/** The build a run measured (fix 1b): the commit, whether the tree had changes, and the two host bundles by hash. */
export interface BuildRecord {
  /** `git rev-parse HEAD` of the repository, or null when git could not say. */
  commit: string | null;
  /** True when git reported a changed or untracked file (or could not say). */
  dirty: boolean;
  /** dist/engine-host.js and dist/engine-worker.js (SHA-256, first 16 hex digits); null for a missing bundle. */
  engineHostSha: string | null;
  engineWorkerSha: string | null;
}

export interface RunMachine {
  runtime: { node: string; v8: string; electron: string | null };
  hostArgs: string[];
  env: Record<string, string>;
  /**
   * A's image and engine folder by name; the image by the hash of its index file, and the engine by the hash of its
   * files (glue, WebAssembly, texmf-override.cnf).
   */
  data?: string;
  dataSha?: string;
  engine?: string;
  engineSha?: string;
  /** The variables both hosts set over the engine's environment (the fixed dates); absent in older result files. */
  engineEnv?: Record<string, string>;
  ab: string | null;
  /** The two-host modes: B's extra flags (an empty list for --ab-host none), B's image, B's environment. */
  abHost: string[] | null;
  abData: string | null;
  abDataSha?: string | null;
  abEnv?: Record<string, string>;
  /** B's engine folder (by name) and its files by hash. */
  abEngine?: string | null;
  abEngineSha?: string | null;
  /** The pause between compiles (--pause), ms. */
  pauseMs?: number;
  /** Two hosts: both restart every this many pairs within a row, in alternating order. */
  restartEvery?: number;
  /** The load when the run started: machine CPU over two seconds, free memory, and what the calling script saw. */
  start?: { cpuPct: number; freeMemMB: number; reported?: ReportedLoad };
  /**
   * The benchmark's own power watcher (Windows): one reading at the start, one about every 30 s, one at the end.
   * Absent on another system, and in result files written before the watcher existed.
   */
  power?: { readings: PowerReading[]; noWatcher?: string };
  /** The system the run ran on ("win32 10.0.26300"): on Windows the power watcher always runs. */
  platform?: string;
  /** The build the run measured; absent in result files written before fix 1b. compare.js refuses a calibration of another build. */
  build?: BuildRecord;
  /**
   * The step of the CPU timer, ms: the smallest change this machine's CPU-time clock shows (about 15.6 on Windows).
   * A job-CPU difference under about two steps is not a measurement.
   */
  cpuTimerStepMs?: number;
  /** The preamble format's untimed passes ran on both sides (bench --preamble-passes; absent: no). */
  preamblePasses?: boolean;
  /**
   * The Windows power plan and the CPU clock when the run started and ended (null off Windows): shards pool as a
   * calibration only when the plan and the CPU's top speed match (shards.ts).
   */
  powerMode?: PowerMode;
  powerModeEnd?: PowerMode;
}

/** The active power plan's name and the CPU's current and top clock, MHz. */
export interface PowerMode {
  plan: string | null;
  currentMHz: number | null;
  maxMHz: number | null;
}

/** One reading of Windows' battery status: 2 is mains; null means the machine reports no battery. */
export interface PowerReading {
  at: string;
  status: number | null;
}

/** Two hosts: one restart of both, before a pair (`beforeRep`) of a row; the host started first comes first. */
export interface HostRestart {
  doc: string;
  mode: string;
  beforeRep: number;
  order: ('A' | 'B')[];
  ms: number[];
}

export interface Run {
  label: string;
  /** When the run started and finished (ISO times), which bound its power readings. */
  started?: string;
  finished?: string;
  machine: RunMachine;
  samples: Sample[];
  hostStarts: { ms: number }[];
  hostRestarts?: HostRestart[];
  /** The engine host's memory answer after each document's rows (bench.ts), per side; maxRss is the host's peak resident set, bytes. */
  memory?: Record<string, { A?: { maxRss?: number } | null; B?: { maxRss?: number } | null }>;
  /**
   * A run of the preamble format (B with its switch): each document's check, made before the timed pairs (time, the
   * worker CPU when the probe reports it, the engine host's CPU while it ran), for the break-even line.
   */
  preambleChecks?: Record<string, { ms: number; cpuMs: number | null; processCpuMs: number; dumpCheck?: string | null; bytes?: number; stored?: boolean; reason?: string }>;
  /** Documents whose rows the benchmark could not run, and why (the run's file is still written). */
  failedRows?: { doc: string; error: string }[];
  /**
   * bench --preamble-passes, per document: the untimed passes made (before the quick pairs, before the cold and save
   * compiles), and the engine host's preamble checks after its rows, in all so far.
   */
  preamblePassesRun?: Record<string, { priming: number; guard: number }>;
  preambleCounts?: Record<string, { started: number; cancelled: number; refused: number; stored: number }>;
  /**
   * A run made of shards (shards.ts mergeShards or recover): the shard ids, and which blocks each holds. compare.ts
   * then leaves the checks that need one run's clock (the power gap, the epoch) to the per-shard checks, and groups a
   * one-host row's pairs by shard (each shard starts its host again).
   */
  merged?: { shards: string[] };
  /** The shard that wrote this file, and the blocks it was asked for (bench --shard, --blocks). */
  shard?: { id: string; blocks: [number, number] | null; stopped?: string };
}

export interface Pair {
  doc: string;
  mode: string;
  rep: number;
  a: Sample;
  b: Sample;
}

/** The samples a table or a rule uses: not the first compiles, not the set-aside tries. */
/** A program step as the worker reports it: the program first in argv, its time, and the probe's record if any. */
export interface StepLike {
  argv: string[];
  ms: number;
  probe?: Record<string, number>;
}

/** The probe's per-program counters that a sample adds up. */
const STEP_SUMS = ['lz4DecodeMs', 'lz4Ms', 'lz4Bytes', 'lz4Chunks', 'fsMs', 'lookups', 'lookupMisses', 'opens', 'openMisses', 't1cFiles', 't1cMs'] as const;

export interface StepTotals {
  /** Per program: total ms and number of runs. */
  tools: Record<string, { ms: number; runs: number }>;
  callMainMs: number;
  /** null when any program's CPU time is missing (a worker without the probe): never a number that looks like a gain. */
  callMainCpuMs: number | null;
  /**
   * The memory restore over all programs; null when the job ran no program or any program's record lacks it, so the
   * timer of compare.js --removes-work never reads "not measured" as 0 ms.
   */
  restoreMs: number | null;
  sums: Record<(typeof STEP_SUMS)[number], number>;
}

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Adds up a job's program steps for a sample (bench.ts). */
export function stepTotals(steps: StepLike[]): StepTotals {
  const tools: Record<string, { ms: number; runs: number }> = {};
  let callMainMs = 0;
  let callMainCpuMs: number | null = 0;
  let restoreMs: number | null = steps.length > 0 ? 0 : null;
  const sums = Object.fromEntries(STEP_SUMS.map((k) => [k, 0])) as StepTotals['sums'];
  for (const s of steps) {
    const t = (tools[s.argv[0]] ??= { ms: 0, runs: 0 });
    t.ms += s.ms;
    t.runs++;
    callMainMs += s.probe?.callMainMs ?? s.ms;
    const cpu = s.probe?.callMainCpuMs;
    callMainCpuMs = callMainCpuMs !== null && isNumber(cpu) ? callMainCpuMs + cpu : null;
    const restore = s.probe?.restoreMs;
    restoreMs = restoreMs !== null && isNumber(restore) ? restoreMs + restore : null;
    for (const k of STEP_SUMS) {
      sums[k] += s.probe?.[k] ?? 0;
    }
  }
  return { tools, callMainMs, callMainCpuMs, restoreMs, sums };
}

export const kept = (samples: Sample[]): Sample[] => samples.filter((s) => s.mode !== 'warmup' && !s.discarded);

/** The pairs of a paired run. Set-aside tries are left out unless `setAside` is true, which pairs only those. */
export function pairsOf(samples: Sample[], setAside = false): Pair[] {
  const usable = samples.filter((s) => s.mode !== 'warmup' && s.variant && Boolean(s.discarded) === setAside);
  const out: Pair[] = [];
  for (const a of usable.filter((s) => s.variant === 'A')) {
    const b = usable.find((s) => s.variant === 'B' && s.doc === a.doc && s.mode === a.mode && s.rep === a.rep && (s.attempt ?? 0) === (a.attempt ?? 0));
    if (b) {
      out.push({ doc: a.doc, mode: a.mode, rep: a.rep, a, b });
    }
  }
  return out;
}

/** Whether a pair's outputs agree: the PDF, the .aux, the problems list and the SyncTeX text. */
export const sameOutputs = (p: Pair): boolean =>
  p.a.pdfSha === p.b.pdfSha && p.a.auxSha === p.b.auxSha && p.a.problemsSha === p.b.problemsSha && p.a.synctexSha === p.b.synctexSha;

/**
 * The output rule for a pass on a preamble format: the PDF, the .aux and every other state file byte-identical; the
 * problems list equal after the merge; the SyncTeX records of the project's own files equal by path and line (a pass
 * on a format opens fewer files, so the SyncTeX bytes differ by design); the files read equal after the merge. A
 * value missing on either side is a difference, never a match.
 */
export const samePreambleOutputs = (p: Pair): boolean => {
  const both = (k: 'pdfSha' | 'auxSha' | 'stateSha' | 'synctexLinesSha' | 'readFilesSha') => {
    const a = p.a[k];
    const b = p.b[k];
    return typeof a === 'string' && a === b;
  };
  return both('pdfSha') && both('stateSha') && both('synctexLinesSha') && both('readFilesSha') && p.a.auxSha === p.b.auxSha && p.a.problemsSha === p.b.problemsSha;
};

/**
 * The SyncTeX records of a project's own files, keyed by path and line (the preamble format's comparison). Input
 * lines name each file TeX opened, numbered in the order it opened them; a pass on a preamble format opens fewer
 * files, so the same record can carry another number. Each record's number is replaced by its file's path relative
 * to the project root, records of files outside the project (the TeX data) are dropped, and so are the byte offsets
 * of the Content, Count and Postamble lines, which follow the dropped Input lines (the Magnification, Unit and offset
 * lines stay: both passes write the same ones). `root` is the project's folder in the
 * engine ("/project"); `cwd` the main file's folder there, for relative Input names.
 */
export function synctexByPathAndLine(text: string, root = '/project', cwd = root): string[] {
  const files = new Map<string, string | null>();
  const out: string[] = [];
  const norm = (name: string): string | null => {
    const abs = posixNormalize(name.startsWith('/') ? name : `${cwd}/${name}`);
    return abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : null;
  };
  for (const line of text.split('\n')) {
    const input = /^Input:(\d+):(.*)$/.exec(line);
    if (input) {
      files.set(input[1], norm(input[2]));
      continue;
    }
    if (/^(Content|Count|Postamble|Post scriptum|Output|SyncTeX Version|Preamble):|^!\d*$/.test(line)) {
      continue;
    }
    const rec = /^([^\d\s:]?)(\d+),(-?\d+)(.*)$/.exec(line);
    if (rec) {
      const path = files.get(rec[2]);
      if (path) {
        out.push(`${rec[1]}${path},${rec[3]}${rec[4]}`);
      }
      continue;
    }
    out.push(line);
  }
  return out;
}

function posixNormalize(p: string): string {
  const parts: string[] = [];
  for (const part of p.split('/')) {
    if (part === '..') {
      parts.pop();
    } else if (part !== '.' && part !== '') {
      parts.push(part);
    }
  }
  return `/${parts.join('/')}`;
}

/**
 * Whether a PDF ends as a complete file does: after trailing white space the last bytes are `%%EOF`, and `startxref`
 * stands in the 1024 bytes before them (the place a reader looks for it). Our samples record it as `pdfTail`.
 */
export function pdfTailOk(pdf: Uint8Array): boolean {
  let end = pdf.length;
  while (end > 0 && (pdf[end - 1] === 0x0a || pdf[end - 1] === 0x0d || pdf[end - 1] === 0x20 || pdf[end - 1] === 0x09 || pdf[end - 1] === 0x0c || pdf[end - 1] === 0x00)) {
    end--;
  }
  const eof = '%%EOF';
  if (end < eof.length || String.fromCharCode(...pdf.subarray(end - eof.length, end)) !== eof) {
    return false;
  }
  const window = pdf.subarray(Math.max(0, end - eof.length - 1024), end - eof.length);
  return new TextDecoder('latin1').decode(window).includes('startxref');
}

/** A pair whose samples record a PDF without a proper end: the text for the report, else null (a missing field is no finding). */
export function pdfTailProblem(p: Pair): string | null {
  const bad = (['A', 'B'] as const).filter((side) => (side === 'A' ? p.a : p.b).pdfTail === false);
  return bad.length > 0 ? `the PDF has no %%EOF or startxref at its end on side ${bad.join(' and ')}` : null;
}

/**
 * Whether a pair's B is broken whatever the outputs may otherwise do (an engine or data change): no PDF on either
 * side, another page count, or more error lines than A.
 */
export function brokenB(p: Pair): string | null {
  if (!p.a.pdfSha || !p.b.pdfSha) {
    return `no PDF on side ${p.a.pdfSha ? 'B' : 'A'}`;
  }
  const tail = pdfTailProblem(p);
  if (tail) {
    return tail;
  }
  if (p.a.pages !== p.b.pages) {
    return `pages ${p.a.pages} -> ${p.b.pages}`;
  }
  if (p.b.errors > p.a.errors) {
    return `errors ${p.a.errors} -> ${p.b.errors}`;
  }
  return null;
}
