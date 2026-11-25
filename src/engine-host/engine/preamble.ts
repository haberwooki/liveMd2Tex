// The engine host's preamble formats (docs/DESIGN.md, "The preamble format"): the store, the key, the check that a
// new format must pass before any pass uses it, and the rule for a pass on a format whose log shows a problem the
// check did not see. core.ts calls it; the worker makes and uses the formats (worker.ts).
//
// - When: only after a quick pdfLaTeX pass that carried prepareNext.preamble (pipeline.ts sets it for a trusted
//   workspace, live mode and the setting on), never for a job with forceShellEscape, steps, readBack or
//   returnNewFiles, and never for a job that also carries prepareNext.early: where the next pass is started early,
//   that run reads the whole preamble itself, and this format does not act. Full passes (first compiles, saves,
//   reruns, commands) never use a format.
// - The check: after two such passes in a row with the same key, the host runs three jobs, each on a worker of its
//   own while no compile runs: the dump on the real clock (no fixed date: the format then holds what a user's pass
//   would see that day), then a normal quick pass and a quick pass on the new format, both at a fixed date that
//   differs from the dump's day (CHECK_PASS_EPOCH). The format is stored only if the two passes give the same PDF
//   bytes and the same state files, and the pass on the format logs no problem the normal pass lacks. So a date the
//   preamble stores is caught when the check's own pass shows it. Any compile cancels the check; after a cancelled
//   check the next one starts only after a quiet time as long as that check had run (at least 1 s).
// - The key: the project, the calendar day of the dump (a pass on another day finds no format, so a stored date is
//   never older than that day; when the passes see another day than the real one, a fixed date in the engine's
//   environment, the check refuses before it runs), the main file's bytes up to its \begin{document} line, its
//   path and job name, and the two texts the early run of the next pass is matched by (nextPass.ts): runFields (the
//   job fields that change TeX's run, the data images in mount order and the installed ones, the environment
//   override, the engine load) and pathList (the sorted paths of every project file, every carried state file and
//   every file of the user's package folder: a file that \IfFileExists looks for and does not find leaves no trace
//   in the -recorder list). On use, every project, package and state file that the dump read must still have the bytes it
//   had (SHA-256); images that \pdfximage opens are among them, since pdfTeX's recorder lists them (writeimg.c 309).
//   A format whose preamble reads a state file that the passes rewrite is marked "not cacheable". A new engine or
//   data set means a new EngineCore, so a new store.
// - The store: memory only, never on disk, at most PREAMBLE_CAP_BYTES together; the format used longest ago leaves
//   first. A project dropped (dropProject) loses its formats, its marks and its running check; so does everything
//   when the engine host re-inits or stops (the extension stops it after its idle minutes).
// - A pass on a format whose result has no PDF, or whose log has a problem (preambleFormat.ts, problemList: an error,
//   a pdfTeX warning or a colour-stack message, by its text and place) that the format has not accepted, is thrown
//   away and the job runs again normally. The format is then marked "not cacheable", unless the normal pass shows
//   each such problem too (the user's own error): the format then accepts them.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { CompileJob, CompileResult, PreambleCheckRecord, PreambleStatus, ProjectFile } from '../../shared/engineJobs';
import { notPlainQuickPass, pathList, runFields } from './nextPass';
import { preamblePrefix, problemList, problemsMissing } from './preambleFormat';
import type { WorkerJob } from './worker';

/** The most bytes of stored formats (a format is 11 to 16 MB, measured: four or five fit). */
export const PREAMBLE_CAP_BYTES = 64 * 1024 * 1024;
/** The check's fixed dates for its two passes (SOURCE_DATE_EPOCH, FORCE_SOURCE_DATE): the second when the first's day is today. */
export const CHECK_PASS_EPOCH = '1700000000';
export const CHECK_DUMP_EPOCH = '1600000000';
const MAX_RECORDS = 20;
/** The least quiet time before a check starts again after a cancelled one, ms. */
export const MIN_BACKOFF_MS = 1000;

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
/** Each file's hash, by its buffer: the host keeps a file's buffer until the file changes (core.ts, withProjectFiles). */
const hashes = new WeakMap<Uint8Array, string>();
const hashOf = (data: Uint8Array): string => {
  let h = hashes.get(data);
  if (h === undefined) {
    h = sha256(data);
    hashes.set(data, h);
  }
  return h;
};

