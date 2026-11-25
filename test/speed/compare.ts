// The pass rule of a speed change (test/speed/README.md), applied to bench.ts's result files.
//
// Exit codes: 0 PASS; 1 a judged FAIL of the change; 2 wrong arguments; 3 run again (a busy start, a power reading, too
// many noisy pairs, drift); 4 a tool fault or a refused calibration (another build or epoch, missing data). A 4 outranks a
// 3, which outranks a 1, so a run that cannot be judged is never read as a verdict on the change.
//
// Paired (the normal case): one result file of a paired run (--ab, --ab-host, --ab-data, --ab-env, --ab-engine).
//   node out/test/speed/compare.js --paired P.json --aim article:quick,bib:quick --band CAL.json [--min-pairs 8]
//        [--no-cpu] [--outputs-may-differ | --preamble-outputs] [--no-wsl] [--no-power]
//   0. The run: it records its start load and did not start busy (machine or Windows CPU above 30 %, or a WSL load
//      above 1; a missing WSL load fails unless --no-wsl says the machine has none) or short of memory (under 3,000
//      MB free). It stayed on mains: the benchmark's power watcher has a reading at the start and at the end, every
//      reading is mains, and no gap between the run's start, its readings and its end is longer than 90 s
//      (--no-power on a system without the watcher; a run made on Windows always has one, so there it is refused).
//      With two hosts, the file shows both start orders in every row, and the calibration restarted its hosts at the
//      same interval as the run. The report names every check lifted by --no-cpu, --outputs-may-differ, --no-wsl
//      or --no-power. The calibration (--band) is an A/A run of the same pairing kind,
//      runtime, engine, image and host flags as the run's A side; it passes the same start and power checks; at most
//      half its pairs are noisy; each row the run uses has at least 10 pairs (with two hosts, at least 4 restart
//      blocks outside fresh mode); and no row leans: each row's two-sided sign test on its untied pairs, corrected
//      for the number of rows the run uses (Holm, at 0.10 for the family, which is 0.10 for a single row).
//   Ties: a pair whose A and B times are equal counts as neither faster nor slower, and every sign test here runs on
//   the untied pairs only.
//   Blocks (two hosts): each engine host keeps its own speed for as long as it runs, so the pairs between two
//   restarts form one block and a row's blocks, not its pairs, are the independent units. The report shows each
//   block's median, and the band covers the spread of the calibration's block medians (below). One host (--ab)
//   runs A and B in the same host, so its row is one block and the band is the pair band.
//   1. Same output: in every pair, set-aside tries included, A's and B's PDF, .aux, problems list and SyncTeX text
//      have the same hash (--outputs-may-differ lifts this for an engine or data change). Whatever the flag, a pair
//      fails when either side has no PDF, the page counts differ, or B has more error lines than A.
//      --preamble-outputs applies the preamble format's rule instead (samples.ts, samePreambleOutputs): the PDF, the
//      .aux and every other state file the same; the problems list the same after the merge; the SyncTeX records of
//      the project's own files the same by path and line; the files read the same after the merge. A missing value
//      is a difference.
//      With it, every B pass of an aimed row must have run on a preamble format, and no A pass may have.
//   2. The worker's CPU time is present in every pair (a missing one means a side ran without the probe or failed),
//      unless --no-cpu. It is reported beside wall time, not counted as a second witness, in rule 3 or rule 4: on
//      this laptop it grows with the machine's load as wall time does.
//   3. Each aimed row: at least --min-pairs pairs, an even number; B faster in a majority of the untied pairs that
//      the one-sided sign test calls clear (p at most 0.05: 7 of 8, 9 of 10, 10 of 12); the median of (B - A) / A
//      below minus the band.
//   4. Every other row (a guard row) is judged with the run's other guard rows as one family. It fails when its wall
//      median is past the band and its sign test (B slower, on the untied pairs) is clear after Holm's correction over
//      the run's guard rows at 0.10 for the family (holmGuards: the smallest p against 0.10 / m, the next against
//      0.10 / (m - 1), and so on, stopping at the first that is not clear); or, whatever its sign test, when its wall
//      median is past 3 times the band. CPU time is no witness here, and --no-cpu does not change this rule. The
//      report gives each guard row's band ("unseen below": a slowdown under it passes as "same"), 3 times its band
//      ("caught above", whatever the signs) and its Holm limit beside its p (B slower); between the two figures a
//      slowdown is caught only when its sign test clears that limit. (Judged one row at a time, as before
//      2026-11-02, a correct change failed by noise in one of 12 to 16 guard rows about a third of the time.)
//   5. A pair is noisy when either side was marked so, or ran above 40 % machine CPU, or started below 1,000 MB of
//      free memory (recomputed here, whatever thresholds bench was given). A row with more than half its pairs noisy
//      fails as "run again".
//   The band of a row with n pairs is 3 d / sqrt(n) (about 1.6 standard errors of the median), where d is the median
//   of |B - A| / A in that row of the calibration; a row the calibration lacks gets d = 10 % and says so. With two
//   hosts the band is the larger of that and 3 d_block / sqrt(blocks), where d_block is the median of the absolute
//   block medians in the calibration's row and blocks is the number of blocks in the run's row.
//
// A change that only removes work (only the changes this file names in REMOVES_WORK_TIMERS):
//   node out/test/speed/compare.js --paired P.json --removes-work restoreMs --band CAL.json [--rows doc:mode,...]
//        [--pause0 P0.json [--pause0-band CAL0.json]] [--min-pairs 16] [--no-wsl]
//   No aimed row: every row is a guard row (rule 4; all of them one family), and rules 0, 1, 2 (CPU present) and 5
//   apply. The timer's entry in REMOVES_WORK_TIMERS lists every document and mode the change acts on (--rows may add
//   rows, never leave one out); each must be in the run with at least 16 pairs and in the calibration. The timer must be present on both
//   sides of every pair; in each listed row B's timer is lower in a clear majority of pairs, and in no row is it
//   higher (by median or by a clear majority). In each listed row the wall time must not contradict the timer: its
//   median may be at most minus the timer's gain (as a share of A's wall median) plus the band, or the work may
//   have moved out of the timed code. When the entry says the change moves work past the result, the run given as
//   --paired must be a default-pause run, and the run made with --pause 0 is given as --pause0 and judged the same
//   way. The claimed gain is the timer's, printed per row.
//
// Guard rows only (a run of a change in which no row can gain, for its cost: the default-pause run of the earlier
// standby start, the save and first-compile rows of the early runs of the next quick pass):
//   node out/test/speed/compare.js --paired P.json --guards --band CAL.json [--no-cpu] [--outputs-may-differ]
//        [--no-wsl] [--no-power]
//   No aimed row and no timer: --aim and --removes-work are refused beside --guards, and so is a run without --band.
//   Every row is a guard row (rule 4; all of them one family), and rules 0, 1, 2 (CPU present, unless --no-cpu) and 5
//   apply, with the calibration's refusals. No row takes the 10 % default: a row the calibration lacks fails. Each
//   row needs at least 16 pairs, an even number, and with two hosts at least 4 restart blocks (outside fresh mode,
//   where each pair is a block). The report gives each row's band, 3 times its band and its Holm limit, and ends with
//   "PASS (guards only: no gain is claimed)": a change never passes on a guard run alone; its aimed run must pass too,
//   with the same switch on B and the same engine and image.
//
// Calibration: node out/test/speed/compare.js --calibration CAL.json prints d per row (wall and CPU time).
//
// Unpaired (when B cannot run beside A): the A run, the B run, and A again.
//   node out/test/speed/compare.js A.json B.json [--a2 A2.json] [--allow 5] [--aim doc:mode,...]
//   Same output by (document, mode, compile); every row of A and every aimed row present in B; no row slower than
//   --allow % (default 5); each aimed row faster by more than the larger of --allow and A's drift (A compared with
//   A2); a drift above --allow in an aimed row means the machine was too busy. It has no sign test, no noisy check
//   and no start-load check, so a paired run is preferred whenever B can run beside A.
//
// Exit code 0 means PASS, 1 FAIL, 2 a mistake in the arguments. PASS is necessary, not sufficient: the gate also
// reads the suites and the reports. The rerun policy (one full rerun at most, of every row, with a fresh A/A
// calibration made in the same quiet window; docs/DEVELOPING.md) is for the people running it, not for this tool.

import { readFileSync } from 'node:fs';
import { median, option, r1, signTestP } from './common';
import { brokenB, kept, pairsOf, sameOutputs, samePreambleOutputs, type BuildRecord, type Pair, type Run, type RunMachine, type Sample } from './samples';

export { samePreambleOutputs, synctexByPathAndLine } from './samples';

