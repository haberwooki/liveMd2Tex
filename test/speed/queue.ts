// The queue of a timing window (test/speed/README.md): the whole list of runs as one script behind the
// hold, so that nothing waits for a person and nothing goes wrong in the middle without a trace. The first window
// lost 11 hours to memory, a calibration spent while the hold waited, a runner that stopped, a run started on
// battery, a stray test run that rebuilt a worktree, orphaned watchers and the midnight stop. The hold covers the
// start; the queue covers the rest:
//  - a time limit of twice its estimate on every step: on a timeout the queue ends the step and its children (the
//    power watcher and an outside helper too) and records it. A measure or an optional run that times out is recorded
//    and the queue goes on. A judged run that times out goes to its one rerun; a second timeout stops the queue;
//  - judging in the queue: compare.js runs after each judged run and its exit code says what happened:
//    1 a judged FAIL, which gets its one rerun with a fresh calibration, by itself; 3 run again (a busy start, power,
//    noisy pairs, drift), which measures again with a fresh calibration, at most twice, without using the rerun; 4 (or
//    2) a tool fault or a refused calibration, which stops the queue;
//  - the witness is read before judging: a missing field, or an early start on side A, stops that run as a tool fault
//    (it is void); an early start on side B in a row that does not allow it fails that half (the pass rule's one
//    rerun applies);
//  - the epoch: no step starts when the plan's epoch is not today's date (make the plan again in the sitting that
//    runs it), and no step starts when the data image staged in its worktree is not the one the plan expects;
//  - a calibration that is refused at its start (no result file) is measured again once, then the window stops;
//  - a calibration that the hold waited more than two minutes behind is run again before its test;
//  - the midnight rule: no pair crosses local midnight, so a step whose limit ends after 00:00 is not started and the
//    queue stops there (the next sitting goes on);
//  - the strays: an orphaned `tail -f`, a unit-test run, an earlier keep-awake, a battery-polling PowerShell watcher
//    or an outside helper stops the queue before the step that would meet it;
//  - the end: plain builds, suites and scans, run also when the queue stopped, so that the measuring builds do not stay
//    (the stop reason is kept; the epoch, midnight and image rules do not apply to them); the keep-awake ends with them;
//  - a heartbeat: one log line per step with its start, end and outcome, which can be read without stopping anything.
//
//   node out/test/speed/queue.js PLAN.json
//
// This is the whole-step queue, kept for old plans. Timing in batches that stop and resume (the ledger) is
// ledgerQueue.ts: node out/test/speed/queue.js plan|run|status|stop|verify|close LEDGER.
//
// The exit codes it reads: a step's 6 is the bench ending at a block because it was asked to (a stop file; the step is
// not a failure and not rerun: the queue stops there), and compare.js's 5 is a ledger judgment that is open (not every
// planned block in): never a PASS, so the queue stops there too.
//
// The plan is JSON (QueuePlan). The decisions are in runQueue, which takes its surroundings as an object so that a test
// can drive it with a fake clock and fake steps.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { epochDay, imageFiles, localDay } from './assets';
import { sha } from './common';
import { isMains, parsePowerReading, POWER_QUERY } from './power';
import type { Run } from './samples';
import { witnessProblems, type WitnessResult } from './standby';

export type StepKind = 'measure' | 'calibration' | 'judged' | 'optional' | 'end';

export interface QueueStep {
  name: string;
  kind: StepKind;
  /** The command and its arguments. */
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** The estimate, minutes; the time limit is twice it. */
  estimateMin: number;
  /** judged: the calibration step that is run (again, on a rerun) right before it. */
  calibration?: string;
  /** judged: compare.js's arguments after `--paired FILE` (`{cal}` stands for the calibration's result file). */
  judge?: string[];
  /**
   * Rows (doc:mode) where side B may start the next standby early (the follow and flag rows; test/speed/README.md,
   * "The witness"). Never side A.
   */
  earlyOnB?: string[];
  /** The data image this step needs staged in its worktree: the start of the index file's hash (the `dataSha` of a result file). */
  expectData?: string;
  /** Rows exempt from the early-start rule (doc:mode). */
  earlyExempt?: string[];
  /** Whether the witness is read for this step (its result file holds samples with a standbyEarly field). Default: judged steps. */
  witness?: boolean;
}