/** A calendar day, YYYY-MM-DD. */
const dayOf = (d: Date, utc: boolean): string =>
  utc ? d.toISOString().slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * The calendar day TeX sees in a run with `env` over the engine's environment (web2c's get_date_and_time,
 * texmfmp.c 2477-2510): with FORCE_SOURCE_DATE=1, the UTC day of SOURCE_DATE_EPOCH (of now, without it); with any
 * other value or none, today's local day.
 */
export function texDay(env: Record<string, string> | undefined, now = new Date()): string {
  if (env?.FORCE_SOURCE_DATE !== '1') {
    return dayOf(now, false);
  }
  const epoch = env.SOURCE_DATE_EPOCH;
  return dayOf(epoch !== undefined ? new Date(Number(epoch) * 1000) : now, true);
}

/** The check's environment for its two passes: a fixed date whose day differs from the dump's. */
export function checkPassEnv(dumpDay: string): Record<string, string> {
  const epoch = texDay({ SOURCE_DATE_EPOCH: CHECK_PASS_EPOCH, FORCE_SOURCE_DATE: '1' }) === dumpDay ? CHECK_DUMP_EPOCH : CHECK_PASS_EPOCH;
  return { SOURCE_DATE_EPOCH: epoch, FORCE_SOURCE_DATE: '1' };
}

/**
 * Whether a job may use a format, or count toward a check (see the header): a plain quick pass, by the rule the early
 * run shares (nextPass.ts, notPlainQuickPass).
 */
export function preambleEligible(job: CompileJob): boolean {
  return job.prepareNext?.preamble === true && job.prepareNext.early !== true && job.engine === 'pdflatex' && notPlainQuickPass(job) === null;
}

/**
 * The worker CPU a check's job used, ms. A pass's job CPU is in its `probe.jobCpuMs`. The dump's result carries no
 * `probe` record (the worker returns from the dump branch before it builds one), but its step record holds the
 * program's CPU (`probe.callMainCpuMs`), so the dump counts that: without it the check's CPU came out too low and
 * the pay-back too short. 0 when the worker had no probe.
 */
export function checkCpuMs(result: Pick<CompileResult, 'probe' | 'steps'>): number {
  const job = result.probe?.jobCpuMs;
  if (typeof job === 'number' && Number.isFinite(job)) {
    return job;
  }
  return result.steps.reduce((n, step) => n + (typeof step.probe?.callMainCpuMs === 'number' ? step.probe.callMainCpuMs : 0), 0);
}

/** The run's own fields, as the early run's match reads them (nextPass.ts, runFields), for this host's engine load. */
export type RunFieldsOf = (job: CompileJob) => string;

/** The document a job is for: its project and main file. */
export const documentOf = (job: CompileJob): string => `${job.project?.key ?? ''}\u0000${job.main}`;

/**
 * A job's preamble key for a format dumped on `day` (see the header), with `fields` its runFields text, or why it
 * can have no format.
 */
export function preambleKey(job: CompileJob, day: string, fields: string): { key: string } | { refused: string } {
  const main = job.files.find((f) => f.path === job.main);
  if (!main) {
    return { refused: 'the main file is not among the job files' };
  }
  const mainName = posix.basename(job.main);
  const prefix = preamblePrefix(mainName, main.data);
  if ('refused' in prefix) {
    return prefix;
  }
  const key = sha256(
    JSON.stringify({
      v: 3,
      // The project, so that a format and a "not cacheable" mark belong to one project (dropProject drops them).
      project: job.project?.key ?? null,
      day,
      main: job.main,
      jobname: mainName.replace(/\.tex$/i, ''),
      prefix: sha256(prefix.prefix),
      fields,
      paths: pathList(job),
    }),
  );
  return { key };
}

/** The files a dump read, with their SHA-256 now (null for one the job no longer has): project:, state: and texmf: keys. */
function inputHashes(job: CompileJob, read: { project: string[]; texmf: string[] }): Map<string, string | null> {
  const find = (files: ProjectFile[] | undefined, path: string) => files?.find((f) => f.path === path)?.data;
  const out = new Map<string, string | null>();
  for (const path of read.project) {
    if (path === job.main) {
      continue;
    }
    const file = find(job.files, path);
    const state = file ? undefined : find(job.state, path);
    out.set(`${file || !state ? 'project' : 'state'}:${path}`, file ? hashOf(file) : state ? hashOf(state) : null);
  }
  for (const path of read.texmf) {
    const data = find(job.texmfFiles, path);
    out.set(`texmf:${path}`, data ? hashOf(data) : null);
  }
  return out;
}