const rowKey = (doc: string, mode: string) => `${doc}:${mode}`;
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** The machine load above which a run's start makes the whole run noisy. */
const BUSY_START_CPU = 30;
const BUSY_START_WSL = 1;
/** Rule 5's thresholds for a noisy pair (above), applied here whatever bench was told. */
const MAX_BUSY = 40;
const MIN_FREE_MB = 1000;
/** The least free memory at a run's start (a calibration that started with 1.3 GB free ran short). */
const MIN_START_FREE_MB = 3000;
/** The fewest pairs a calibration row may have. */
const CALIBRATION_MIN_PAIRS = 10;
/** Two hosts: the fewest restart blocks a calibration row may have outside fresh mode (16 pairs, --restart-every 4). */
const CALIBRATION_MIN_BLOCKS = 4;
/** The calibration's lean check: the family's level for Holm's correction over the rows the run uses. */
const LEAN_ALPHA = 0.1;
/**
 * The least wall-time d (percent) a calibration row gives (the plan's 1d names the wall d only; the CPU d and d_block are
 * not floored). A row whose pairs
 * are mostly exactly tied would give d = 0 and a band of 0, and the check at 3 times the band would fail any slower
 * median whatever the signs.
 */
export const D_FLOOR_PCT = 0.5;
const floored = (x: number): number => (Number.isFinite(x) ? Math.max(D_FLOOR_PCT, x) : x);
/** --removes-work: the fewest pairs per row for a change that only removes work. */
const REMOVES_WORK_MIN_PAIRS = 16;
/** A change that only removes work, and the timer that covers its code on both sides. */
export interface RemovesWorkTimer {
  /** What the change removes. */
  what: string;
  /** Every document and mode the change acts on (doc:mode): the run and the calibration must have them all. */
  rows: string[];
  /** Whether the change moves work past the result: then a run made with --pause 0 is judged too. */
  afterResult: boolean;
}

const BENCH_DOCS = ['md', 'article', 'bib', 'beamer', 'xefonts', 'long'];

/**
 * The timers --removes-work may use, one per change named for it, with the rows the change acts on and whether it
 * moves work past the result. Adding one needs a review that confirms, from the change's diff, that it adds work on
 * no path.
 */
export const REMOVES_WORK_TIMERS: Record<string, RemovesWorkTimer> = {
  restoreMs: {
    what: 'the memory restore between programs (restored before the next program instead of after each one)',
    // Every document, a first compile (two to four programs) and a quick pass (one TeX pass; XeTeX's adds xdvipdfmx).
    rows: BENCH_DOCS.flatMap((d) => [`${d}:quick`, `${d}:cold`]),
    // The job's last restore is dropped and the worker exits; nothing moves past the result.
    afterResult: false,
  },
};

/**
 * What a failure means for the person or queue that reads the exit code:
 *  - again: the run cannot be judged and is measured again (a busy start, a power reading, too many noisy pairs, drift);
 *  - fault: the tool or the calibration is at fault (another build or epoch, a refused calibration, missing data).
 * A failure with no kind is a judged FAIL of the change.
 */
export type FailureKind = 'again' | 'fault';

export interface Verdict {
  pass: boolean;
  /** Set when the arguments themselves are wrong (the command exits 2). */
  error?: string;
  failures: string[];
  lines: string[];
  /** The kind of the failures that are not judged FAILs, by the failure's text. */
  kinds?: Record<string, FailureKind>;
}

/** compare.js's exit codes. 2 (usage) is not listed: it is a tool fault too. */
export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_AGAIN = 3;
export const EXIT_FAULT = 4;
/** A ledger judgment with no failure but not every planned block in: no verdict, never a PASS. */
export const EXIT_OPEN = 5;

/**
 * The exit code of a verdict: 0 PASS; 1 a judged FAIL; 3 run again; 4 a tool fault or a refused calibration. A fault
 * outranks run-again, which outranks a judged FAIL: a run that cannot be judged or trusted is not a verdict on the change.
 */
export function exitCodeOf(v: Pick<Verdict, 'pass' | 'kinds'>): 0 | 1 | 3 | 4 {
  if (v.pass) {
    return EXIT_PASS;
  }
  const kinds = Object.values(v.kinds ?? {});
  return kinds.includes('fault') ? EXIT_FAULT : kinds.includes('again') ? EXIT_AGAIN : EXIT_FAIL;
}

/** Whether a pair is noisy: marked so by bench, or past rule 5's thresholds (above) on either side. */
export const isNoisy = (p: Pair): boolean =>
  Boolean(p.a.noisy || p.b.noisy) || [p.a, p.b].some((s) => !(s.cpuBusyPct <= MAX_BUSY) || !(s.freeMemMB >= MIN_FREE_MB));

export interface CalibrationRow {
  /** d, the median of |B - A| / A in percent: wall time and job CPU time. */
  wall: number;
  cpu: number;
  n: number;
  noisy: number;
  /** Pairs in which B was faster, slower, or tied with A (wall time), for the lean check. */
  faster: number;
  slower: number;
  ties: number;
  /** Each block's median of (B - A) / A, percent (wall); one block for a one-host run. */
  blocks: number[];
  /** d_block: the median of the absolute block medians, percent, for wall time and job CPU time. */
  blockWall: number;
  blockCpu: number;
}

/** B faster, slower and tied with A in a row's pairs (wall time). */
function signs(g: Pair[]): { faster: number; slower: number; ties: number } {
  const faster = g.filter((p) => p.b.serviceMs < p.a.serviceMs).length;
  const slower = g.filter((p) => p.b.serviceMs > p.a.serviceMs).length;
  return { faster, slower, ties: g.length - faster - slower };
}

/**
 * A row's pairs in blocks: with two hosts, the pairs between two restarts of the hosts (each host keeps its own
 * speed while it runs), and in fresh mode, where the hosts start again before every compile, each pair alone. One
 * host: the whole row. Pairs before a row's first recorded restart form a block of their own.
 */
export function blocksOf(run: Run, g: Pair[]): Pair[][] {
  if (pairingKind(run) !== 'two hosts' || g.length === 0) {
    return g.length > 0 ? [g] : [];
  }
  const { doc, mode } = g[0];
  const sorted = [...g].sort((x, y) => x.rep - y.rep);
  if (mode === 'fresh') {
    return sorted.map((p) => [p]);
  }
  const starts = (run.hostRestarts ?? []).filter((r) => r.doc === doc && r.mode === mode).map((r) => r.beforeRep);
  const out = new Map<number, Pair[]>();
  for (const p of sorted) {
    const block = starts.filter((s) => s <= p.rep).length;
    out.set(block, [...(out.get(block) ?? []), p]);
  }
  return [...out.values()];
}

/** The median of (B - A) / A in percent within each block, against the row's A median (wall, or job CPU). */
function blockMedians(blocks: Pair[][], cpu: boolean, aMedian: number): number[] {
  return blocks.map((b) => median(b.map((p) => (100 * (cpu ? (p.b.jobCpuMs ?? NaN) - (p.a.jobCpuMs ?? NaN) : p.b.serviceMs - p.a.serviceMs)) / aMedian)));
}

/** d per row: the median of |B - A| / A (percent) over a run's pairs, for wall time and job CPU time, at least D_FLOOR_PCT. */
export function calibration(run: Run): Map<string, CalibrationRow> {
  const out = new Map<string, CalibrationRow>();
  const pairs = pairsOf(run.samples);
  for (const key of new Set(pairs.map((p) => rowKey(p.doc, p.mode)))) {
    const g = pairs.filter((p) => rowKey(p.doc, p.mode) === key);
    const am = median(g.map((p) => p.a.serviceMs));
    const ac = median(g.map((p) => p.a.jobCpuMs ?? NaN));
    const hasCpu = g.every((p) => finite(p.a.jobCpuMs) && finite(p.b.jobCpuMs));
    const cpu = hasCpu ? median(g.map((p) => (100 * Math.abs((p.b.jobCpuMs as number) - (p.a.jobCpuMs as number))) / ac)) : NaN;
    const blocks = blocksOf(run, g);
    const bw = blockMedians(blocks, false, am);
    const bc = hasCpu ? blockMedians(blocks, true, ac) : [];
    out.set(key, {
      wall: floored(r1(median(g.map((p) => (100 * Math.abs(p.b.serviceMs - p.a.serviceMs)) / am)))),
      cpu: r1(cpu),
      n: g.length,
      noisy: g.filter(isNoisy).length,
      ...signs(g),
      blocks: bw.map(r1),
      blockWall: r1(median(bw.map(Math.abs))),
      blockCpu: hasCpu ? r1(median(bc.map(Math.abs))) : NaN,
    });
  }
  return out;
}