export interface QueuePlan {
  /** The heartbeat and the steps' outputs go here. */
  logFile: string;
  /** The frozen clock the plan's steps were given (--epoch), seconds as text; no step starts when its UTC day is not today's date. */
  epoch?: string;
  steps: QueueStep[];
}

export interface StepOutcome {
  name: string;
  kind: StepKind;
  outcome: string;
  /** Seconds. */
  seconds: number;
  resultFile?: string;
}

export interface HoldResult {
  ok: boolean;
  waitedMs: number;
  problems: string[];
}

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  /** The result file the step wrote (its output says `results: FILE`), if any. */
  resultFile: string | null;
}

/** What runQueue needs from its surroundings. */
export interface QueueEnv {
  now(): Date;
  /** Waits for the hold (memory, mains, strays, the lock) before a step; reports what it waited for and any problem. */
  hold(step: QueueStep): Promise<HoldResult>;
  run(step: QueueStep, timeoutMs: number): Promise<RunResult>;
  /** The witness of a result file: faults (the run is void) and failures (a half that fails); both empty: clean. */
  witness(resultFile: string, step: QueueStep): WitnessResult;
  /** Writes the timers table of a finished run's result file beside it (timers.js). Absent: not written. */
  report?(resultFile: string): void;
  /** The hash start of the data image staged in the step's worktree, or null when it cannot be read. Absent: not checked. */
  stagedData?(step: QueueStep): string | null;
  /** compare.js on a judged run: 0 PASS, 1 FAIL, 2 wrong arguments, 3 run again, 4 tool fault or refused calibration, 5 open (a ledger judgment not complete). */
  judge(step: QueueStep, resultFile: string, calibrationFile: string | null): Promise<{ code: 0 | 1 | 2 | 3 | 4 | 5; text: string }>;
  log(line: string): void;
}

export interface QueueSummary {
  outcomes: StepOutcome[];
  /** Why the queue stopped before its end, or null. */
  stopped: string | null;
  /** The steps never run. */
  notRun: string[];
}

/** A judged run that compare.js says to run again is measured again at most this many times (it does not use the rerun). */
export const MAX_REMEASURES = 2;

/** A calibration that waited this long behind the hold before its test is run again. */
export const SPENT_CALIBRATION_MS = 2 * 60 * 1000;

/** The time limit of a step: twice its estimate. */
export const limitMs = (step: Pick<QueueStep, 'estimateMin'>): number => 2 * step.estimateMin * 60 * 1000;

const sameLocalDay = (a: Date, b: Date): boolean => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Whether a step started at `now` could still be running after local midnight (its limit ends on another day). */
export function crossesMidnight(now: Date, step: Pick<QueueStep, 'estimateMin'>): boolean {
  return !sameLocalDay(now, new Date(now.getTime() + limitMs(step)));
}

const stamp = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
const dur = (s: number): string => (s >= 60 ? (Math.round(s) % 60 === 0 ? `${Math.round(s) / 60} min` : `${Math.floor(Math.round(s) / 60)} min ${Math.round(s) % 60} s`) : `${Math.round(s)} s`);