/** Whether every stored input still has its bytes, and whether a state file is among those that changed. */
function compareInputs(job: CompileJob, stored: Map<string, string | null>): { same: boolean; stateChanged: boolean } {
  const lists = { project: [] as string[], texmf: [] as string[] };
  for (const k of stored.keys()) {
    (k.startsWith('texmf:') ? lists.texmf : lists.project).push(k.slice(k.indexOf(':') + 1));
  }
  const now = inputHashes(job, lists);
  let same = true;
  let stateChanged = false;
  for (const [k, v] of stored) {
    const path = k.slice(k.indexOf(':') + 1);
    const current = now.get(k) ?? now.get(`project:${path}`) ?? now.get(`state:${path}`) ?? null;
    if (v === null || current !== v) {
      same = false;
      stateChanged ||= k.startsWith('state:');
    }
  }
  return { same, stateChanged };
}

/** A stored format. */
export interface PreambleEntry {
  key: string;
  document: string;
  project: string | null;
  /** The calendar day of the dump (part of the key). */
  day: string;
  /** The raw format, shared with every worker that uses it (never copied). */
  format: SharedArrayBuffer;
  /** SHA-256 of every project, package and state file the dump read (the main file is in the key). */
  inputs: Map<string, string | null>;
  log: string;
  readFiles: string[];
  /** The problems a pass on this format may show without being thrown away, counted (problemList). */
  problems: Map<string, number>;
}

/** How the check runs one job: on the real clock (the dump) or at a fixed date (its passes). */
export type CheckClock = { realClock: true } | { env: Record<string, string> };
/** Runs one message on a worker of its own (core.ts gives this). */
export type RunOwn = (message: WorkerJob, clock: CheckClock) => { result: Promise<CompileResult>; cancel(): void };

interface Mark {
  reason: string;
  project: string | null;
  /** The inputs the mark holds for; null: until the key changes. */
  inputs: Map<string, string | null> | null;
}

/** The most keys whose counts or back-off are kept: the keys stored first leave first, however recently they were used (a long session that edits the preamble makes new keys). */
const MAX_KEPT_KEYS = 256;

function capEntries(map: Map<string, unknown>): void {
  while (map.size > MAX_KEPT_KEYS) {
    const oldest = map.keys().next();
    if (oldest.done) {
      return;
    }
    map.delete(oldest.value);
  }
}

export class PreambleFormats {
  private readonly formats = new Map<string, PreambleEntry>();
  private readonly lastKey = new Map<string, string>();
  private readonly notCacheable = new Map<string, Mark>();
  private readonly records: PreambleCheckRecord[] = [];
  private readonly counts = new Map<string, { started: number; cancelled: number; refused: number; stored: number }>();
  /** After a cancelled check of a key: how long the next one waits, ms. */
  private readonly backoff = new Map<string, number>();
  private checksRun = 0;
  private checkProcessCpuMs = 0;
  private disposed = false;
  private check: { key: string; project: string | null; cancel(): void; done: Promise<void> } | null = null;
  private waiting: { project: string | null; release(): void } | null = null;

  constructor(
    /** The day TeX sees in a quick pass of this engine host (texDay of its environment). */
    private readonly passDay: () => string = () => texDay(undefined),
    private readonly capBytes = PREAMBLE_CAP_BYTES,
    /** The run's fields (core.ts gives runFields with its engine's environment and load). */
    private readonly fieldsOf: RunFieldsOf = (job) => runFields(job, undefined, 0),
  ) {}

  /** The stored format a job may run on now, or null. A format whose preamble reads a state file that changed is marked. */
  lookup(job: CompileJob): PreambleEntry | null {
    if (!preambleEligible(job)) {
      return null;
    }
    const k = preambleKey(job, this.passDay(), this.fieldsOf(job));
    const entry = 'key' in k ? this.formats.get(k.key) : undefined;
    if (!entry) {
      return null;
    }
    const inputs = compareInputs(job, entry.inputs);
    if (!inputs.same) {
      if (inputs.stateChanged) {
        // The passes rewrite that state file, so this preamble would be checked again after every pass.
        this.formats.delete(entry.key);
        this.mark(entry.key, 'the preamble reads a state file that the passes rewrite', entry.project, new Map([...entry.inputs].filter(([key]) => !key.startsWith('state:'))));
      }
      return null;
    }
    this.formats.delete(entry.key);
    this.formats.set(entry.key, entry);
    return entry;
  }