/** A pair is listed as far out when |B - A| / A is past this many times its row's d (fix 1k). */
export const OUTLIER_MULTIPLE = 5;

/**
 * The pairs whose |B - A| / A (percent of A's wall time) is more than `multiple` times their row's d, for a person to
 * look at (fix 1k); a row without a calibration entry has none. Nothing is judged by it.
 */
export function outlierPairs(pairs: Pair[], cal: Map<string, CalibrationRow>, multiple: number): { row: string; rep: number; pct: number; multiple: number }[] {
  const out: { row: string; rep: number; pct: number; multiple: number }[] = [];
  for (const p of pairs) {
    const d = cal.get(rowKey(p.doc, p.mode))?.wall;
    if (!finite(d) || d <= 0 || p.a.serviceMs <= 0) {
      continue;
    }
    const pct = (100 * Math.abs(p.b.serviceMs - p.a.serviceMs)) / p.a.serviceMs;
    if (pct > multiple * d) {
      out.push({ row: rowKey(p.doc, p.mode), rep: p.rep, pct: r1(pct), multiple: r1(pct / d) });
    }
  }
  return out;
}

/** One host (--ab) or two (--ab-host, --ab-data, --ab-env, --ab-engine). */
function pairingKind(run: Run): 'one host' | 'two hosts' | 'unpaired' {
  const m = run.machine;
  if (m.ab !== null && m.ab !== undefined) {
    return 'one host';
  }
  if (m.abHost !== null && m.abHost !== undefined) {
    return 'two hosts';
  }
  if (m.abData || (m.abEnv && Object.keys(m.abEnv).length > 0) || m.abEngine) {
    return 'two hosts';
  }
  return 'unpaired';
}

/**
 * Whether a run is an A/A run: the same switches, flags, image, environment and engine on both sides. Two engine
 * folders count as one engine when their engine files (glue, WebAssembly, texmf-override.cnf) have the
 * same hash, and two image folders as one image when their index files have the same hash.
 */
export function isAA(run: Run): boolean {
  const m = run.machine;
  const kind = pairingKind(run);
  if (kind === 'one host') {
    return m.ab === '{}';
  }
  return (
    kind === 'two hosts' &&
    (m.abHost ?? []).length === 0 &&
    (!m.abData || (Boolean(m.abDataSha) && m.abDataSha === m.dataSha)) &&
    !(m.abEnv && Object.keys(m.abEnv).length > 0) &&
    (!m.abEngine || (Boolean(m.abEngineSha) && m.abEngineSha === m.engineSha))
  );
}

/** Why a run's start makes it noisy (or cannot be judged), or null. */
export function busyStart(run: Run, noWsl: boolean): string | null {
  const s = run.machine.start;
  if (!s) {
    return 'it records no start load (an older result file)';
  }
  const why: string[] = [];
  if (!(s.cpuPct <= BUSY_START_CPU)) {
    why.push(`machine CPU ${s.cpuPct} % at the start`);
  }
  // Read from a file: a value that is not a number counts as not reported.
  const wsl: unknown = s.reported?.wslLoad;
  if (typeof wsl !== 'number') {
    if (!noWsl) {
      why.push('WSL load not reported (LIVEMD2TEX_SPEED_START_LOAD; --no-wsl on a machine without WSL)');
    }
  } else if (!(wsl <= BUSY_START_WSL)) {
    why.push(`WSL load ${wsl} at the start`);
  }
  const win: unknown = s.reported?.windowsCpuPct;
  if (typeof win === 'number' && !(win <= BUSY_START_CPU)) {
    why.push(`Windows CPU ${win} % at the start`);
  }
  if (!(s.freeMemMB >= MIN_START_FREE_MB)) {
    why.push(`${s.freeMemMB} MB free at the start, under ${MIN_START_FREE_MB}`);
  }
  return why.length > 0 ? why.join(', ') : null;
}

/** The longest a power record may go without a reading (the watcher reads about every 30 s). */
const MAX_POWER_GAP_S = 90;

/**
 * Why a run cannot show that it stayed on mains, or null. The calling script's start report must not say battery,
 * and the benchmark's power watcher must have a reading at the start and at the end, every one of them mains (2) or
 * "no battery" (null), with no gap of more than 90 s from the run's start through its readings to its end (a
 * watcher that died in the middle leaves one). Without a watcher's readings the run fails, unless noPower says the
 * system has no watcher; a run made on Windows always has one, so there noPower is refused.
 */
export function powerProblem(r: Run, noPower: boolean): string | null {
  const m = r.machine;
  const reported: unknown = m.start?.reported?.power;
  if (typeof reported === 'string' && reported !== 'mains' && reported !== 'no battery') {
    return `the calling script reported power "${reported}" at the start`;
  }
  if (noPower && (m.platform ?? '').startsWith('win32')) {
    return `--no-power is for a system without the power watcher, and this run ran on Windows (${m.platform ?? ''})`;
  }
  const readings = m.power?.readings ?? [];
  if (readings.length === 0) {
    return noPower ? null : `it records no power readings (${m.power?.noWatcher ?? 'an older result file'}; --no-power on a system without the watcher)`;
  }
  if (readings.length < 2) {
    return `it records ${readings.length} power reading${readings.length === 1 ? '' : 's'}, not one at the start and one at the end`;
  }
  const off = readings.filter((r) => r.status !== 2 && r.status !== null);
  if (off.length > 0) {
    return `it left mains: ${off.length} of ${readings.length} power readings were not mains (the first at ${off[0].at}, battery status ${String(off[0].status)})`;
  }
  // A run made of shards (shards.ts) had its gaps checked shard by shard: the hours between two shards are not a gap.
  if (r.merged) {
    return null;
  }
  const times = [r.started, ...readings.map((x) => x.at), r.finished].filter((x): x is string => typeof x === 'string').map((x) => Date.parse(x)).sort((a, b) => a - b);
  for (let i = 1; i < times.length; i++) {
    const gap = (times[i] - times[i - 1]) / 1000;
    if (gap > MAX_POWER_GAP_S) {
      return `its power readings have a gap of ${Math.round(gap)} s (from ${new Date(times[i - 1]).toISOString()} to ${new Date(times[i]).toISOString()}): the watcher may have stopped`;
    }
  }
  return null;
}

/**
 * Why a calibration's build is not the run's (fix 1b): the commit, the tree's state or either host bundle differs. Two
 * files that record no build are older files and pass; one that records it and one that does not do not.
 */
export function buildProblems(cal: RunMachine, run: RunMachine, name: string): string[] {
  const a = cal.build;
  const b = run.build;
  if (!a && !b) {
    return [];
  }
  if (!a || !b) {
    return [`${a ? 'the run' : name} does not record its build (an older result file): a calibration and its run must record the same build`];
  }
  const out: string[] = [];
  const show = (x: BuildRecord) => `${x.commit?.slice(0, 7) ?? 'no commit'}${x.dirty ? ' (changes)' : ''}`;
  if (a.commit !== b.commit || a.dirty !== b.dirty) {
    out.push(`${name} measured build ${show(a)}, the run ${show(b)}`);
  }
  if (a.engineHostSha !== b.engineHostSha) {
    out.push(`${name} ran another engine-host bundle than the run (dist/engine-host.js)`);
  }
  if (a.engineWorkerSha !== b.engineWorkerSha) {
    out.push(`${name} ran another worker bundle than the run (dist/engine-worker.js)`);
  }
  return out;
}

/**
 * Why a calibration's frozen clock is not the run's (fix 1c): a calibration and its test use one epoch, even on two
 * dates. It is read from the environment both hosts set (engineEnv), which older files hold too.
 */
export function epochProblems(cal: RunMachine, run: RunMachine, name: string): string[] {
  const a = cal.engineEnv?.SOURCE_DATE_EPOCH;
  const b = run.engineEnv?.SOURCE_DATE_EPOCH;
  return a === b ? [] : [`${name} froze TeX's clock at ${a ?? 'no epoch'}, the run at ${b ?? 'no epoch'}: a calibration and its test use one epoch (bench --epoch)`];
}

/**
 * The rows of a calibration that lean: B faster (or slower) in too many of the untied pairs of an A/A run. Holm: the
 * smallest two-sided p against LEAN_ALPHA / m, the next against LEAN_ALPHA / (m - 1), and so on, stopping at the first
 * row that is not clear. A perfect A/A run of 10 rows then leans by chance at most 10 % of the time, not 40 %.
 */