/** Runs the plan's steps in order and returns what happened. See the header for the rules. */
export async function runQueue(plan: QueuePlan, env: QueueEnv): Promise<QueueSummary> {
  const outcomes: StepOutcome[] = [];
  const calibrations = new Map<string, { file: string }>();
  const steps = plan.steps;
  const total = steps.length;
  const indexOf = (step: QueueStep) => steps.indexOf(step);
  let stopped: string | null = null;
  const beat = (step: QueueStep, what: string) => env.log(`${stamp(env.now())} [${indexOf(step) + 1}/${total}] ${step.name}: ${what}`);
  const record = (step: QueueStep, outcome: string, seconds: number, resultFile?: string) => {
    outcomes.push({ name: step.name, kind: step.kind, outcome, seconds: Math.round(seconds), ...(resultFile ? { resultFile } : {}) });
    beat(step, `end ${outcome} (${dur(seconds)})`);
  };

  /**
   * The rules before a step starts: the epoch's date, the staged image, the midnight rule, and the hold (midnight again
   * after it, which can wait up to 10 minutes). An end step skips all but the hold: it only restores plain builds.
   */
  const prepare = async (step: QueueStep): Promise<{ blocked?: string; waitedMs: number }> => {
    const end = step.kind === 'end';
    if (!end) {
      if (plan.epoch !== undefined && epochDay(plan.epoch) !== localDay(env.now())) {
        return { waitedMs: 0, blocked: `the plan's epoch is for ${epochDay(plan.epoch)} and today is ${localDay(env.now())} (make the plan again in the sitting that runs it)` };
      }
      if (step.expectData !== undefined && env.stagedData) {
        const got = env.stagedData(step);
        if (got === null || !got.startsWith(step.expectData)) {
          return { waitedMs: 0, blocked: `the data image staged in ${step.cwd ?? 'its worktree'} is ${got ?? 'unreadable'}, not ${step.expectData}` };
        }
      }
      if (crossesMidnight(env.now(), step)) {
        return { waitedMs: 0, blocked: 'its time limit ends after midnight (no pair may cross it)' };
      }
    }
    const held = await env.hold(step);
    if (!held.ok) {
      return { waitedMs: held.waitedMs, blocked: `the hold failed: ${held.problems.join('; ')}` };
    }
    if (!end && crossesMidnight(env.now(), step)) {
      return { waitedMs: held.waitedMs, blocked: 'its time limit ends after midnight once the hold had waited (no pair may cross it)' };
    }
    return { waitedMs: held.waitedMs };
  };
  /** The run itself, with its heartbeat lines. */
  const execute = async (step: QueueStep, label: string, waitedMs: number): Promise<{ run: RunResult; seconds: number }> => {
    beat(step, `${label}start (${step.kind}, limit ${dur(limitMs(step) / 1000)}${waitedMs > 1000 ? `, the hold waited ${dur(waitedMs / 1000)}` : ''})`);
    const t0 = env.now().getTime();
    const run = await env.run(step, limitMs(step));
    // The timers table of every finished run (peak memory, N's early timers, the witness counts), beside its result file.
    if (!run.timedOut && run.exitCode === 0 && run.resultFile !== null) {
      env.report?.(run.resultFile);
    }
    return { run, seconds: (env.now().getTime() - t0) / 1000 };
  };
  const finished = (r: RunResult): r is RunResult & { resultFile: string } => !r.timedOut && r.exitCode === 0 && r.resultFile !== null;

  /**
   * A calibration: prepare, run, keep its file. Null (and a stop) when it could not finish. A calibration the bench
   * refused at its start (no result file; exit 1, or 3 for power) goes back through the hold and starts once more
   *; a second refusal, or a calibration that ran and failed, stops the window.
   */
  const runCalibration = async (step: QueueStep, label: string): Promise<{ file: string } | null> => {
    for (let tries = 1; ; tries++) {
      const p = await prepare(step);
      if (p.blocked) {
        record(step, `${label}not started: ${p.blocked}`, 0);
        stopped = `${step.name}: ${p.blocked}`;
        return null;
      }
      const { run, seconds } = await execute(step, label, p.waitedMs);
      if (finished(run)) {
        record(step, `${label}ok`, seconds, run.resultFile);
        const kept = { file: run.resultFile };
        calibrations.set(step.name, kept);
        return kept;
      }
      if (run.exitCode === 6) {
        record(step, `${label}stopped by its stop file (exit 6)`, seconds);
        stopped = `${step.name} (a calibration) was stopped (exit 6)`;
        return null;
      }
      const why = run.timedOut ? 'timed out' : `exit ${String(run.exitCode)}${run.resultFile ? '' : ', no result file'}`;
      const refusedAtStart = !run.timedOut && run.resultFile === null && (run.exitCode === 1 || run.exitCode === 3);
      if (refusedAtStart && tries === 1) {
        record(step, `${label}refused at its start (${why}): it goes back to the hold and starts once more`, seconds);
        continue;
      }
      record(step, `${label}${why}`, seconds);
      stopped = `${step.name} (a calibration) ${why}${refusedAtStart ? ' again' : ''}`;
      return null;
    }
  };
  /** The witness faults and failures of a result, as one text. */
  const witnessText = (w: WitnessResult): string => [...w.faults, ...w.failures].join('; ');

  for (const step of steps) {
    if (stopped) {
      break;
    }
    if (step.kind === 'end') {
      continue;
    }
    if (step.kind === 'calibration') {
      await runCalibration(step, '');
      continue;
    }
    if (step.kind === 'measure' || step.kind === 'optional') {
      const p = await prepare(step);
      if (p.blocked) {
        record(step, `not started: ${p.blocked}`, 0);
        stopped = `${step.name}: ${p.blocked}`;
        break;
      }
      const { run, seconds } = await execute(step, '', p.waitedMs);
      if (run.timedOut) {
        record(step, 'timed out (recorded; the queue goes on)', seconds);
      } else if (run.exitCode === 6) {
        record(step, 'stopped by its stop file (exit 6)', seconds);
        stopped = `${step.name} was stopped (exit 6)`;
        break;
      } else if (run.exitCode !== 0) {
        record(step, `failed, exit ${String(run.exitCode)} (recorded; the queue goes on)`, seconds);
      } else {
        const w = step.witness && run.resultFile ? env.witness(run.resultFile, step) : { faults: [], failures: [] };
        record(step, w.faults.length + w.failures.length > 0 ? `tool fault in the witness: ${witnessText(w)}` : 'ok', seconds, run.resultFile ?? undefined);
      }
      continue;
    }
    // judged
    const calStep = steps.find((s) => s.name === step.calibration && s.kind === 'calibration');
    if (!calStep) {
      record(step, `plan error: ${step.calibration ?? 'no calibration'} is not a calibration step`, 0);
      stopped = `${step.name}: the plan names no calibration step`;
      break;
    }
    // A judged FAIL gets one rerun; a "run again" (3) is measured again at most MAX_REMEASURES times and uses no rerun.
    let reruns = 0;
    let remeasures = 0;
    // A test the bench refused at its start (no result file; exit 1: for example free memory under its own limit after
    // the hold) goes back to the hold once, with a fresh calibration, before it stops the window. It uses no rerun.
    let startRetries = 0;
    while (!stopped) {
      const label = reruns > 0 ? 'rerun: ' : remeasures > 0 ? 'again: ' : startRetries > 0 ? 'restart: ' : '';
      // The calibration right before its test: the one run in its turn, or a fresh one on a rerun, a new measurement or a restart.
      let cal = reruns > 0 || remeasures > 0 || startRetries > 0 ? null : (calibrations.get(calStep.name) ?? null);
      if (!cal) {
        cal = await runCalibration(calStep, label);
        if (!cal) {
          break;
        }
      }
      const p = await prepare(step);
      if (p.blocked) {
        record(step, `${label}not started: ${p.blocked}`, 0);
        stopped = `${step.name}: ${p.blocked}`;
        break;
      }
      // The hold waited too long behind the calibration: it is spent, and runs again before its test.
      if (p.waitedMs > SPENT_CALIBRATION_MS) {
        beat(step, `the calibration ${calStep.name} is spent (the hold waited ${dur(p.waitedMs / 1000)}): it runs again`);
        cal = await runCalibration(calStep, 'fresh: ');
        if (!cal) {
          break;
        }
      }
      const { run, seconds } = await execute(step, label, p.waitedMs);
      if (run.timedOut) {
        if (reruns >= 1) {
          record(step, 'timed out twice', seconds);
          stopped = `${step.name} timed out twice`;
          break;
        }
        beat(step, 'timed out: it goes to its one rerun with a fresh calibration');
        reruns++;
        continue;
      }
      if (!run.timedOut && run.exitCode === 6) {
        record(step, `${label}stopped by its stop file (exit 6)`, seconds);
        stopped = `${step.name} was stopped (exit 6)`;
        break;
      }
      if (!run.timedOut && run.exitCode === 3 && run.resultFile === null) {
        // The bench stopped itself for power (exit 3): run again, like compare.js's 3.
        if (remeasures >= MAX_REMEASURES) {
          record(step, `${label}power stop again after ${MAX_REMEASURES} new measurements`, seconds);
          stopped = `${step.name}: run again ${MAX_REMEASURES + 1} times (power)`;
          break;
        }
        beat(step, 'the bench stopped for power (exit 3): it measures again with a fresh calibration (the rerun is not used)');
        remeasures++;
        continue;
      }
      if (!run.timedOut && run.resultFile === null && run.exitCode === 1 && startRetries < 1) {
        record(step, `${label}refused at its start (exit 1, no result file): it goes back to the hold and starts once more with a fresh calibration`, seconds);
        startRetries++;
        continue;
      }
      if (!finished(run)) {
        record(step, `tool fault: exit ${String(run.exitCode)}${run.resultFile ? '' : ', no result file'}`, seconds);
        stopped = `${step.name} failed to run`;
        break;
      }
      const w = env.witness(run.resultFile, step);
      if (w.faults.length > 0) {
        record(step, `tool fault in the witness (the run is void, not judged): ${witnessText(w)}`, seconds, run.resultFile);
        stopped = `${step.name}: a tool fault in the witness`;
        break;
      }
      const verdict = await env.judge(step, run.resultFile, cal.file);
      if (verdict.code === 2 || verdict.code === 4) {
        record(step, `tool fault: compare.js ${verdict.code === 2 ? 'refused' : 'found a tool fault or refused the calibration'} (${verdict.text.split('\n')[0]})`, seconds, run.resultFile);
        stopped = `${step.name}: compare.js ${verdict.code === 2 ? 'refused the run' : 'reported a tool fault'}`;
        break;
      }
      if (verdict.code === 5) {
        // A ledger judgment with no failure and not every planned block in is no verdict, and never a PASS.
        record(step, `${label}open: not every planned block is in (compare.js exit 5): no verdict`, seconds, run.resultFile);
        stopped = `${step.name}: compare.js says the judgment is open`;
        break;
      }
      if (verdict.code === 3) {
        if (remeasures >= MAX_REMEASURES) {
          record(step, `${label}run again, still, after ${MAX_REMEASURES} new measurements`, seconds, run.resultFile);
          stopped = `${step.name}: compare.js said run again ${MAX_REMEASURES + 1} times`;
          break;
        }
        beat(step, `compare.js says run again (exit 3): it measures again with a fresh calibration (the rerun is not used; new measurement ${remeasures + 1} of ${MAX_REMEASURES})`);
        remeasures++;
        continue;
      }
      // A B early start where the row does not allow it fails the half, whatever compare.js says (the pass rule's
      // one rerun applies).
      const judged = verdict.code === 0 && w.failures.length > 0 ? 1 : verdict.code;
      const why = w.failures.length > 0 ? ` (witness: ${w.failures.join('; ')})` : '';
      if (judged === 0) {
        record(step, reruns > 0 ? 'PASS on its rerun' : 'PASS', seconds, run.resultFile);
        break;
      }
      if (reruns >= 1) {
        record(step, `FAIL on its rerun${why}`, seconds, run.resultFile);
        break;
      }
      beat(step, `FAIL${why}: it goes to its one rerun with a fresh calibration`);
      reruns++;
    }
  }

  const notRun = steps.filter((s) => s.kind !== 'end' && !outcomes.some((o) => o.name === s.name)).map((s) => s.name);
  // The end steps run also after a stop: the measuring builds must not stay. A stop keeps its reason.
  {
    for (const step of steps.filter((s) => s.kind === 'end')) {
      const p = await prepare(step);
      if (p.blocked) {
        record(step, `not started: ${p.blocked}`, 0);
        stopped = stopped ?? `${step.name}: ${p.blocked}`;
        break;
      }
      const { run, seconds } = await execute(step, '', p.waitedMs);
      record(step, run.timedOut ? 'timed out' : run.exitCode === 0 ? 'ok' : `failed, exit ${String(run.exitCode)}`, seconds);
    }
  }
  env.log(`${stamp(env.now())} queue ${stopped ? `stopped: ${stopped}` : 'finished'}; ${outcomes.length} outcomes${notRun.length > 0 ? `; not run: ${notRun.join(', ')}` : ''}`);
  return { outcomes, stopped, notRun };
}