  /**
   * After a pass settled: the key to check, and how long to wait first (a back-off after a cancelled check), or
   * null. A check starts after two eligible passes of a document in a row with the same key, when no format serves
   * it, none is running or waiting, and the key is not marked.
   */
  afterPass(job: CompileJob, result: CompileResult): { key: string; delayMs: number } | null {
    if (this.disposed || !preambleEligible(job) || !result.ok) {
      return null;
    }
    const k = preambleKey(job, this.passDay(), this.fieldsOf(job));
    const document = documentOf(job);
    if (!('key' in k)) {
      this.lastKey.delete(document);
      return null;
    }
    const before = this.lastKey.get(document);
    this.lastKey.set(document, k.key);
    if (before !== k.key || this.check || this.waiting || this.lookup(job)) {
      return null;
    }
    const mark = this.notCacheable.get(k.key);
    if (mark && (mark.inputs === null || compareInputs(job, mark.inputs).same)) {
      return null;
    }
    this.notCacheable.delete(k.key);
    return { key: k.key, delayMs: this.backoff.get(k.key) ?? 0 };
  }

  /**
   * Starts the check for `key` on `job` after `delayMs` with no compile in between (cancelCheck clears the wait).
   * With no delay it starts on the next turn, after the result of the pass that led to it has been sent: creating
   * the check's worker and copying the job's files into it is synchronous work that would hold that result back.
   * Never rejects: a failure inside the check is recorded as a refusal, with nothing marked.
   */
  startCheck(job: CompileJob, key: string, run: RunOwn, delayMs = 0): void {
    if (this.disposed) {
      return;
    }
    const go = () => {
      this.waiting = null;
      void this.runCheck(job, key, run);
    };
    const project = job.project?.key ?? null;
    if (delayMs <= 0) {
      const immediate = setImmediate(go);
      this.waiting = { project, release: () => clearImmediate(immediate) };
      return;
    }
    const timer = setTimeout(go, delayMs);
    timer.unref?.();
    this.waiting = { project, release: () => clearTimeout(timer) };
  }