export function leanRows(cal: Map<string, CalibrationRow>, rows: string[]): { key: string; c: CalibrationRow; p: number; limit: number; of: number }[] {
  const leans: { key: string; c: CalibrationRow; p: number }[] = [];
  for (const key of rows) {
    const c = cal.get(key);
    if (c) {
      const untied = c.faster + c.slower;
      leans.push({ key, c, p: Math.min(1, 2 * Math.min(signTestP(c.faster, untied), signTestP(c.slower, untied))) });
    }
  }
  leans.sort((x, y) => x.p - y.p);
  const out: { key: string; c: CalibrationRow; p: number; limit: number; of: number }[] = [];
  for (const [i, l] of leans.entries()) {
    const limit = LEAN_ALPHA / (leans.length - i);
    if (l.p > limit) {
      break;
    }
    out.push({ ...l, limit, of: leans.length });
  }
  return out;
}

/** Why a calibration does not fit the run, for the rows the run uses (empty: it fits). */
function calibrationProblems(b: Run, run: Run, rows: string[], cal: Map<string, CalibrationRow>, noWsl: boolean, noPower: boolean, again: Set<string>, position: boolean): string[] {
  const out: string[] = [];
  const name = `the calibration ${b.label}`;
  if (!isAA(b)) {
    out.push(`${name} is not an A/A run`);
  }
  if (pairingKind(b) !== pairingKind(run)) {
    out.push(`${name} pairs in ${pairingKind(b)}, the run in ${pairingKind(run)}`);
  }
  const rb = b.machine.runtime;
  const rr = run.machine.runtime;
  if (rb.node !== rr.node || rb.electron !== rr.electron || rb.v8 !== rr.v8) {
    out.push(`${name} ran under another runtime`);
  }
  if (!b.machine.engineSha || !b.machine.dataSha || !run.machine.engineSha || !run.machine.dataSha) {
    out.push(`${name} or the run does not record its engine and image hashes (an older result file)`);
  } else {
    if (b.machine.engineSha !== run.machine.engineSha) {
      out.push(`${name} ran another engine than the run's A side`);
    }
    if (b.machine.dataSha !== run.machine.dataSha) {
      out.push(`${name} ran another image than the run's A side`);
    }
  }
  out.push(...buildProblems(b.machine, run.machine, name));
  // A calibration pooled from shards of other days has each shard's epoch checked against its own day (shards.ts).
  if (!b.merged) {
    out.push(...epochProblems(b.machine, run.machine, name));
  }
  if (JSON.stringify(b.machine.hostArgs ?? []) !== JSON.stringify(run.machine.hostArgs ?? [])) {
    out.push(`${name} ran with other host flags (${(b.machine.hostArgs ?? []).join(' ') || 'none'}) than the run (${(run.machine.hostArgs ?? []).join(' ') || 'none'})`);
  }
  const busy = busyStart(b, noWsl);
  if (busy) {
    out.push(`${name} started busy or cannot show its start (${busy})`);
    again.add(out[out.length - 1]);
  }
  // The preamble format's runs (bench --preamble-passes): the calibration must do the same untimed passes before its
  // timed compiles, or its noise is not the run's. (The same frozen clock is checked above, with the epoch.)
  // A document the calibration could not run has no rows there, and must not fall back to the 10 % default.
  for (const f of b.failedRows ?? []) {
    out.push(`${name} records a document it could not run (${f.doc}: ${f.error}): calibrate again`);
  }
  if ((b.machine.preamblePasses ?? false) !== (run.machine.preamblePasses ?? false)) {
    out.push(`${name} ${b.machine.preamblePasses ? 'made' : 'did not make'} the preamble format's untimed passes and the run ${run.machine.preamblePasses ? 'did' : 'did not'} (bench --preamble-passes)`);
  }
  if (pairingKind(b) === 'two hosts' && b.machine.restartEvery !== run.machine.restartEvery) {
    out.push(`${name} restarted its hosts every ${String(b.machine.restartEvery)} pairs and the run every ${String(run.machine.restartEvery)}: its block spread does not fit the run's blocks`);
  }
  const power = powerProblem(b, noPower);
  if (power) {
    out.push(`${name}: ${power}`);
    again.add(out[out.length - 1]);
  }
  const bp = pairsOf(b.samples);
  if (bp.filter(isNoisy).length * 2 > bp.length) {
    out.push(`${name} has more than half its pairs noisy: calibrate on a quiet machine`);
    again.add(out[out.length - 1]);
  }
  for (const key of rows) {
    const c = cal.get(key);
    if (!c) {
      continue;
    }
    if (c.n < CALIBRATION_MIN_PAIRS) {
      out.push(`${name}'s row ${key} has ${c.n} pairs, fewer than ${CALIBRATION_MIN_PAIRS}`);
    }
    if (pairingKind(b) === 'two hosts' && !key.endsWith(':fresh') && c.blocks.length < CALIBRATION_MIN_BLOCKS) {
      out.push(`${name}'s row ${key} has ${c.blocks.length} restart block${c.blocks.length === 1 ? '' : 's'}, fewer than ${CALIBRATION_MIN_BLOCKS} (--restart-every 4 with 16 pairs)`);
    }
  }
  for (const l of leanRows(cal, rows)) {
    const c = l.c;
    out.push(
      `${name}'s row ${l.key} leans: B ${c.faster > c.slower ? 'faster' : 'slower'} in ${Math.max(c.faster, c.slower)} of ${c.faster + c.slower} untied pairs of the same build (${c.ties} tie${c.ties === 1 ? '' : 's'}; two-sided p ${l.p.toFixed(4)}, Holm's limit ${l.limit.toFixed(4)} over ${l.of} row${l.of === 1 ? '' : 's'})`,
    );
  }
  for (const m of position ? positionProblems(b, rows, name) : []) {
    out.push(m);
    again.add(m);
  }
  return out;
}

/**
 * The position check of a calibration (gate review, change 8): in an A/A run the first compile of a pair and the second
 * (A first on even repetitions, B first on odd ones) should be equally fast. A sign test on the untied pairs of each
 * row (two-sided), Holm over the rows at LEAN_ALPHA; a row that is clear means the second compile of a pair is
 * systematically faster or slower than the first, as when something moves past a short pause into the next compile.
 */
export function positionLeans(run: Run, rows: string[]): { key: string; firstFaster: number; secondFaster: number; p: number; limit: number }[] {
  const all = pairsOf(run.samples);
  const items = rows.map((key) => {
    const g = all.filter((p) => rowKey(p.doc, p.mode) === key);
    const firstFaster = g.filter((p) => (p.rep % 2 === 0 ? p.a.serviceMs < p.b.serviceMs : p.b.serviceMs < p.a.serviceMs)).length;
    const secondFaster = g.filter((p) => (p.rep % 2 === 0 ? p.b.serviceMs < p.a.serviceMs : p.a.serviceMs < p.b.serviceMs)).length;
    const untied = firstFaster + secondFaster;
    return { key, firstFaster, secondFaster, p: untied === 0 ? 1 : Math.min(1, 2 * Math.min(signTestP(firstFaster, untied), signTestP(secondFaster, untied))) };
  });
  items.sort((x, y) => x.p - y.p);
  const out: { key: string; firstFaster: number; secondFaster: number; p: number; limit: number }[] = [];
  for (const [i, it] of items.entries()) {
    const limit = LEAN_ALPHA / (items.length - i);
    if (it.p > limit) {
      break;
    }
    out.push({ ...it, limit });
  }
  return out;
}

function positionProblems(b: Run, rows: string[], name: string): string[] {
  return positionLeans(b, rows.filter((k) => !k.endsWith(':fresh'))).map(
    (l) => `${name}'s row ${l.key} has a position effect: the first compile of a pair was faster in ${l.firstFaster} and the second in ${l.secondFaster} untied pairs (two-sided p ${l.p.toFixed(4)}, Holm's limit ${l.limit.toFixed(4)}): calibrate again`,
  );
}

/** Two hosts: each row (fresh mode aside, which restarts every compile) must show both start orders. */
function startOrderProblems(run: Run, rows: string[]): string[] {
  if (pairingKind(run) !== 'two hosts') {
    return [];
  }
  if (!run.hostRestarts) {
    return ['the file does not record the hosts\' start order (an older result file)'];
  }
  const out: string[] = [];
  for (const key of rows) {
    const [doc, mode] = key.split(':');
    if (mode === 'fresh') {
      continue;
    }
    const firsts = new Set(run.hostRestarts.filter((r) => r.doc === doc && r.mode === mode).map((r) => r.order[0]));
    if (!(firsts.has('A') && firsts.has('B'))) {
      out.push(`${key}: the hosts started in one order only through the row`);
    }
  }
  return out;
}