// ---- the real surroundings --------------------------------------------------------------------------------------

export interface HoldConfig {
  /** The least free memory before a step, MiB (3,200 in the second window). */
  minFreeMiB: number;
  /** The folder whose existence means another measurement holds the machine (locks/timing); made for each step. */
  lockDir: string | null;
  /** Command-line patterns (regular expressions, case-insensitive) of stray processes that stop the queue. */
  strays: string[];
  /** How long the hold waits for memory before it gives up, ms. */
  waitMs: number;
  /** Whether a battery stops the queue (it does, except in a test). */
  requireMains: boolean;
  /**
   * The benchmark's own lock (../speed_runs/.measuring.lock): another living holder is waited for, like the lock folder, so
   * that a run of another session never turns a step of the queue into a failure.
   */
  measuringLock: string | null;
}

/** Who holds a lock file (JSON with a pid, as common.ts's takeLock writes it) if that process is alive, else null. */
export function lockHolder(file: string, alive: (pid: number) => boolean = pidAlive): string | null {
  if (!existsSync(file)) {
    return null;
  }
  try {
    const held = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number; label?: string };
    return typeof held.pid === 'number' && alive(held.pid) ? `${held.label ?? '?'} (pid ${held.pid})` : null;
  } catch {
    return null;
  }
}