  /** Runs the check for `key` on `job` (see the header); `run` gives each of its three jobs a worker of its own. */
  runCheck(job: CompileJob, key: string, run: RunOwn): Promise<void> {
    let cancelled = false;
    let current: { cancel(): void } | null = null;
    const started = performance.now();
    const cpu0 = process.cpuUsage();
    let cpuMs = 0;
    const counts = this.counts.get(key) ?? { started: 0, cancelled: 0, refused: 0, stored: 0 };
    this.counts.set(key, counts);
    capEntries(this.counts);
    counts.started++;
    // The record made at a cancel (below). The cancelled step's worker reports the CPU it used when it stops (milliseconds
    // after the cancel), so the record, made at the cancel, takes it in afterwards: the check's CPU range then holds
    // the step it was cancelled in.
    let cancelRecord: PreambleCheckRecord | undefined;
    const step = async (message: WorkerJob, clock: CheckClock): Promise<CompileResult | null> => {
      if (cancelled || this.disposed) {
        return null;
      }
      const r = run(message, clock);
      current = r;
      const result = await r.result;
      cpuMs += checkCpuMs(result);
      if (cancelRecord && cpuMs > 0) {
        cancelRecord.cpuMs = Math.round(cpuMs);
      }
      return cancelled ? null : result;
    };
    let recorded = false;
    const record = (outcome: PreambleCheckRecord['outcome'], reason?: string, dumpCheck?: string) => {
      if (recorded) {
        return;
      }
      recorded = true;
      const used = process.cpuUsage(cpu0);
      const processCpuMs = Math.round((used.user + used.system) / 1000);
      this.checkProcessCpuMs += processCpuMs;
      this.checksRun++;
      counts[outcome]++;
      const ms = Math.round(performance.now() - started);
      if (outcome === 'cancelled') {
        this.backoff.set(key, Math.max(MIN_BACKOFF_MS, ms));
        capEntries(this.backoff);
      } else {
        this.backoff.delete(key);
      }
      const made: PreambleCheckRecord = { key, document: documentOf(job), outcome, reason, dumpCheck, ms, ...(cpuMs > 0 ? { cpuMs: Math.round(cpuMs) } : {}), processCpuMs };
      if (outcome === 'cancelled') {
        cancelRecord = made;
      }
      this.records.push(made);
      this.records.splice(0, Math.max(0, this.records.length - MAX_RECORDS));
    };
    const refuse = (reason: string, inputs: Map<string, string | null> | null, dumpCheck?: string) => {
      this.mark(key, reason, job.project?.key ?? null, inputs);
      record('refused', reason, dumpCheck);
    };
    // The key holds the passes' day: a format dumped on another day (a fixed date in the engine's environment, or a
    // check across midnight) would carry that day's date into them, so it is not stored. A new day is a new key.
    const dumpDay = texDay(undefined);
    const otherDay = () => (dumpDay !== this.passDay() ? `the dump ran on ${dumpDay}, the passes see ${this.passDay()}` : null);
    const body = async () => {
      const before = otherDay();
      if (before) {
        return refuse(before, null);
      }
      // The key was made with the passes' day when the second pass settled; a check that starts after midnight (a
      // back-off wait across it) would store today's format under yesterday's key, which no pass looks up again.
      const now = preambleKey(job, this.passDay(), this.fieldsOf(job));
      if (!('key' in now) || now.key !== key) {
        return record('refused', 'the day changed between the passes and the check');
      }
      const dumped = await step({ job, preamble: { mode: 'dump' } }, { realClock: true });
      const dump = dumped?.dump;
      if (!dumped) {
        return record('cancelled');
      }
      const inputs = dump ? inputHashes(job, { project: dump.readFiles, texmf: dump.texmfRead }) : null;
      if (!dump?.format) {
        return refuse(dump?.reason ?? dumped.error ?? 'no format', inputs, dump?.check ?? undefined);
      }
      const format = new SharedArrayBuffer(dump.format.byteLength);
      new Uint8Array(format).set(dump.format);
      const env = checkPassEnv(dumpDay);
      const normal = await step({ job }, { env });
      const cached = normal && (await step({ job, preamble: { mode: 'use', format } }, { env }));
      if (!normal || !cached) {
        return record('cancelled');
      }
      const differs = outputsDiffer(normal, cached);
      if (differs) {
        return refuse(differs, inputs, dump.check ?? undefined);
      }
      // The pass on the format may show no problem that the normal pass lacks; the format accepts the others.
      const problems = problemList(cached.log);
      const extra = problemsMissing(problems, problemList(normal.log));
      if (extra.length > 0) {
        return refuse(`the pass on the format logged a problem the normal pass did not: ${extra[0]}`, inputs, dump.check ?? undefined);
      }
      if (format.byteLength > this.capBytes) {
        return refuse(`the format (${format.byteLength} bytes) is larger than the store's cap`, inputs, dump.check ?? undefined);
      }
      const after = otherDay();
      if (after) {
        return refuse(after, null, dump.check ?? undefined);
      }
      this.formats.set(key, {
        key,
        document: documentOf(job),
        project: job.project?.key ?? null,
        day: dumpDay,
        format,
        inputs: inputs ?? new Map(),
        log: dump.log,
        readFiles: dump.readFiles.filter((p) => job.files.some((f) => f.path === p)),
        problems,
      });
      this.evict();
      record('stored', undefined, dump.check ?? undefined);
    };
    const done = body()
      .catch((err: unknown) => {
        // A failure of the check itself (a worker that cannot start, no memory for the format): nothing is marked.
        record('refused', `the check failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (this.check === handle) {
          this.check = null;
        }
      });
    const handle = {
      key,
      project: job.project?.key ?? null,
      cancel: () => {
        cancelled = true;
        current?.cancel();
        // Recorded and cleared now, not when the worker answers or exits: that may be after the next pass settled (the
        // host holds a cancelled worker's end back, core.ts deferCheckEnd), and the back-off must be in place by then.
        record('cancelled');
        if (this.check === handle) {
          this.check = null;
        }
      },
      done,
    };
    this.check = handle;
    return done;
  }

  /** Cancels a running check (any compile does) and a check that waits to start: nothing is marked. */
  cancelCheck(): void {
    this.waiting?.release();
    this.waiting = null;
    this.check?.cancel();
  }

  /** The engine host is shutting down: no check runs or starts. */
  dispose(): void {
    this.disposed = true;
    this.cancelCheck();
  }

  /** Resolves when no check runs or waits. */
  async idle(): Promise<void> {
    while (this.check || this.waiting) {
      if (this.check) {
        await this.check.done;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  /** A pass on `entry` came back: null to keep it, or why the job must run again normally (no PDF counts too). */
  judge(entry: PreambleEntry, result: CompileResult): string | null {
    if (result.error === 'cancelled') {
      return null;
    }
    if (!result.ok) {
      return `the pass on the preamble format made no PDF${result.error ? ` (${result.error.split('\n')[0]})` : ''}`;
    }
    const fresh = problemsMissing(problemList(result.log), entry.problems);
    return fresh.length > 0 ? `the pass on the preamble format logged a problem its check did not have: ${fresh[0]}` : null;
  }

  /**
   * After the normal pass that replaced a thrown-away pass on `entry`. Each problem of the thrown-away pass must be
   * one the format had accepted or one the normal pass shows too (the user's own error), and both passes must agree
   * on whether there is a PDF; then the format accepts those problems. Otherwise the format is dropped and marked.
   */
  afterFallback(entry: PreambleEntry, cached: CompileResult, normal: CompileResult, reason: string): void {
    if (normal.error === 'cancelled') {
      return;
    }
    const cachedProblems = problemList(cached.log);
    const normalProblems = problemList(normal.log);
    const allowed = new Map(entry.problems);
    for (const [p, n] of normalProblems) {
      allowed.set(p, Math.max(allowed.get(p) ?? 0, n));
    }
    if (cached.ok === normal.ok && problemsMissing(cachedProblems, allowed).length === 0) {
      for (const [p, n] of cachedProblems) {
        entry.problems.set(p, Math.max(entry.problems.get(p) ?? 0, n));
      }
      return;
    }
    this.formats.delete(entry.key);
    this.mark(entry.key, reason, entry.project, entry.inputs);
  }

  /** A project nobody shows any more: its formats, marks, pass history and running check go. */
  dropProject(project: string): void {
    for (const [key, entry] of this.formats) {
      if (entry.project === project) {
        this.formats.delete(key);
      }
    }
    for (const [key, mark] of this.notCacheable) {
      if (mark.project === project) {
        this.notCacheable.delete(key);
      }
    }
    for (const document of [...this.lastKey.keys()]) {
      if (document.startsWith(`${project}\u0000`)) {
        this.lastKey.delete(document);
      }
    }
    if (this.check?.project === project) {
      this.cancelCheck();
    } else if (this.waiting?.project === project) {
      // A check waiting out its back-off for this project must not start: nobody shows the project any more.
      this.waiting.release();
      this.waiting = null;
    }
  }

  status(): PreambleStatus {
    const formats = [...this.formats.values()].map((e) => ({ key: e.key, document: e.document, bytes: e.format.byteLength, inputs: e.inputs.size, day: e.day }));
    return {
      formats,
      bytes: formats.reduce((n, f) => n + f.bytes, 0),
      capBytes: this.capBytes,
      checking: this.check !== null,
      waiting: this.waiting !== null,
      notCacheable: [...this.notCacheable].map(([key, m]) => ({ key, reason: m.reason })),
      checks: [...this.records],
      checksRun: this.checksRun,
      counts: [...this.counts].map(([key, c]) => ({ key, ...c })),
      checkProcessCpuMs: this.checkProcessCpuMs,
    };
  }

  private mark(key: string, reason: string, project: string | null, inputs: Map<string, string | null> | null): void {
    this.notCacheable.set(key, { reason, project, inputs });
  }

  /** Keeps the store under its cap: the format used longest ago leaves first. */
  private evict(): void {
    let total = [...this.formats.values()].reduce((n, e) => n + e.format.byteLength, 0);
    for (const [key, entry] of this.formats) {
      if (total <= this.capBytes) {
        break;
      }
      this.formats.delete(key);
      total -= entry.format.byteLength;
    }
  }
}

/** The check's comparison: the same PDF bytes and the same state files, or what differs. */
export function outputsDiffer(normal: CompileResult, cached: CompileResult): string | null {
  if (!normal.ok || !normal.pdf) {
    return `the check's normal pass made no PDF${normal.error ? ` (${normal.error.split('\n')[0]})` : ''}`;
  }
  if (!cached.ok || !cached.pdf) {
    return `the check's pass on the format made no PDF${cached.error ? ` (${cached.error.split('\n')[0]})` : ''}`;
  }
  if (Buffer.compare(normal.pdf, cached.pdf) !== 0) {
    return "the PDF of the pass on the format differs from the normal pass's";
  }
  const states = (r: CompileResult) => new Map(r.state.map((f) => [f.path, f.data]));
  const a = states(normal);
  const b = states(cached);
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (!x || !y || Buffer.compare(x, y) !== 0) {
      return `the state file ${path} of the pass on the format differs from the normal pass's`;
    }
  }
  return null;
}