export interface RemovesWork {
  /** A sample field that times the work removed, on both sides (one of REMOVES_WORK_TIMERS). */
  timer: string;
  /** --rows: rows to judge besides the timer's own list (empty: the list alone). Leaving one of the list out fails. */
  rows: string[];
  /** --pause0: the run made with --pause 0, required when the timer's entry says work moves past the result. */
  pause0?: Run | null;
  /** --pause0-band: its calibration; the main calibration when absent. */
  pause0Band?: Run | null;
}

export interface PairedOptions {
  aim: string[];
  band: Run | null;
  minPairs: number;
  useCpu: boolean;
  outputsMayDiffer: boolean;
  /** --preamble-outputs: the preamble format's output rule (samples.ts, samePreambleOutputs) in place of rule 1's hashes. */
  preambleOutputs?: boolean;
  /** The machine has no WSL, so no WSL load is reported. */
  noWsl?: boolean;
  /** The runs carry no power watcher's record (a system without one), so none is required. */
  noPower?: boolean;
  /** --removes-work: judge a change that only removes work. */
  removesWork?: RemovesWork | null;
  /** --guards: every row is a guard row; no gain is judged or claimed. */
  guards?: boolean;
  /** The named timers (REMOVES_WORK_TIMERS unless a test gives others). */
  timers?: Record<string, RemovesWorkTimer>;
  /** Internal: this run is the --pause 0 run of a change that moves work past the result. */
  pause0Run?: boolean;
  /**
   * A ledger judgment (shards.ts): every row the plan has, including those not measured or not judged yet. A guard row of
   * the family that is not in the run counts as p = 1 in Holm's correction, so a FAIL on the rows in hand is also a FAIL
   * of the complete run (Holm only ever rejects more when a p-value falls), and the family keeps its planned size.
   */
  plannedFamily?: string[];
  /** With plannedFamily: the aimed rows of the whole plan, which are not in the guard family whether or not they are in this run. */
  plannedAim?: string[];
  /**
   * The position check on the calibration (positionLeans): the first compile of a pair against the second, Holm over the
   * rows. A standing check of every calibration of a ledger (ledgerJudge.ts); for a plain result file --position-check.
   */
  positionCheck?: boolean;
}

/** The least pairs per row of a guard-only run: a band made from fewer is too wide to see a slowdown. */
export const GUARDS_MIN_PAIRS = 16;

/** Rule 4: the family level of Holm's correction over a run's guard rows. */
export const GUARD_ALPHA = 0.1;
/** Rule 4: a guard row whose wall median is past this many times its band fails whatever its sign test says. */
export const GUARD_FAR_BANDS = 3;

/**
 * Holm's step-down over the guard rows' one-sided p-values (B slower): sorted from the smallest, the row at rank i
 * (from 0) of m is held to alpha / (m - i), and the walk stops at the first row that is not clear (a p that is not a
 * number never is); every row after it is not clear either. Ties keep their order. Returns each row's limit and
 * whether it is clear.
 */
export function holmGuards(ps: Map<string, number>, alpha = GUARD_ALPHA): Map<string, { limit: number; clear: boolean }> {
  const sorted = [...ps].sort((x, y) => x[1] - y[1]);
  const out = new Map<string, { limit: number; clear: boolean }>();
  let stopped = false;
  sorted.forEach(([key, p], i) => {
    const limit = alpha / (sorted.length - i);
    stopped ||= !(p <= limit);
    out.set(key, { limit, clear: !stopped });
  });
  return out;
}

function argumentError(run: Run, o: PairedOptions): string | null {
  const rw = o.removesWork;
  if (o.guards) {
    if (o.aim.length > 0) {
      return '--guards has no aimed row: drop --aim (judge the aimed run of the change on its own)';
    }
    if (rw) {
      return '--guards and --removes-work are two routes: give one';
    }
    if (!o.band) {
      return '--guards needs a calibration (--band) of the same rows';
    }
  } else if (rw) {
    const timers = o.timers ?? REMOVES_WORK_TIMERS;
    if (!Object.hasOwn(timers, rw.timer)) {
      return `--removes-work takes a timer named for a change in REMOVES_WORK_TIMERS (${Object.keys(timers).join(', ')}), not ${rw.timer}`;
    }
    if (o.aim.length > 0) {
      return '--removes-work has no aimed row: drop --aim';
    }
    if (!o.band) {
      return '--removes-work needs a calibration (--band) of the same rows';
    }
    if (!o.useCpu) {
      return '--removes-work keeps the CPU check: drop --no-cpu';
    }
    if (o.outputsMayDiffer) {
      return '--removes-work keeps the outputs: drop --outputs-may-differ';
    }
  } else if (o.aim.length === 0) {
    return 'paired mode needs --aim (the rows the change aims at), or --removes-work';
  }
  if (o.preambleOutputs && o.outputsMayDiffer) {
    return '--preamble-outputs and --outputs-may-differ exclude each other';
  }
  if (o.preambleOutputs && !hasPreambleSwitch(run)) {
    return '--preamble-outputs judges only a run whose B side uses the preamble format (--ab \'{"preamble":"on"}\')';
  }
  if (!Number.isInteger(o.minPairs) || o.minPairs < 2) {
    return '--min-pairs needs a whole number of at least 2';
  }
  if (pairingKind(run) === 'unpaired') {
    return `${run.label} is not a paired run`;
  }
  return null;
}