/**
 * The timing lock's folder (the other sessions' sign that a measurement is running) is stale when its owner file,
 * queue.json, names a process that is no longer alive: a queue that was killed from outside could not remove it. Removes
 * the folder then and returns the dead pid; returns null when there is no folder, no owner file we wrote, or a live owner.
 */
export function clearStaleTimingLock(dir: string, alive: (pid: number) => boolean = pidAlive): number | null {
  const owner = path.join(dir, 'queue.json');
  if (!existsSync(owner)) {
    return null;
  }
  try {
    const held = JSON.parse(readFileSync(owner, 'utf8')) as { pid?: number };
    if (typeof held.pid !== 'number' || held.pid === process.pid || alive(held.pid)) {
      return null;
    }
    rmSync(dir, { recursive: true, force: true });
    return held.pid;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const DEFAULT_STRAYS = ['tail([.]exe)?"? +-f', 'mocha', 'setthreadexecutionstate', 'win32_battery', 'speedhelper'];

/** The running processes as "pid ppid command line", lower-cased (Windows: Get-CimInstance Win32_Process; elsewhere: ps). */
export function processLines(): string[] {
  const r =
    process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }'], { encoding: 'utf8', windowsHide: true })
      : spawnSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' });
  return (r.stdout ?? '').split(String.fromCharCode(10)).map((l) => l.trim().toLowerCase()).filter(Boolean);
}

/**
 * The queue's own process, its parents up the chain (the shell that started it may name a pattern in its own command
 * line) and its children down (its own keep-awake).
 */
export function ownProcesses(lines: string[], pid: number): Set<number> {
  const parentOf = new Map<number, number>();
  for (const line of lines) {
    const [p, pp] = line.split(' ').map(Number);
    if (Number.isFinite(p) && Number.isFinite(pp)) {
      parentOf.set(p, pp);
    }
  }
  const own = new Set<number>();
  for (let at: number | undefined = pid; at !== undefined && at > 0 && !own.has(at); at = parentOf.get(at)) {
    own.add(at);
  }
  // The queue's own descendants (not those of its parents, which would take in everything the user started).
  const below = new Set<number>([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [p, pp] of parentOf) {
      if (below.has(pp) && !below.has(p)) {
        below.add(p);
        grew = true;
      }
    }
  }
  return new Set([...own, ...below]);
}

/**
 * The strays among `lines` ("pid ppid command line"): a process whose command line matches a pattern (a regular
 * expression, case-insensitive) and is not in `own`.
 */
export function findStrays(lines: string[], patterns: string[], own: Set<number>): string[] {
  const out: string[] = [];
  const regexes = patterns.map((p) => ({ p, re: new RegExp(p, 'i') }));
  for (const line of lines) {
    const pid = Number(line.split(' ')[0]);
    if (own.has(pid)) {
      continue;
    }
    const command = line.split(' ').slice(2).join(' ');
    const hit = regexes.find(({ re }) => re.test(command));
    if (hit) {
      out.push(`${hit.p}: ${line.slice(0, 120)}`);
    }
  }
  return out;
}

export function powerNow(): number | null {
  // LIVEMD2TEX_SPEED_POWER_OVERRIDE (mains, battery) stands in for the reading, for the dry run (as in measure.sh).
  const override = process.env.LIVEMD2TEX_SPEED_POWER_OVERRIDE;
  if (override) {
    return override === 'battery' ? 1 : 2;
  }
  if (process.platform !== 'win32') {
    return null;
  }
  const r = spawnSync('powershell', ['-NoProfile', '-Command', POWER_QUERY], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return parsePowerReading(r.stdout ?? '');
}

/** Ends a process and its children (the power watcher and an outside helper are children of the step). */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

export class RealEnv implements QueueEnv {
  constructor(
    private readonly plan: QueuePlan,
    private readonly hold_: HoldConfig,
    private readonly judgeCmd: string[] = [process.execPath, path.join(__dirname, 'compare.js')],
  ) {}

  private readonly started = Date.now();

  /** The clock; LIVEMD2TEX_QUEUE_NOW (an ISO time) starts it at that time, for the dry run of the midnight rule. */
  now(): Date {
    const fake = process.env.LIVEMD2TEX_QUEUE_NOW;
    return fake ? new Date(Date.parse(fake) + (Date.now() - this.started)) : new Date();
  }

  log(line: string): void {
    console.log(line);
    mkdirSync(path.dirname(this.plan.logFile), { recursive: true });
    appendFileSync(this.plan.logFile, `${line}\n`);
  }

  async hold(): Promise<HoldResult> {
    const t0 = Date.now();
    const problems: string[] = [];
    const h = this.hold_;
    if (h.requireMains && !isMains(powerNow())) {
      return { ok: false, waitedMs: 0, problems: ['the machine is on battery'] };
    }
    const lines = processLines();
    const strays = findStrays(lines, h.strays, ownProcesses(lines, process.pid));
    if (strays.length > 0) {
      return { ok: false, waitedMs: 0, problems: [`stray processes: ${strays.slice(0, 3).join(' | ')}`] };
    }
    // Memory: waited for, up to the limit (programs closed beforehand, not waited out).
    while (os.freemem() / 1048576 < h.minFreeMiB) {
      if (Date.now() - t0 > h.waitMs) {
        problems.push(`${Math.round(os.freemem() / 1048576)} MiB free, under ${h.minFreeMiB}, after ${Math.round(h.waitMs / 1000)} s`);
        return { ok: false, waitedMs: Date.now() - t0, problems };
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    while (h.measuringLock && lockHolder(h.measuringLock) !== null) {
      if (Date.now() - t0 > h.waitMs) {
        return { ok: false, waitedMs: Date.now() - t0, problems: [`the measuring lock is held by ${lockHolder(h.measuringLock)}`] };
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    if (h.lockDir) {
      while (existsSync(h.lockDir)) {
        const dead = clearStaleTimingLock(h.lockDir);
        if (dead !== null) {
          this.log(`${stamp(this.now())} the timing lock was left by a queue (pid ${dead}) that is no longer running: removed`);
          break;
        }
        if (Date.now() - t0 > h.waitMs) {
          return { ok: false, waitedMs: Date.now() - t0, problems: [`${h.lockDir} is held by another measurement`] };
        }
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    return { ok: true, waitedMs: Date.now() - t0, problems: [] };
  }

  /**
   * Runs the step. When the benchmark's own lock was taken by another session between the hold and the bench's start
   * (the run says so and exits at once), the step waits for the hold again and starts again, up to 3 tries: that is a
   * race with another measurement, not a failure of the step. The time limit counts the time the step ran, not the hold's waits.
   */
  async run(step: QueueStep, timeoutMs: number): Promise<RunResult> {
    let used = 0; // the time the step ran; the hold's waits between tries do not count against its limit
    let last: RunResult & { contended: boolean } = { exitCode: -1, timedOut: false, resultFile: null, contended: false };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const t0 = Date.now();
      last = await this.runOnce(step, Math.max(1000, timeoutMs - used));
      used += Date.now() - t0;
      if (!last.contended || last.timedOut) {
        break;
      }
      this.log(`${stamp(this.now())} ${step.name}: another measurement took the lock first (try ${attempt} of 3); waiting for the hold`);
      const held = await this.hold();
      if (!held.ok) {
        break;
      }
    }
    return { exitCode: last.exitCode, timedOut: last.timedOut, resultFile: last.resultFile };
  }

  private runOnce(step: QueueStep, timeoutMs: number): Promise<RunResult & { contended: boolean }> {
    const lockDir = this.hold_.lockDir;
    if (lockDir) {
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(path.join(lockDir, 'queue.json'), JSON.stringify({ step: step.name, pid: process.pid, since: new Date().toISOString() }));
    }
    const logPath = path.join(path.dirname(this.plan.logFile), `${step.name}.log`);
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, '');
    return new Promise<RunResult & { contended: boolean }>((resolve) => {
      const child = spawn(step.cmd[0], step.cmd.slice(1), { cwd: step.cwd, env: { ...process.env, ...step.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      let resultFile: string | null = null;
      let timedOut = false;
      let contended = false;
      const onData = (d: Buffer) => {
        const text = d.toString('utf8');
        appendFileSync(logPath, text);
        if (text.includes('another measurement holds the lock')) {
          contended = true;
        }
        const m = /^results: (.+\.json)\s*$/m.exec(text);
        if (m) {
          resultFile = path.resolve(step.cwd ?? process.cwd(), m[1]);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) {
          killTree(child.pid);
        }
      }, timeoutMs);
      const finish = (exitCode: number | null) => {
        clearTimeout(timer);
        if (lockDir) {
          rmSync(lockDir, { recursive: true, force: true });
        }
        resolve({ exitCode, timedOut, resultFile, contended: contended && exitCode !== 0 });
      };
      child.on('error', () => finish(-1));
      child.on('close', (code) => finish(code));
    });
  }

  witness(resultFile: string, step: QueueStep): WitnessResult {
    const run = JSON.parse(readFileSync(resultFile, 'utf8')) as Run;
    return witnessProblems(run, { earlyOnB: step.earlyOnB, exempt: step.earlyExempt });
  }

  /** RESULT.timers.txt beside the result file; a failure to write it never changes a verdict. */
  report(resultFile: string): void {
    try {
      const r = spawnSync(process.execPath, [path.join(__dirname, 'timers.js'), resultFile], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      writeFileSync(`${resultFile.replace(/\.json$/, '')}.timers.txt`, `${r.stdout ?? ''}${r.stderr ?? ''}`);
    } catch {
      // the table is a report, not a rule
    }
  }

  /** The hash start of the image staged in the step's worktree (dist/data), as bench.js records it in `dataSha`. */
  stagedData(step: QueueStep): string | null {
    try {
      return sha(readFileSync(imageFiles(path.join(path.resolve(step.cwd ?? process.cwd()), 'dist', 'data')).index));
    } catch {
      return null;
    }
  }

  judge(step: QueueStep, resultFile: string, calibrationFile: string | null): Promise<{ code: 0 | 1 | 2 | 3 | 4 | 5; text: string }> {
    const args = ['--paired', resultFile, ...(step.judge ?? []).map((a) => (a === '{cal}' ? (calibrationFile ?? '') : a))];
    const r = spawnSync(this.judgeCmd[0], [...this.judgeCmd.slice(1), ...args], { encoding: 'utf8', windowsHide: true });
    const code = r.status === 0 ? 0 : r.status === 1 ? 1 : r.status === 3 ? 3 : r.status === 4 ? 4 : r.status === 5 ? 5 : 2;
    const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    try {
      writeFileSync(`${resultFile.replace(/\.json$/, '')}.compare.txt`, text);
    } catch {
      // the verdict still counts
    }
    return Promise.resolve({ code, text });
  }
}

/** The keep-awake: a PowerShell child that holds the system awake until the queue ends it (or its parent is gone). */
export function startKeepAwake(): { stop(): void } | null {
  if (process.platform !== 'win32') {
    return null;
  }
  const script = `Add-Type -Name Awake -Namespace Q -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { [Q.Awake]::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep -Seconds 30 }`;
  const child = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', windowsHide: true });
  process.on('exit', () => child.kill());
  return { stop: () => void child.kill() };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] && ['plan', 'run', 'status', 'stop', 'verify', 'close', 'pause-check'].includes(argv[0])) {
    // The batched queue (ledgerQueue.ts); loaded here only, so the whole-step queue does not carry it.
    process.exitCode = await (await import('./ledgerQueue.js')).ledgerCli(argv);
    return;
  }
  const planFile = argv.find((a) => !a.startsWith('--'));
  if (!planFile) {
    console.error('usage: queue.js PLAN.json');
    process.exit(2);
  }
  const loaded = JSON.parse(readFileSync(planFile, 'utf8')) as QueuePlan & { hold?: Partial<HoldConfig>; keepAwake?: boolean };
  const hold: HoldConfig = { minFreeMiB: 3200, lockDir: null, strays: DEFAULT_STRAYS, waitMs: 10 * 60 * 1000, requireMains: true, measuringLock: null, ...loaded.hold };
  const awake = loaded.keepAwake === false ? null : startKeepAwake();
  try {
    const summary = await runQueue(loaded, new RealEnv(loaded, hold));
    process.exitCode = summary.stopped ? 1 : 0;
  } finally {
    awake?.stop();
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