export function judgePaired(run: Run, o: PairedOptions): Verdict {
  const lines: string[] = [];
  const failures: string[] = [];
  const error = argumentError(run, o);
  if (error) {
    return { pass: false, error, failures, lines };
  }
  const rw = o.removesWork ?? null;
  const entry = rw ? (o.timers ?? REMOVES_WORK_TIMERS)[rw.timer] : null;
  // The rows the change acts on: the timer's own list, and any the caller adds.
  const listed = rw && entry ? [...new Set([...entry.rows, ...rw.rows])] : [];
  const guards = Boolean(o.guards);
  const minPairs = rw ? Math.max(o.minPairs, REMOVES_WORK_MIN_PAIRS) : guards ? Math.max(o.minPairs, GUARDS_MIN_PAIRS) : o.minPairs;
  const noWsl = Boolean(o.noWsl);
  const noPower = Boolean(o.noPower);
  const twoHosts = pairingKind(run) === 'two hosts';
  const pairs = pairsOf(run.samples);
  const rows = [...new Set(pairs.map((p) => rowKey(p.doc, p.mode)))];

  const kinds: Record<string, FailureKind> = {};
  /** A failure; with a kind it is not a judged FAIL (see FailureKind). */
  const add = (msg: string, kind?: FailureKind) => {
    failures.push(msg);
    if (kind) {
      kinds[msg] = kind;
    }
  };
  const busy = busyStart(run, noWsl);
  if (busy) {
    add(`the run started busy or cannot show its start (${busy}): run again`, 'again');
  }
  const power = powerProblem(run, noPower);
  if (power) {
    add(`the run: ${power}: run again on mains`, 'again');
  }
  for (const m of startOrderProblems(run, rows)) {
    add(m, 'fault');
  }
  let cal: Map<string, CalibrationRow> | null = null;
  if (o.band) {
    cal = calibration(o.band);
    const again = new Set<string>();
    for (const m of calibrationProblems(o.band, run, rows, cal, noWsl, noPower, again, Boolean(o.positionCheck))) {
      add(m, again.has(m) ? 'again' : 'fault');
    }
  }
  let pause0: Verdict | null = null;
  if (rw && entry) {
    lines.push(`removes work: ${rw.timer}, ${entry.what}; ${run.machine.pauseMs === undefined ? 'pause not recorded' : `pause ${run.machine.pauseMs} ms`}${o.pause0Run ? ' (the --pause 0 run)' : ''}`);
    const left = rw.rows.length > 0 ? entry.rows.filter((k) => !rw.rows.includes(k)) : [];
    if (left.length > 0) {
      add(`--rows leaves out rows the change acts on (${left.join(', ')}); the timer's list is the least a run covers`, 'fault');
    }
    if (run.machine.pauseMs === undefined) {
      add('the run does not record its pause', 'fault');
    } else if (o.pause0Run && run.machine.pauseMs !== 0) {
      add(`the --pause 0 run was made with a pause of ${run.machine.pauseMs} ms`, 'fault');
    } else if (!o.pause0Run && entry.afterResult && run.machine.pauseMs === 0) {
      add('this is a --pause 0 run: give the default-pause run as --paired and this one as --pause0', 'fault');
    }
    if (!o.pause0Run && entry.afterResult && !rw.pause0) {
      add('the change moves work past the result: give its run made with --pause 0 as well (--pause0)', 'fault');
    }
    if (!o.pause0Run && rw.pause0) {
      pause0 = judgePaired(rw.pause0, { ...o, band: rw.pause0Band ?? o.band, removesWork: { timer: rw.timer, rows: rw.rows }, pause0Run: true });
      if (pause0.error) {
        return { pass: false, error: `the --pause 0 run: ${pause0.error}`, failures, lines };
      }
      for (const x of pause0.failures) {
        add(`the --pause 0 run: ${x}`, pause0.kinds?.[x]);
      }
    }
    for (const key of listed) {
      const n = pairs.filter((p) => rowKey(p.doc, p.mode) === key).length;
      if (n === 0) {
        add(`${key}: the change acts on this row, but the run has no pairs for it`, 'fault');
      }
      if (!cal?.has(key)) {
        add(`${key}: the calibration has no row for it (--removes-work takes no default band)`, 'fault');
      }
    }
  }
  lines.push(`paired run ${run.label} (${pairingKind(run)})${guards ? ', guard rows only' : ''}; bands from ${o.band ? `calibration ${o.band.label}` : 'no calibration (d = 10 % for every row)'}`);
  for (const [lifted, what] of [
    [!o.useCpu, "--no-cpu: the worker's CPU time is not required in every pair"],
    [o.outputsMayDiffer, '--outputs-may-differ: outputs are compared by PDF, page count and error lines only'],
    [o.preambleOutputs === true, "--preamble-outputs: the preamble format's rule (SyncTeX by path and line, problems and files read after the merge, the rest byte-identical)"],
    [noWsl, '--no-wsl: no WSL load is required at the start'],
    [noPower, '--no-power: no power readings are required'],
  ] as const) {
    if (lifted) {
      lines.push(`lifted: ${what}`);
    }
  }
  lines.push(
    `| row | ${rw ? 'acts on' : 'aimed'} | pairs (noisy) | B faster | p (B faster) | p (B slower) (Holm's limit) | wall (B - A) / A | CPU (B - A) / A | band wall / CPU | unseen below / caught above | same outputs |${rw ? ` ${rw.timer} A / B (B lower) |` : ''}${twoHosts ? ' blocks (B - A) / A |' : ''} verdict |`,
  );
  lines.push(`|---|---|---|---|---|---|---|---|---|---|---|${rw ? '---|' : ''}${twoHosts ? '---|' : ''}---|`);
  // Rule 1's comparison, or the preamble format's (--preamble-outputs).
  const same = o.preambleOutputs ? samePreambleOutputs : sameOutputs;
  // Outputs of the set-aside tries are compared too: a rare difference could hide in a busy try.
  for (const p of pairsOf(run.samples, true)) {
    const broken = brokenB(p);
    if (broken || (!o.outputsMayDiffer && !same(p))) {
      failures.push(`${rowKey(p.doc, p.mode)} try ${p.a.attempt ?? 0} of pair ${p.rep} (set aside): ${broken ?? 'outputs differ'}`);
    }
  }
  // A row the benchmark could not run is missing from the samples, so only the file's record shows it.
  for (const f of run.failedRows ?? []) {
    failures.push(`${f.doc}: the benchmark could not run this document's rows (${f.error})`);
  }
  const pct = (x: number) => (finite(x) ? `${r1(x)} %` : 'missing');
  // Rule 4's family: every row that is not aimed (with --guards and --removes-work, every row), its sign test the
  // same as the row's own below, corrected over the family with Holm's step-down.
  const guardP = new Map<string, number>();
  for (const key of rows) {
    if (!o.aim.includes(key)) {
      const { slower, faster } = signs(pairs.filter((p) => rowKey(p.doc, p.mode) === key));
      guardP.set(key, signTestP(slower, faster + slower));
    }
  }
  for (const key of o.plannedFamily ?? []) {
    if (!(o.plannedAim ?? o.aim).includes(key) && !guardP.has(key)) {
      guardP.set(key, 1);
    }
  }
  const holm = holmGuards(guardP);
  for (const key of rows) {
    const g: Pair[] = pairs.filter((p) => rowKey(p.doc, p.mode) === key);
    const n = g.length;
    const c = cal?.get(key);
    const d = c ?? { wall: 10, cpu: 10, blockWall: 10, blockCpu: 10 };
    const am = median(g.map((p) => p.a.serviceMs));
    // Two hosts: the blocks between restarts are the independent units, so the band also covers the calibration's
    // spread of block medians over the number of blocks in this row.
    const blocks = blocksOf(run, g);
    const nb = blocks.length;
    const bandWall = twoHosts ? Math.max((3 * d.wall) / Math.sqrt(n), (3 * d.blockWall) / Math.sqrt(nb)) : (3 * d.wall) / Math.sqrt(n);
    const bandCpu = twoHosts ? Math.max((3 * d.cpu) / Math.sqrt(n), (3 * d.blockCpu) / Math.sqrt(nb)) : (3 * d.cpu) / Math.sqrt(n);
    const blockText = twoHosts ? `${nb}: ${blockMedians(blocks, false, am).map((x) => `${x > 0 ? '+' : ''}${r1(x)}`).join(', ')} %` : '';
    const wall = median(g.map((p) => (100 * (p.b.serviceMs - p.a.serviceMs)) / am));
    const cpuMissing = g.filter((p) => !finite(p.a.jobCpuMs) || !finite(p.b.jobCpuMs)).length;
    const ac = median(g.map((p) => p.a.jobCpuMs ?? NaN));
    const cpu = cpuMissing === 0 ? median(g.map((p) => (100 * ((p.b.jobCpuMs as number) - (p.a.jobCpuMs as number))) / ac)) : NaN;
    // Ties count as neither: the sign tests run on the untied pairs.
    const { faster, slower, ties } = signs(g);
    const untied = faster + slower;
    const pFaster = signTestP(faster, untied);
    const pSlower = signTestP(slower, untied);
    const untiedText = `${untied} untied pair${untied === 1 ? '' : 's'}${ties > 0 ? `, ${ties} tie${ties === 1 ? '' : 's'}` : ''}`;
    const sameCount = g.filter(same).length;
    const broken = g.map(brokenB).filter((x): x is string => x !== null);
    const noisy = g.filter(isNoisy).length;
    const aimed = o.aim.includes(key);
    const actsOn = listed.includes(key);
    const why: string[] = [];
    const whyKinds = new Map<string, FailureKind>();
    /** A reason that is not a judged FAIL of the change. */
    const flag = (kind: FailureKind, msg: string) => {
      why.push(msg);
      whyKinds.set(msg, kind);
    };
    if (sameCount < n && !o.outputsMayDiffer) {
      why.push(`outputs differ in ${n - sameCount} of ${n} pairs`);
    }
    if (broken.length > 0) {
      why.push(`a side broken in ${broken.length} of ${n} pairs (${broken[0]})`);
    }
    if (o.useCpu && cpuMissing > 0) {
      flag('fault', `CPU time missing in ${cpuMissing} of ${n} pairs (a side ran without the probe or failed)`);
    }
    if (o.useCpu && cpuMissing === 0 && !finite(bandCpu)) {
      flag('fault', 'the calibration has no CPU times for this row');
    }
    if (!finite(bandWall) || !finite(wall)) {
      flag('fault', 'no wall-time band or median (a calibration or run without times for this row)');
    }
    if (o.preambleOutputs) {
      // The preamble format acts on the aimed rows only: there every B pass runs on a format; A never does.
      const aUsed = g.filter((p) => p.a.preambleUsed === true).length;
      if (aUsed > 0) {
        why.push(`A ran on a preamble format in ${aUsed} of ${n} pairs`);
      }
      const bUnused = aimed ? g.filter((p) => p.b.preambleUsed !== true) : [];
      if (bUnused.length > 0) {
        why.push(`B did not run on a preamble format in ${bUnused.length} of ${n} pairs (${bUnused[0].b.preambleFallback ?? 'no format, or not recorded'})`);
      }
    }
    if (aimed || actsOn || guards) {
      if (n < minPairs || n % 2 === 1) {
        flag('fault', `${n} pairs: at least ${minPairs}, an even number`);
      }
    }
    if (guards && twoHosts && !key.endsWith(':fresh') && nb < 4) {
      flag('fault', `${nb} restart block${nb === 1 ? '' : 's'}: a guard row of two hosts needs at least 4`);
    }
    if (guards && !c) {
      flag('fault', 'the calibration has no row for it (--guards takes no default band)');
    }
    if (aimed) {
      if (pFaster > 0.05) {
        why.push(`B faster in ${faster} of ${untiedText} (p ${pFaster.toFixed(3)})`);
      }
      if (!(wall < -bandWall)) {
        why.push(`wall ${r1(wall)} % is not below -${r1(bandWall)} %`);
      }
    } else {
      // Rule 4: past the band with a sign test clear after Holm's correction, or past 3 times the band.
      const h = holm.get(key) ?? { limit: 0, clear: false };
      const wallPast = wall > bandWall;
      const farPast = wall > GUARD_FAR_BANDS * bandWall;
      if ((wallPast && h.clear) || farPast) {
        why.push(
          `slower: wall +${r1(wall)} % past ${r1(bandWall)} % (B slower in ${slower} of ${untiedText}, p ${pSlower.toFixed(4)}, ` +
            `Holm's limit ${h.limit.toFixed(4)} over ${holm.size} guard row${holm.size === 1 ? '' : 's'}` +
            `${farPast ? `; past ${GUARD_FAR_BANDS} times its band, ${r1(GUARD_FAR_BANDS * bandWall)} %` : ''})`,
        );
      }
    }
    let timerText = '';
    if (rw) {
      const timerOf = (s: Sample): unknown => (s as unknown as Record<string, unknown>)[rw.timer];
      const missing = g.filter((p) => !finite(timerOf(p.a)) || !finite(timerOf(p.b))).length;
      if (missing > 0) {
        flag('fault', `${rw.timer} missing in ${missing} of ${n} pairs`);
        timerText = 'missing';
      } else {
        const ta = g.map((p) => timerOf(p.a) as number);
        const tb = g.map((p) => timerOf(p.b) as number);
        const lower = g.filter((_, i) => tb[i] < ta[i]).length;
        const higher = g.filter((_, i) => tb[i] > ta[i]).length;
        const ma = median(ta);
        const mb = median(tb);
        timerText = `${r1(ma)} / ${r1(mb)} ms (${lower} of ${n}; gain ${r1(ma - mb)} ms)`;
        // Ties count as neither: the sign tests run on the pairs where the timers differ.
        if (actsOn && signTestP(lower, lower + higher) > 0.05) {
          why.push(`${rw.timer} lower on B in only ${lower} of ${n} pairs (${lower + higher} untied)`);
        }
        // The wall time must show the timer's gain within the band; if it does not, the work may have moved out of
        // the timed code, where only the guard band would see it.
        const gainShare = (100 * (ma - mb)) / am;
        if (actsOn && gainShare > 0 && wall > -gainShare + bandWall) {
          why.push(`wall ${r1(wall)} % does not show the timer's gain of ${r1(gainShare)} % of A's time (at most ${r1(-gainShare + bandWall)} % with the band): the work may have moved out of the timed code`);
        }
        if (mb > ma || signTestP(higher, lower + higher) <= 0.05) {
          why.push(`${rw.timer} higher on B (median ${r1(mb)} against ${r1(ma)} ms; higher in ${higher} of ${n} pairs)`);
        }
      }
    }
    if (noisy * 2 > n) {
      flag('again', `${noisy} of ${n} pairs noisy: run again on a quiet machine`);
    }
    if (!c && !guards) {
      lines.push(`note: ${key} has no row in the calibration; d = 10 %`);
    }
    const verdict = why.length === 0 ? (aimed ? 'faster' : 'same') : `FAIL: ${why.join('; ')}`;
    if (why.length > 0) {
      const kindsHere = why.map((w) => whyKinds.get(w));
      add(`${key}: ${why.join('; ')}`, kindsHere.includes('fault') ? 'fault' : kindsHere.includes('again') ? 'again' : undefined);
    }
    // A guard row: its band (blind below), 3 times its band (caught above, whatever the signs) and its Holm limit.
    const unseen = aimed ? '-' : `${pct(bandWall)} / ${pct(GUARD_FAR_BANDS * bandWall)}`;
    const holmText = aimed ? '' : ` (${(holm.get(key)?.limit ?? NaN).toFixed(4)})`;
    lines.push(
      `| ${key} | ${aimed || actsOn ? 'yes' : ''} | ${n} (${noisy}) | ${faster} of ${untied}${ties > 0 ? ` (${ties} tied)` : ''} | ${pFaster.toFixed(3)} | ${pSlower.toFixed(3)}${holmText} | ${pct(wall)} | ${pct(cpu)} | ${pct(bandWall)} / ${pct(bandCpu)} | ${unseen} | ${sameCount}/${n} |${rw ? ` ${timerText} |` : ''}${twoHosts ? ` ${blockText} |` : ''} ${verdict} |`,
    );
  }
  if (holm.size > 0) {
    lines.push(
      `Guard rows: Holm's correction over ${holm.size} row${holm.size === 1 ? '' : 's'} at ${GUARD_ALPHA.toFixed(2)} for the family; a guard row also fails past ${GUARD_FAR_BANDS} times its band. CPU time is reported, not a witness.`,
      `A guard row's "unseen below" is the slowdown it would pass as "same"; past its "caught above" it fails whatever its signs, and between the two only when its p (B slower) is within its Holm limit.`,
    );
  }
  for (const a of o.aim) {
    if (!pairs.some((p) => rowKey(p.doc, p.mode) === a)) {
      add(`${a}: aimed, but the run has no pairs for it`, 'fault');
    }
  }
  // Fix 1k: pairs far outside the calibration's spread, listed for a person to look at; they change no verdict.
  if (cal) {
    const far = outlierPairs(pairs, cal, OUTLIER_MULTIPLE);
    if (far.length > 0) {
      lines.push(`note: ${far.length} pair${far.length === 1 ? '' : 's'} with |B - A| / A past ${OUTLIER_MULTIPLE} times the calibration's d (no verdict changes): ${far.slice(0, 10).map((f) => `${f.row} pair ${f.rep} ${f.pct} % (${f.multiple} d)`).join('; ')}${far.length > 10 ? `; and ${far.length - 10} more` : ''}`);
    }
  }
  if (pause0) {
    lines.push('', 'The --pause 0 run:', ...pause0.lines);
  }
  if (o.preambleOutputs) {
    lines.push(...breakEvenLines(run, pairs));
  }
  const v = verdict(failures, lines, kinds);
  if (guards && v.pass) {
    v.lines[v.lines.length - 1] = 'PASS (guards only: no gain is claimed)';
  }
  return v;
}

/** Whether a run's B side carries the preamble format's per-job switch (bench --ab '{"preamble":"on"}'). */
export function hasPreambleSwitch(run: Run): boolean {
  try {
    return (JSON.parse(run.machine.ab ?? '{}') as Record<string, unknown>).preamble === 'on';
  } catch {
    return false;
  }
}

/**
 * The passes after which a check pays for itself, as a range (the lower bound is the check's worker CPU, with the dump;
 * the upper bound is the engine host's CPU while it ran, which also holds the standby worker's start on this order, so
 * it is loose): "after at least X and at most Y passes". With no worker CPU there is only the upper bound.
 */
export function payBack(check: { cpuMs: number | null; processCpuMs: number }, savedPerPassMs: number): string {
  const atMost = Math.ceil(check.processCpuMs / savedPerPassMs);
  if (check.cpuMs === null) {
    return `it pays after at most ${atMost} passes (the host's CPU while the check ran, which also holds the standby worker's start; no worker CPU time was recorded for a lower bound)`;
  }
  const atLeast = Math.ceil(check.cpuMs / savedPerPassMs);
  return `it pays after at least ${atLeast} and at most ${Math.max(atLeast, atMost)} passes (the check's worker CPU, and the host's CPU while it ran, which also holds the standby worker's start, so the upper bound is loose)`;
}

/**
 * The preamble format's cost against its saving, per document with a recorded check (report only, no verdict): the
 * check's CPU (the worker CPU of its runs, else the engine host's CPU while it ran), the quick passes' CPU summed over
 * the row on each side with B's check added, and the break-even: the check's CPU over the median CPU saved per pass.
 */
export function breakEvenLines(run: Run, pairs: Pair[]): string[] {
  const out: string[] = [];
  for (const [doc, check] of Object.entries(run.preambleChecks ?? {})) {
    const g = pairs.filter((p) => p.doc === doc && p.mode === 'quick' && finite(p.a.jobCpuMs) && finite(p.b.jobCpuMs));
    const checkCpu = check.cpuMs ?? check.processCpuMs;
    if (check.stored === false) {
      out.push(`${doc}: no format was stored (${check.reason ?? 'no reason recorded'}): no saving to set the check against`);
      continue;
    }
    if (g.length === 0) {
      out.push(`${doc}: the check took ${r1(checkCpu)} ms of CPU; no quick pair with CPU times to set it against`);
      continue;
    }
    const sumA = g.reduce((n, p) => n + (p.a.jobCpuMs as number), 0);
    const sumB = g.reduce((n, p) => n + (p.b.jobCpuMs as number), 0) + checkCpu;
    const saved = median(g.map((p) => (p.a.jobCpuMs as number) - (p.b.jobCpuMs as number)));
    out.push(
      `${doc}: the check took ${r1(checkCpu)} ms of CPU${check.cpuMs === null ? ' (the host process CPU while it ran: the worker had no CPU time)' : ''}; over the row's ${g.length} quick passes A used ${r1(sumA)} ms and B ${r1(sumB)} ms with the check; ` +
        (saved > 0 ? `B saves ${r1(saved)} ms per pass (median), so ${payBack(check, saved)}` : 'B saves no CPU per pass, so it never pays'),
    );
  }
  return out.length > 0 ? ['', 'The preamble format, cost and saving (report only):', ...out] : [];
}

/** Ends the report: every failure listed (the run's own, the calibration's, the rows'), then PASS or FAIL. */
function verdict(failures: string[], lines: string[], kinds: Record<string, FailureKind> = {}): Verdict {
  if (failures.length > 0) {
    lines.push('', 'Failures:', ...failures.map((f) => `- ${f}`));
  }
  lines.push(failures.length === 0 ? 'PASS' : `FAIL (${failures.length})`);
  return { pass: failures.length === 0, failures, lines, kinds };
}

export function judgeUnpaired(a: Run, b: Run, a2: Run | null, allow: number, aim: string[]): Verdict {
  const lines: string[] = [];
  const failures: string[] = [];
  const kinds: Record<string, FailureKind> = {};
  if (!finite(allow) || allow < 0) {
    return { pass: false, error: '--allow needs a number', failures, lines };
  }
  for (const [r, f] of [...(a.failedRows ?? []).map((f) => [a, f] as const), ...(b.failedRows ?? []).map((f) => [b, f] as const)]) {
    failures.push(`${r.label}: ${f.doc}: the benchmark could not run this document's rows (${f.error})`);
  }
  const key = (s: Sample) => `${s.doc}|${s.mode}|${s.rep}`;
  const bByKey = new Map(kept(b.samples).map((s) => [key(s), s]));
  let diffs = 0;
  for (const s of kept(a.samples)) {
    const t = bByKey.get(key(s));
    if (t) {
      for (const f of ['pdfSha', 'auxSha', 'problemsSha', 'synctexSha', 'pages', 'errors'] as const) {
        if (s[f] !== t[f]) {
          diffs++;
          lines.push(`  ${key(s)}: ${f} ${String(s[f])} -> ${String(t[f])}`);
        }
      }
    }
  }
  if (diffs > 0) {
    failures.push(`${diffs} output differences`);
  }
  for (const r of [a, b]) {
    const badTail = kept(r.samples).filter((s) => s.pdfTail === false);
    if (badTail.length > 0) {
      failures.push(`${r.label}: ${badTail.length} PDFs have no %%EOF or startxref at their end (${key(badTail[0])})`);
    }
  }
  const byRow = (r: Run) => {
    const m = new Map<string, number>();
    for (const k of new Set(kept(r.samples).map((s) => rowKey(s.doc, s.mode)))) {
      m.set(k, median(kept(r.samples).filter((s) => rowKey(s.doc, s.mode) === k).map((s) => s.serviceMs)));
    }
    return m;
  };
  const ma = byRow(a);
  const mb = byRow(b);
  const m2 = a2 ? byRow(a2) : null;
  for (const k of aim) {
    if (!ma.has(k) || !mb.has(k)) {
      failures.push(`${k}: aimed, but ${!ma.has(k) ? a.label : b.label} has no such row`);
      kinds[failures[failures.length - 1]] = 'fault';
    }
  }
  lines.push(`A ${a.label}, B ${b.label}${a2 ? `, A2 ${a2.label}` : ''}; --allow ${allow} %`);
  lines.push('| row | aimed | A median ms | B median ms | (B - A) / A | drift (A2 - A) / A | verdict |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const [k, va] of ma) {
    const vb = mb.get(k);
    if (vb === undefined) {
      failures.push(`${k}: in ${a.label} but not in ${b.label}`);
      continue;
    }
    const change = (100 * (vb - va)) / va;
    const drift = m2?.has(k) ? (100 * ((m2.get(k) as number) - va)) / va : NaN;
    const aimed = aim.includes(k);
    let verdictText = 'same';
    if (change > allow) {
      verdictText = 'FAIL: slower';
    } else if (aimed) {
      const need = Math.max(allow, finite(drift) ? Math.abs(drift) : allow);
      if (finite(drift) && Math.abs(drift) > allow) {
        verdictText = 'FAIL: the machine drifted; run again';
      } else if (!(change < -need)) {
        verdictText = `FAIL: not faster by more than ${r1(need)} %`;
      } else {
        verdictText = 'faster';
      }
    }
    if (verdictText.startsWith('FAIL')) {
      failures.push(`${k}: ${verdictText}`);
      if (verdictText.includes('drifted')) {
        kinds[failures[failures.length - 1]] = 'again';
      }
    }
    lines.push(`| ${k} | ${aimed ? 'yes' : ''} | ${va} | ${vb} | ${r1(change)} % | ${finite(drift) ? `${r1(drift)} %` : '-'} | ${verdictText} |`);
  }
  return verdict(failures, lines, kinds);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--ledger')) {
    // A ledger of shards (ledgerJudge.ts): the loading is not needed by anything else, so it is loaded only here.
    void import('./ledgerJudge.js').then((m) => m.ledgerMain(argv));
    return;
  }
  const load = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Run;
  const calFile = option(argv, '--calibration', '');
  if (calFile) {
    const run = load(calFile);
    console.log(`calibration ${run.label}: d = median |B - A| / A per row (wall, job CPU), pairs; with two hosts, each restart block's median and d_block`);
    console.log('| row | pairs (noisy) | B faster / slower / tied | d wall % | d CPU % | band for 10 pairs, wall / CPU % | blocks (B - A) / A % | d_block wall / CPU % |');
    console.log('|---|---|---|---|---|---|---|---|');
    for (const [k, v] of calibration(run)) {
      console.log(`| ${k} | ${v.n} (${v.noisy}) | ${v.faster} / ${v.slower} / ${v.ties} | ${v.wall} | ${v.cpu} | ${r1((3 * v.wall) / Math.sqrt(10))} / ${r1((3 * v.cpu) / Math.sqrt(10))} | ${v.blocks.length}: ${v.blocks.join(', ')} | ${v.blockWall} / ${v.blockCpu} |`);
    }
    return;
  }
  const aim = option(argv, '--aim', '').split(',').filter(Boolean);
  const pairedFile = option(argv, '--paired', '');
  let result: Verdict;
  if (pairedFile) {
    const bandFile = option(argv, '--band', '');
    const timer = option(argv, '--removes-work', '');
    if (argv.includes('--after-result')) {
      console.error('--after-result is gone: the timer\'s entry in REMOVES_WORK_TIMERS says whether work moves past the result; give that run as --pause0');
      process.exit(2);
    }
    const pause0File = option(argv, '--pause0', '');
    const pause0BandFile = option(argv, '--pause0-band', '');
    result = judgePaired(load(pairedFile), {
      guards: argv.includes('--guards'),
      aim,
      band: bandFile ? load(bandFile) : null,
      minPairs: option(argv, '--min-pairs', 8, true),
      useCpu: !argv.includes('--no-cpu'),
      outputsMayDiffer: argv.includes('--outputs-may-differ'),
      preambleOutputs: argv.includes('--preamble-outputs'),
      noWsl: argv.includes('--no-wsl'),
      noPower: argv.includes('--no-power'),
      positionCheck: argv.includes('--position-check'),
      removesWork: timer
        ? {
            timer,
            rows: option(argv, '--rows', '').split(',').filter(Boolean),
            pause0: pause0File ? load(pause0File) : null,
            pause0Band: pause0BandFile ? load(pause0BandFile) : null,
          }
        : null,
    });
  } else {
    // The two files of an unpaired comparison: the arguments that are neither an option nor an option's value.
    const valued = new Set(['--allow', '--a2', '--aim', '--band', '--min-pairs', '--paired', '--calibration', '--removes-work', '--rows', '--pause0', '--pause0-band']);
    const files = argv.filter((x, i) => !x.startsWith('--') && !valued.has(argv[i - 1]));
    if (files.length !== 2) {
      console.error('give two result files (A and B), or --paired FILE');
      process.exit(2);
    }
    const a2File = option(argv, '--a2', '');
    result = judgeUnpaired(load(files[0]), load(files[1]), a2File ? load(a2File) : null, option(argv, '--allow', 5, true), aim);
  }
  if (result.error) {
    console.error(result.error);
    process.exit(2);
  }
  console.log(result.lines.join('\n'));
  process.exit(exitCodeOf(result));
}

if (require.main === module) {
  main();
}
