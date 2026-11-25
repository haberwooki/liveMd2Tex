// The batched queue of a speed ledger (test/speed/README.md, "Measuring speed in batches"). Timing runs in batches of at most
// 20 minutes that can be stopped at any time and picked up on any later day, with nothing lost beyond the block in
// progress, and far less total quiet time than the whole-step queue (queue.ts, which stays for old plans).
//
//   node out/test/speed/queue.js plan   --base DIR --n DIR --p DIR --out LEDGER [--pairs 16] [--aimed-pairs 8] [--pause 1000]
//                                       [--cal-fresh 4] [--pool-hours 24] [--rerun rows|whole] [--judgments a,b]
//                                       [--pause-validation | --pause-validated LEDGER_OF_THE_VALIDATION]
//   node out/test/speed/queue.js run    LEDGER [--batch-min 20] [--for MIN | --until HH:MM]
//   node out/test/speed/queue.js status LEDGER [--json]
//   node out/test/speed/queue.js stop   LEDGER            (writes LEDGER/STOP; `run` ends within about 10 s, losing the block in progress)
//   node out/test/speed/queue.js verify LEDGER            (the build identity against the plan; the blocks in; void blocks; stray benches)
//   node out/test/speed/queue.js close  LEDGER            (the end steps: plain builds, unit tests, marker scans; once, when the window is over)
//   node out/test/speed/queue.js pause-check LEDGER --against CAL.json...   (the 250 ms pause's validation)
//
// Stopping: a STOP file or Ctrl-C (SIGINT, SIGBREAK) makes `run` end the shard's whole process tree at once, remove the
// lock folder and the keep-awake, write the stop event and exit; the bench would only end at the end of its block.
// Nothing runs on a stop that a later `run` could not do: no end step. Resuming is `run` again: it reads the journals,
// works out which blocks are in, and starts each row from the carried state the journal holds for it.
//
// The loop takes its surroundings as an object (LedgerEnv) so a test can drive it with a fake clock and fake shards
// that write real journals.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, openSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { atomicWrite, median } from './common';
import { calibration, leanRows, positionLeans } from './compare';
import { cellsOf, checkFor, judgeJudgment, judgmentsOf, plannedBlocks, type JudgmentResult } from './ledgerJudge';
import { cellEstimate, GROUPS, makePlan, readPlan, rerunCells, rerunJudgment, type Cell, type JudgmentPlan, type LedgerPlan } from './ledgerPlan';
import { appendEvent, MIN_CAL_BLOCKS, mergeShards, reconcile, readEvents, carryOf, blockKey, shardId, stopPath, journalPath, type LedgerEvent, type Reconciled, type Role } from './shards';
import { DEFAULT_STRAYS, killTree, lockHolder, RealEnv, startKeepAwake, type HoldResult } from './queue';
import type { Carry } from './journal';
import { blocksOfReps } from './ledgerPlan';

/** A batch is at most this many minutes of estimated time. */
export const BATCH_MIN = 20;
/** A shard's limit is this many times its estimate, at most SHARD_LIMIT_MAX_MIN (design 4.5). */
export const SHARD_LIMIT_FACTOR = 1.5;
export const SHARD_LIMIT_MAX_MIN = 30;
/** A row's blocks are measured again at most this many times after a rule voided them (a calibration that leans, a noisy test). */
export const MAX_REPLACEMENTS = 2;
/** Less than this many minutes before local midnight, a batch waits for the new day instead of shrinking (no pair may cross it). */
export const MIN_USEFUL_MIN = 5;

// ---- shards and batches --------------------------------------------------------------------------------------------

export interface ShardSpec {
  id: string;
  judgment: string;
  role: Role;
  gen: number;
  docs: string[];
  modes: string[];
  blocks: [number, number];
  cells: string[];
  estMin: number;
  worktree: 'base' | 'n' | 'p';
}

/** One row's missing blocks that run together (a contiguous run), with their estimate. */
interface Unit {
  cell: Cell;
  mode: string;
  blocks: number[];
  perBlockMin: number;
}

export interface Batch {
  shards: ShardSpec[];
  estMin: number;
  /** Why it stops where it does: 'full' (the limit), 'end' (nothing left that is eligible), 'midnight', or 'wait' (no shard: the first bundle fits a whole batch but not the time left, so it waits). */
  reason: 'full' | 'end' | 'midnight' | 'wait';
}

/** The time limit of a shard, ms: 1.5 times its estimate plus 2 min, at most the maximum, and at most the time to local midnight less 1 min. */
export function shardLimitMs(estMin: number, minToMidnight: number): number {
  return Math.max(60000, Math.min(Math.min(SHARD_LIMIT_MAX_MIN, estMin * SHARD_LIMIT_FACTOR + 2), minToMidnight - 1) * 60000);
}

/** The minutes to the next local midnight. */
export const minutesToMidnight = (now: Date): number => (new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime()) / 60000;

/** The median minutes one block of a row has taken so far (journal times), or null. */
function measuredBlockMin(rec: Reconciled, judgment: string, role: Role, doc: string, mode: string): number | null {
  const ms = [...rec.done.values()].filter((d) => d.judgment === judgment && d.role === role && d.line.doc === doc && d.line.mode === mode).map((d) => d.line.endedAt - d.line.startedAt);
  return ms.length > 0 ? median(ms) / 60000 : null;
}

/** The missing blocks of a cell's rows, as runs, in the cell's modes. */
function missingUnits(plan: LedgerPlan, j: JudgmentPlan, rec: Reconciled, c: Cell): Unit[] {
  const reps = c.role === 'cal' ? j.calReps : j.testReps;
  const out: Unit[] = [];
  const nBlocks = c.blocks[1] - c.blocks[0] + 1;
  const modes = j.modes.filter((m) => !c.modes || c.modes.includes(m));
  for (const mode of modes) {
    // A top-up the queue planned goes past the blocks the plan has for the row (its repetitions continue from the last block).
    const n = c.modes ? c.blocks[1] + 1 : blocksOfReps(reps[mode], plan.restartEvery);
    const missing: number[] = [];
    for (let b = c.blocks[0]; b <= Math.min(c.blocks[1], n - 1); b++) {
      if (!rec.done.has(blockKey(c.judgment, c.role, c.doc, mode, b))) {
        missing.push(b);
      }
    }
    // Contiguous runs: a done block between two missing ones splits them (the carried state of a row comes from the block before the run).
    let run: number[] = [];
    for (const b of missing) {
      if (run.length > 0 && b !== run[run.length - 1] + 1) {
        out.push({ cell: c, mode, blocks: run, perBlockMin: 0 });
        run = [];
      }
      run.push(b);
    }
    if (run.length > 0) {
      out.push({ cell: c, mode, blocks: run, perBlockMin: 0 });
    }
    const planned = c.estMin / Math.max(1, nBlocks) / modes.length;
    const m = measuredBlockMin(rec, c.judgment, c.role, c.doc, mode);
    for (const u of out.filter((x) => x.cell === c && x.mode === mode)) {
      u.perBlockMin = m ?? planned;
    }
  }
  return out;
}

export interface JudgmentState {
  name: string;
  status: 'not started' | 'open' | 'pass' | 'fail' | 'rerun pending' | 'pass on rerun' | 'tool fault' | 'run again';
  result: JudgmentResult;
  /** Rows that failed in the judgment's first run and have a rerun planned or done, and rows whose FAIL stands. */
  failedRows: string[];
  standing: string[];
  cleared: string[];
  /** Rows that failed and have no rerun planned yet. */
  needRerun: string[];
}

/**
 * The state of each base judgment, derived from the files: its own judgment (rows judged when complete), and its
 * reruns. A rerun judgment's FAIL on a row means the row's FAIL stands; a row that failed and passes its rerun is
 * cleared. A judgment is settled (fail) when a FAIL stands: the queue then measures no more of its rows, but says
 * "settled FAIL on rows measured k of m" and never prints PASS for it.
 */
export function judgmentStates(ledger: string, plan: LedgerPlan, rec: Reconciled, events: LedgerEvent[], now: Date): Map<string, JudgmentState> {
  const judgments = judgmentsOf(plan, events);
  const out = new Map<string, JudgmentState>();
  for (const base of Object.values(plan.judgments)) {
    const r0 = judgeJudgment(ledger, plan, base.name, { now, rec, events, judgments });
    const reruns = Object.values(judgments).filter((x) => x.rerunOf === base.name);
    const covered = new Set(reruns.flatMap((x) => x.rows ?? []));
    const rr = reruns.map((x) => ({ j: x, r: judgeJudgment(ledger, plan, x.name, { now, rec, events, judgments }) }));
    const failedRows = [...new Set([...r0.failedRows, ...(events.filter((e) => e.type === 'rerun-planned' && (e.judgment as JudgmentPlan).rerunOf === base.name).flatMap((e) => (e.failedRows as string[]) ?? []))])];
    const standing = rr.flatMap(({ j, r }) => r.failedRows.filter((k) => (j.rows ?? []).includes(k)));
    const cleared = rr.flatMap(({ j, r }) => (j.rows ?? []).filter((k) => failedRows.includes(k) && r.rowsJudged.includes(k) && !r.failedRows.includes(k)));
    const needRerun = r0.failedRows.filter((k) => !covered.has(k));
    const complete = r0.rowsJudged.length === r0.rowsPlanned.length;
    const calOnly = base.roles !== undefined && !base.roles.includes('test');
    // A FAIL with no row of its own (a set-aside try whose outputs differ) has no rerun: it stands.
    const extraFail = r0.code === 1 && r0.failedRows.length === 0;
    let status: JudgmentState['status'];
    if (calOnly) {
      status = r0.blocks.cal[1] > 0 && r0.blocks.cal[0] >= r0.blocks.cal[1] ? 'pass' : r0.blocks.cal[0] === 0 ? 'not started' : 'open';
    } else if (r0.code === 4 || rr.some((x) => x.r.code === 4)) {
      status = 'tool fault';
    } else if (standing.length > 0 || extraFail) {
      status = 'fail';
    } else if (needRerun.length > 0 || failedRows.some((k) => !cleared.includes(k))) {
      status = 'rerun pending';
    } else if (complete && (r0.code === 0 || r0.code === 1)) {
      status = failedRows.length > 0 ? 'pass on rerun' : 'pass';
    } else if (r0.code === 3) {
      status = 'run again';
    } else if (r0.blocks.test[0] === 0 && r0.blocks.cal[0] === 0) {
      status = 'not started';
    } else {
      status = 'open';
    }
    out.set(base.name, { name: base.name, status, result: r0, failedRows, standing, cleared, needRerun });
  }
  return out;
}

/**
 * The next batch: the eligible cells in order (reruns ahead of the plan; nothing of a judgment that is settled), their missing runs of blocks packed into shards of
 * one judgment and role (documents and modes that share a block range run in one process), up to `limitMin` of estimate
 * counting `plan.shardOverheadMin` for each shard. A unit that does not fit is cut to the blocks that do (one at least),
 * and the batch ends there, so the order of the plan is the order of the measuring. `fullMin` is the limit of a whole batch
 * before the time left (midnight, the end of the run) cut it: a bundle the queue planned that fits `fullMin` but not `limitMin`
 * is not cut, and the batch is empty with reason 'wait'.
 */
export function nextBatch(ledger: string, plan: LedgerPlan, rec: Reconciled, events: LedgerEvent[], states: Map<string, JudgmentState>, limitMin: number, now: Date, fullMin?: number): Batch {
  const judgments = judgmentsOf(plan, events);
  const cells = cellsOf(plan, events);
  const baseOf = (name: string) => judgments[name]?.rerunOf ?? name;
  const priority = (c: Cell) => (judgments[c.judgment]?.rerunOf ? 0 : 1);
  const order = [...cells].sort((a, b) => priority(a) - priority(b) || a.seq - b.seq);
  const units: Unit[] = [];
  for (const c of order) {
    const j = judgments[c.judgment];
    const st = states.get(baseOf(c.judgment));
    if (!j || !st || ['pass', 'fail', 'pass on rerun', 'tool fault'].includes(st.status)) {
      continue;
    }
    units.push(...missingUnits(plan, j, rec, c));
  }
  const shards: ShardSpec[] = [];
  let est = 0;
  let reason: Batch['reason'] = 'end';
  const gens = new Map<string, number>();
  const genOf = (judgment: string, role: Role, doc: string) => {
    const k = `${judgment}|${role}|${doc}`;
    if (!gens.has(k)) {
      gens.set(k, Math.max(-1, ...rec.shards.filter((s) => s.judgment === judgment && s.role === role && (s.read.header.cells ?? []).some((cid) => cid.includes(`.${doc}.`))).map((s) => s.gen)) + 1);
    }
    return gens.get(k) as number;
  };
  // Units that follow each other with the same judgment, role and block range run as one process (the plan's order has the
  // calibration of a group of documents, then its test, so these are the neighbours); a unit that does not fit is cut to
  // the blocks that do, and the batch ends there.
  let groups: Unit[][] = [];
  let stoppedEarly = false;
  // A row's calibration and test stay in one batch: the calibration is fresh for a test of its own batch only (shards.ts,
  // poolCalibration). So the units go in bundles (a judgment's calibration of a group of documents with its test), and a
  // bundle that does not fit in what is left of the batch waits for the next one. A bundle alone in an empty batch that is
  // still too long is cut, as before.
  const addUnit = (u: Unit, mayCut: boolean): boolean => {
    const last = groups.at(-1);
    const joins = last !== undefined && sameShard(last[0], u);
    const overhead = joins ? 0 : plan.shardOverheadMin;
    const fit = Math.floor((limitMin - est - overhead) / Math.max(u.perBlockMin, 0.01));
    const take = fit >= u.blocks.length ? u.blocks.length : mayCut && groups.length === 0 ? Math.max(1, fit) : mayCut ? fit : 0;
    if (take > 0) {
      const part = take === u.blocks.length ? u : { ...u, blocks: u.blocks.slice(0, take) };
      est += u.perBlockMin * take + overhead;
      if (joins) {
        last.push(part);
      } else {
        groups.push([part]);
      }
    }
    return take === u.blocks.length;
  };
  const bundles: Unit[][] = [];
  const bundleMin = (b: Unit[]): number => b.reduce((t, u, i) => t + u.perBlockMin * u.blocks.length + (i > 0 && sameShard(b[i - 1], u) ? 0 : plan.shardOverheadMin), 0);
  // A bundle the queue planned (a row whose test is in but whose calibration has fewer than four fresh blocks): the row's new
  // calibration blocks and its test blocks that are missing (voided for it) go in one batch, the calibration first. Such a
  // bundle is never cut: if it does not fit what the batch has (the limit before midnight or before the end of the run), it
  // waits for the next batch; only a bundle too long for a whole batch is cut.
  const sealed = new Set<Unit[]>();
  const consumed = new Set<Unit>();
  const own = new Map<Unit, Unit[]>();
  const calsOf = new Map<string, Unit[]>();
  for (const u of units.filter((x) => x.cell.bundle)) {
    // One bundle per row (judgment, document, mode): the modes of a document in one bundle would make it as long as all of
    // them together (beamer, 23 to 28 min), and a bundle that does not fit is not cut.
    const k = `${u.cell.judgment}|${u.cell.doc}|${u.mode}`;
    calsOf.set(k, [...(calsOf.get(k) ?? []), u]);
  }
  for (const [k, cals] of calsOf) {
    const [judgment, doc, mode] = k.split('|');
    const tests = units.filter((t) => t.cell.role === 'test' && t.cell.judgment === judgment && t.cell.doc === doc && t.mode === mode);
    tests.forEach((t) => consumed.add(t));
    own.set(tests[0] ?? cals[0], [...cals, ...tests]);
  }
  for (const u of units) {
    const mine = own.get(u);
    if (mine) {
      sealed.add(mine);
      bundles.push(mine);
      continue;
    }
    if (consumed.has(u) || u.cell.bundle) {
      continue;
    }
    const cur = bundles.at(-1);
    const head = cur?.[0];
    const sameSet = head !== undefined && cur !== undefined && !sealed.has(cur) && head.cell.judgment === u.cell.judgment && head.cell.group === u.cell.group;
    // A calibration after the bundle's test starts a new bundle, unless it has no test of its own to go with (the second half of
    // a calibration whose aimed test is half as long). A top-up cell of an older queue (it has modes) is a bundle of its own.
    const partner = u.cell.role === 'cal' && cells.some((x) => x.judgment === u.cell.judgment && x.role === 'test' && x.doc === u.cell.doc && x.blocks[0] === u.cell.blocks[0]);
    const startsNew = !sameSet || (u.cell.topup === true && u.cell.modes !== undefined) || (partner && cur?.some((x) => x.cell.role === 'test'));
    if (startsNew || !cur) {
      bundles.push([u]);
    } else {
      cur.push(u);
    }
  }
  for (const bundle of bundles) {
    const snapshot = { groups: groups.map((g) => [...g]), est };
    const whole = bundle.every((u) => addUnit(u, false));
    if (!whole) {
      groups = snapshot.groups;
      est = snapshot.est;
      if (groups.length > 0) {
        stoppedEarly = true;
        break;
      }
      const waits = fullMin !== undefined && fullMin > limitMin && bundleMin(bundle) <= fullMin;
      if (sealed.has(bundle) && waits) {
        return { shards: [], estMin: 0, reason: 'wait' };
      }
      for (const u of bundle) {
        if (!addUnit(u, true)) {
          stoppedEarly = true;
          break;
        }
      }
      // Any other bundle (the plan's cells, or a rule re-measure of them) may be cut, but not so that a calibration runs
      // with no test block of its row in this batch: it would not be fresh for any test. Then it waits as a sealed one does.
      const taken = groups.flat();
      const calAlone = taken.some((c) => c.cell.role === 'cal' && !taken.some((t) => t.cell.role === 'test' && t.cell.judgment === c.cell.judgment && t.cell.doc === c.cell.doc && t.mode === c.mode));
      if (calAlone && waits) {
        return { shards: [], estMin: 0, reason: 'wait' };
      }
      break;
    }
  }
  for (const us of groups) {
    // One process per group; if its documents differ by mode, one process per mode (the bench runs documents times modes).
    const modes = [...new Set(us.map((u) => u.mode))];
    const docsBy = new Map(modes.map((m) => [m, us.filter((u) => u.mode === m).map((u) => u.cell.doc)]));
    const same = modes.every((m) => JSON.stringify(docsBy.get(m)) === JSON.stringify(docsBy.get(modes[0])));
    const sets: { modes: string[]; docs: string[] }[] = same ? [{ modes, docs: docsBy.get(modes[0]) as string[] }] : modes.map((m) => ({ modes: [m], docs: docsBy.get(m) as string[] }));
    for (const set of sets) {
      const mine = us.filter((u) => set.modes.includes(u.mode) && set.docs.includes(u.cell.doc));
      const first = mine[0];
      const gen = Math.max(...set.docs.map((d) => genOf(first.cell.judgment, first.cell.role, d)));
      const blocks: [number, number] = [first.blocks[0], first.blocks[first.blocks.length - 1]];
      shards.push({
        id: shardId(first.cell.judgment, first.cell.role, gen, new Date(now.getTime() + shards.length * 1000)),
        judgment: first.cell.judgment,
        role: first.cell.role,
        gen,
        docs: set.docs,
        modes: set.modes,
        blocks,
        cells: [...new Set(mine.map((u) => u.cell.id))],
        estMin: mine.reduce((t, u) => t + u.perBlockMin * u.blocks.length, 0) + plan.shardOverheadMin,
        worktree: judgments[first.cell.judgment].worktree,
      });
    }
  }
  if (stoppedEarly) {
    reason = 'full';
  }
  return { shards, estMin: Math.round(est * 10) / 10, reason };
}

const sameShard = (a: Unit, b: Unit): boolean => a.cell.judgment === b.cell.judgment && a.cell.role === b.cell.role && a.blocks[0] === b.blocks[0] && a.blocks[a.blocks.length - 1] === b.blocks[b.blocks.length - 1];

// ---- the loop ----------------------------------------------------------------------------------------------------

export interface ShardOutcome {
  exitCode: number | null;
  /** The queue ended the shard's process tree: 'stop' (a STOP file or Ctrl-C) or 'timeout' (its limit). */
  killed: 'stop' | 'timeout' | null;
  seconds: number;
}

export interface LedgerEnv {
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** The hold (battery, strays, memory, locks) before a batch; `quick` for the second and later shards of a batch: one load reading, not two. */
  hold(quick: boolean): Promise<HoldResult>;
  /** Runs one shard to its end, polling for a stop; the carried state of each row comes in `carry`. */
  runShard(spec: ShardSpec, carry: Record<string, Carry>, limitMs: number): Promise<ShardOutcome>;
  /** The digest of the files a worktree's runs load now (read from the disk each time), or null when it cannot be read. */
  identity(worktree: 'base' | 'n' | 'p'): Promise<string | null>;
  /** Why the queue must stop now (a STOP file, Ctrl-C), or null. */
  stopRequested(): string | null;
  /** Looks for a bench left running by an earlier queue and ends it (waiting a moment for it to stop at its block); a description of what it did, or null. */
  orphan(): Promise<string | null>;
  log(line: string): void;
}

export interface LedgerRunOptions {
  batchMin?: number;
  /** Stop after this many minutes (checked before each shard). */
  forMin?: number;
  /** Stop at this local time today or tomorrow (HH:MM). */
  until?: string;
}

export interface LedgerRunSummary {
  stopped: 'STOP' | 'SIGINT' | 'time' | 'complete' | 'fault' | 'midnight-wait' | string;
  reason: string;
  batches: number;
  shards: number;
}

const stamp = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

/** The identity check: every worktree the plan names a digest for. Returns the problems. */
export async function identityProblems(plan: LedgerPlan, env: Pick<LedgerEnv, 'identity'>, worktrees?: Set<string>): Promise<string[]> {
  const out: string[] = [];
  for (const k of ['base', 'n', 'p'] as const) {
    const want = plan.identity[k];
    if (want === undefined || (worktrees && !worktrees.has(k))) {
      continue;
    }
    const got = await env.identity(k);
    if (got === null) {
      out.push(`${k}: the files its runs load cannot be read`);
    } else if (got !== want) {
      out.push(`${k}: the build under test is not the plan's (${got.slice(0, 8)}, the plan has ${want.slice(0, 8)}): a rebuild or an edit in ${plan.worktrees[k]} voids its cells`);
    }
  }
  return out;
}

/** Appends the events of a shard that ended, from its outcome. */
function recordOutcome(ledger: string, spec: ShardSpec, o: ShardOutcome): void {
  appendEvent(ledger, { type: 'shard-end', shard: spec.id, judgment: spec.judgment, role: spec.role, blocks: spec.blocks, docs: spec.docs, modes: spec.modes, exitCode: o.exitCode, killed: o.killed, seconds: Math.round(o.seconds) });
}

export async function runLedger(ledger: string, env: LedgerEnv, opts: LedgerRunOptions = {}): Promise<LedgerRunSummary> {
  const plan = readPlan(ledger);
  const batchMin = Math.min(opts.batchMin ?? BATCH_MIN, BATCH_MIN * 2);
  const started = env.now();
  const deadline = opts.forMin !== undefined ? new Date(started.getTime() + opts.forMin * 60000) : opts.until ? untilTime(started, opts.until) : null;
  const log = (m: string) => env.log(`${stamp(env.now())} ${m}`);
  let batches = 0;
  let shardsRun = 0;
  const finish = (stopped: string, reason: string): LedgerRunSummary => {
    appendEvent(ledger, { type: 'run-end', stopped, reason, batches, shards: shardsRun });
    log(`run ended: ${stopped}${reason ? ` (${reason})` : ''}; ${batches} batch${batches === 1 ? '' : 'es'}, ${shardsRun} shard${shardsRun === 1 ? '' : 's'}`);
    return { stopped, reason, batches, shards: shardsRun };
  };
  const stop = (what: string, lost: boolean): LedgerRunSummary => {
    appendEvent(ledger, { type: 'stop', by: what, lostBlockInProgress: lost });
    return finish(what, lost ? 'the block in progress is lost' : 'between shards: nothing lost');
  };
  const orphan = await env.orphan();
  if (orphan) {
    log(`an earlier bench was still running: ${orphan}`);
    appendEvent(ledger, { type: 'orphan', what: orphan });
  }
  appendEvent(ledger, { type: 'run-start', plan: plan.id, batchMin });
  log(`run start (plan ${plan.id}, batches of at most ${batchMin} min)`);
  const idProblems = await identityProblems(plan, env);
  if (idProblems.length > 0) {
    log(`identity check refused the run: ${idProblems.join('; ')}`);
    appendEvent(ledger, { type: 'identity-refused', problems: idProblems });
    return finish('fault', idProblems.join('; '));
  }
  const remeasures = new Map<string, number>();
  for (;;) {
    const s = env.stopRequested();
    if (s) {
      return stop(s, false);
    }
    const now = env.now();
    if (deadline && now >= deadline) {
      return finish('time', 'the --for / --until limit');
    }
    const events = readEvents(ledger);
    const judgments = judgmentsOf(plan, events);
    const rec = reconcile(ledger, checkFor(judgments), undefined, events);
    let states = judgmentStates(ledger, plan, rec, events, now);
    // Rules that never read the verdict: a calibration row that leans, a test row that was noisy, are measured again with fresh blocks.
    const planned = await planFollowUps(ledger, plan, rec, events, states, remeasures, log);
    if (planned === 'fault') {
      return finish('fault', 'a row needed more new measurements than the rule allows (the log above names the row)');
    }
    if (planned) {
      continue;
    }
    states = judgmentStates(ledger, plan, rec, events, now);
    const limit = deadline ? Math.min(batchMin, (deadline.getTime() - now.getTime()) / 60000) : batchMin;
    // Midnight: no pair may cross local midnight (N's early runs end there, P's epoch is for one day). A batch is cut to
    // fit; with less than MIN_USEFUL_MIN of the day left it waits for the next one.
    const toMidnight = minutesToMidnight(now) / SHARD_LIMIT_FACTOR - 1;
    if (toMidnight < MIN_USEFUL_MIN) {
      const wait = minutesToMidnight(now) * 60000 + 30000;
      log(`${Math.round(minutesToMidnight(now))} min to midnight: waiting for the new day (no pair may cross it)`);
      if (deadline && now.getTime() + wait >= deadline.getTime()) {
        return finish('time', 'midnight is past the limit');
      }
      await env.sleep(wait);
      continue;
    }
    const batch = nextBatch(ledger, plan, rec, events, states, Math.min(limit, toMidnight), now, batchMin);
    if (batch.reason === 'wait') {
      // The next bundle fits a whole batch but not the time left: end the run on the time limit, or wait for the new day.
      if (deadline && (limit <= toMidnight || now.getTime() + minutesToMidnight(now) * 60000 + 30000 >= deadline.getTime())) {
        return finish('time', 'the next bundle does not fit the time left (it is not cut)');
      }
      log(`the next bundle does not fit the ${Math.round(toMidnight)} min before midnight: waiting for the new day`);
      await env.sleep(minutesToMidnight(now) * 60000 + 30000);
      continue;
    }
    if (batch.shards.length === 0) {
      const open = [...states.values()].filter((st) => !['pass', 'fail', 'pass on rerun', 'tool fault'].includes(st.status));
      return finish(open.length === 0 ? 'complete' : 'fault', open.length === 0 ? 'every judgment is settled' : `nothing eligible to measure, but ${open.map((st) => `${st.name} is ${st.status}`).join(', ')}`);
    }
    // Hold (battery, strays, memory, the locks), once per batch; the identity of what the batch will load.
    const held = await env.hold(false);
    if (!held.ok) {
      const why = env.stopRequested();
      if (why) {
        return stop(why, false);
      }
      log(`the hold failed: ${held.problems.join('; ')}`);
      return finish('fault', `the hold failed: ${held.problems.join('; ')}`);
    }
    if (held.waitedMs > 1000) {
      log(`the hold waited ${Math.round(held.waitedMs / 1000)} s`);
    }
    const trees = new Set(batch.shards.map((sp) => sp.worktree));
    const idNow = await identityProblems(plan, env, trees);
    if (idNow.length > 0) {
      appendEvent(ledger, { type: 'identity-refused', problems: idNow });
      return finish('fault', idNow.join('; '));
    }
    appendEvent(ledger, { type: 'identity-ok', worktrees: [...trees] });
    batches++;
    // The batch's number counts over every run of the ledger: the calibration pool tells a test's own batch by it.
    const batchNo = events.filter((e) => e.type === 'batch-start').length + 1;
    appendEvent(ledger, { type: 'batch-start', n: batchNo, est: batch.estMin, shards: batch.shards.map((sp) => sp.id) });
    log(`batch ${batchNo}: ${batch.shards.length} shard${batch.shards.length === 1 ? '' : 's'}, about ${batch.estMin} min: ${batch.shards.map((sp) => `${sp.judgment} ${sp.role} ${sp.docs.join('+')} b${sp.blocks[0]}-${sp.blocks[1]}`).join('; ')}`);
    for (const [i, spec] of batch.shards.entries()) {
      const why = env.stopRequested();
      if (why) {
        appendEvent(ledger, { type: 'batch-end', n: batchNo, early: true });
        return stop(why, false);
      }
      if (i > 0) {
        const h = await env.hold(true);
        if (!h.ok) {
          appendEvent(ledger, { type: 'batch-end', n: batchNo, early: true });
          const stopped = env.stopRequested();
          if (stopped) {
            return stop(stopped, false);
          }
          return finish('fault', `the hold failed: ${h.problems.join('; ')}`);
        }
      }
      const recNow = reconcile(ledger, checkFor(judgments), undefined, readEvents(ledger));
      const carry: Record<string, Carry> = {};
      for (const doc of spec.docs) {
        for (const mode of spec.modes) {
          if (spec.blocks[0] > 0) {
            const c = carryOf(recNow.done, spec.judgment, spec.role, doc, mode, spec.blocks[0]);
            if (!c) {
              return finish('fault', `the row ${doc}:${mode} of ${spec.judgment} (${spec.role}) starts at block ${spec.blocks[0]} and block ${spec.blocks[0] - 1} has no carried state in the journals`);
            }
            carry[`${doc}:${mode}`] = c;
          }
        }
      }
      // No shard runs past local midnight (minus a minute): N's early runs end there and P's epoch is for one day. A kill at
      // the limit loses one block (the bench ends blocks, not pairs, and the queue ends it only after its time).
      const limitMs = shardLimitMs(spec.estMin, minutesToMidnight(env.now()));
      log(`shard ${spec.id}: start (${spec.docs.join('+')} ${spec.modes.join('+')} blocks ${spec.blocks[0]}-${spec.blocks[1]}, estimate ${Math.round(spec.estMin * 10) / 10} min)`);
      const out = await env.runShard(spec, carry, limitMs);
      shardsRun++;
      recordOutcome(ledger, spec, out);
      log(`shard ${spec.id}: end, exit ${String(out.exitCode)}${out.killed ? `, ended by the queue (${out.killed})` : ''}, ${Math.round(out.seconds)} s`);
      // The build must be the same at the shard's end as at its start (gate review: change 3).
      const idEnd = await identityProblems(plan, env, new Set([spec.worktree]));
      if (idEnd.length > 0) {
        for (const doc of spec.docs) {
          for (const mode of spec.modes) {
            appendEvent(ledger, { type: 'void', shard: spec.id, doc, mode, reason: `the build changed during the shard: ${idEnd.join('; ')}` });
          }
        }
        appendEvent(ledger, { type: 'identity-refused', problems: idEnd });
        return finish('fault', `the build changed during ${spec.id}: ${idEnd.join('; ')}`);
      }
      if (out.killed === 'stop') {
        return stop(env.stopRequested() ?? 'STOP', true);
      }
      if (out.exitCode === 6) {
        return stop('the bench ended at a block (exit 6)', false);
      }
      if (out.killed === 'timeout') {
        appendEvent(ledger, { type: 'shard-timeout', shard: spec.id });
        const k = `timeout|${spec.judgment}|${spec.role}|${spec.docs.join('+')}|${spec.blocks.join('-')}`;
        remeasures.set(k, (remeasures.get(k) ?? 0) + 1);
        if ((remeasures.get(k) ?? 0) >= 2) {
          return finish('fault', `${spec.id} timed out twice`);
        }
        break;
      }
      if (out.exitCode === 3) {
        // The bench stopped itself for power: the blocks it finished stay, the rest is measured again after the hold.
        const k = `power|${spec.judgment}|${spec.role}|${spec.docs.join('+')}`;
        remeasures.set(k, (remeasures.get(k) ?? 0) + 1);
        if ((remeasures.get(k) ?? 0) > 2) {
          return finish('fault', `${spec.judgment} stopped for power ${remeasures.get(k)} times`);
        }
        break;
      }
      if (out.exitCode === 1 && !existsSync(journalPath(ledger, spec.id))) {
        // Refused at its start (memory, the measuring lock): back to the hold once.
        const k = `start|${spec.judgment}|${spec.role}|${spec.docs.join('+')}|${spec.blocks.join('-')}`;
        remeasures.set(k, (remeasures.get(k) ?? 0) + 1);
        if ((remeasures.get(k) ?? 0) > 1) {
          return finish('fault', `${spec.id} was refused at its start twice`);
        }
        break;
      }
      if (out.exitCode !== 0) {
        return finish('fault', `${spec.id} ended with exit ${String(out.exitCode)}`);
      }
    }
    appendEvent(ledger, { type: 'batch-end', n: batchNo });
    // After each batch: judge each judgment that gained blocks (rows only when complete), and say so.
    const evs = readEvents(ledger);
    const recAfter = reconcile(ledger, checkFor(judgmentsOf(plan, evs)), undefined, evs);
    for (const st of judgmentStates(ledger, plan, recAfter, evs, env.now()).values()) {
      log(`judgment ${st.name}: ${st.status}; test blocks ${st.result.blocks.test[0]}/${st.result.blocks.test[1]}, calibration ${st.result.blocks.cal[0]}/${st.result.blocks.cal[1]}; rows judged ${st.result.rowsJudged.length} of ${st.result.rowsPlanned.length}${st.result.failedRows.length > 0 ? `; failed: ${st.result.failedRows.join(', ')}` : ''}`);
    }
  }
}

/**
 * After a batch: the follow-ups the rules make, before the next batch. (1) A calibration row that leans, or has a
 * position effect, and a test row that was noisy, are voided on both sides (calibration and test of that row) and measured
 * again together in one batch, at most MAX_REPLACEMENTS times, the same cap as a bundle of planBundles (rules that read
 * the blocks' own data, never the verdict). (2) A first-run FAIL on a
 * row with no rerun gets its rerun judgment planned (the rerun policy of the plan). Returns true when it added work
 * (the loop reads the ledger again), 'fault' when a row used up its replacements.
 */
async function planFollowUps(ledger: string, plan: LedgerPlan, rec: Reconciled, events: LedgerEvent[], states: Map<string, JudgmentState>, remeasures: Map<string, number>, log: (m: string) => void): Promise<boolean | 'fault'> {
  let added = false;
  const judgments = judgmentsOf(plan, events);
  for (const st of states.values()) {
    const r = st.result;
    // A row a rule voided goes straight to a bundle: both of its sides are voided, so the plan's blocks for the row (calibration
    // and test) are missing together and are measured again in one batch, the calibration first (nextBatch). Measuring one
    // side alone would leave the calibration in another batch than the test, which is not fresh (shards.ts, poolCalibration).
    // The bundle counts against the same cap as a bundle of planBundles (MAX_REPLACEMENTS, over 'bundle-planned' events).
    const ruleRows = new Map<string, string[]>();
    for (const [rows, why] of [[r.againCal, 'the calibration row leans or has a position effect'], [r.againTest, 'more than half the pairs noisy']] as const) {
      for (const row of rows) {
        ruleRows.set(row, [...(ruleRows.get(row) ?? []), why]);
      }
    }
    const base = plan.judgments[st.name];
    for (const [row, whys] of ruleRows) {
      const [doc, mode] = row.split(':');
      const prior = events.filter((e) => (e.type === 'bundle-planned' || e.type === 'topup-planned') && e.judgment === st.name && e.row === row).length;
      if (prior >= MAX_REPLACEMENTS) {
        log(`${st.name} ${row}: measured again together ${prior} times (${whys.join('; ')}): stopping`);
        return 'fault';
      }
      const sides: Role[] = base.roles && !base.roles.includes('test') ? ['cal'] : ['cal', 'test'];
      for (const role of sides) {
        const shards = rec.shards.filter((s) => s.judgment === st.name && s.role === role && rec.checks.get(s.id)?.accepted.some((b) => b.doc === doc && b.mode === mode));
        for (const s of shards) {
          appendEvent(ledger, { type: 'void', shard: s.id, doc, mode, judgment: st.name, row, role, bundle: true, reason: `${whys.join('; ')}: the row's calibration and test are measured again together` });
        }
      }
      appendEvent(ledger, { type: 'bundle-planned', judgment: st.name, row, cells: [], fresh: 0, rule: whys });
      added = true;
      log(`${st.name} ${row}: ${whys.join('; ')}: its calibration and test are voided and measured again together, in one batch`);
    }
    if (st.needRerun.length > 0 && !['pass', 'fail', 'pass on rerun'].includes(st.status)) {
      const k = Object.values(judgments).filter((x) => x.rerunOf === st.name).length + 1;
      const rj = rerunJudgment(base, k, st.needRerun, plan.rerun);
      const maxSeq = Math.max(...cellsOf(plan, events).map((c) => c.seq));
      const cells = rerunCells(rj, plan.restartEvery, plan.pause, maxSeq + 1);
      appendEvent(ledger, { type: 'rerun-planned', judgment: rj, cells, failedRows: st.needRerun, policy: plan.rerun });
      log(`${st.name}: FAIL on ${st.needRerun.join(', ')}: its one rerun is planned as ${rj.name} (${plan.rerun === 'whole' ? 'every row' : 'the failed rows only'}, fresh blocks and a fresh calibration)`);
      added = true;
    }
  }
  const bundles = planBundles(ledger, plan, rec, events, states, log);
  if (bundles === 'fault') {
    return 'fault';
  }
  return added || bundles;
}

/**
 * A row whose test blocks are in but that has fewer than four calibration blocks to use (after the pool and its drift
 * check; shards.ts, poolCalibration: a calibration is fresh for a row only when it ran in the batch of the row's test
 * blocks) is measured again as a bundle: its old test blocks are voided (with the reason), and new calibration blocks,
 * numbered after the last block the row has in any cell, are planned to run in the batch of the row's new test blocks
 * (nextBatch puts them together). A row gets at most MAX_REPLACEMENTS bundles. A row is left alone while any block the
 * plan or an earlier bundle has for it is still missing: those are measured first, and planning again before they are in
 * would plan the same blocks twice. Returns true when it planned some, 'fault' when a row used up its bundles.
 */
export function planBundles(ledger: string, plan: LedgerPlan, rec: Reconciled, events: LedgerEvent[], states: Map<string, JudgmentState>, log: (m: string) => void): boolean | 'fault' {
  const judgments = judgmentsOf(plan, events);
  const cells = cellsOf(plan, events);
  let maxSeq = Math.max(...cells.map((c) => c.seq));
  let added = false;
  for (const j of Object.values(judgments)) {
    const st = states.get(j.rerunOf ?? j.name);
    if (!st || ['pass', 'fail', 'pass on rerun', 'tool fault'].includes(st.status) || (j.roles && !j.roles.includes('test'))) {
      continue;
    }
    const r = judgeJudgment(ledger, plan, j.name, { rec, events, judgments });
    const calPlan = plannedBlocks(plan, cells, j, 'cal', true);
    const testPlan = plannedBlocks(plan, cells, j, 'test', true);
    for (const p of r.pool.filter((x) => x.needsMore)) {
      const [doc, mode] = p.row.split(':');
      const have = (role: Role, b: number) => rec.done.has(blockKey(j.name, role, doc, mode, b));
      const missingPlanned = (calPlan.get(p.row) ?? []).some((b) => !have('cal', b)) || (testPlan.get(p.row) ?? []).some((b) => !have('test', b));
      const mine = cells.filter((c) => c.judgment === j.name && c.role === 'cal' && (c.topup || c.bundle) && c.modes !== undefined && c.doc === doc && c.modes.includes(mode));
      const pendingBundle = mine.some((c) => { for (let b = c.blocks[0]; b <= c.blocks[1]; b++) { if (!have('cal', b)) { return true; } } return false; });
      if (missingPlanned || pendingBundle) {
        continue;
      }
      const prior = events.filter((e) => (e.type === 'bundle-planned' || e.type === 'topup-planned') && e.judgment === j.name && e.row === p.row).length;
      if (prior >= MAX_REPLACEMENTS) {
        log(`${j.name} ${p.row}: its test and calibration were measured again together ${prior} times and the row still has fewer than ${MIN_CAL_BLOCKS} fresh calibration blocks: stopping`);
        return 'fault';
      }
      for (const s of rec.shards.filter((x) => x.judgment === j.name && x.role === 'test' && rec.checks.get(x.id)?.accepted.some((b) => b.doc === doc && b.mode === mode))) {
        appendEvent(ledger, { type: 'void', shard: s.id, doc, mode, judgment: j.name, row: p.row, shardRole: 'test', bundle: true, reason: `its calibration (${p.fresh} fresh block${p.fresh === 1 ? '' : 's'}) ran in another batch than this test: the row's calibration and test are measured again together` });
      }
      const last = Math.max(
        -1,
        ...(calPlan.get(p.row) ?? []),
        ...mine.map((c) => c.blocks[1]),
        ...[...rec.done.values()].filter((d) => d.judgment === j.name && d.role === 'cal' && d.line.doc === doc && d.line.mode === mode).map((d) => d.line.block),
      );
      const blocks: [number, number] = [last + 1, last + MIN_CAL_BLOCKS];
      const group = Math.max(0, GROUPS.findIndex((g) => g.includes(doc)));
      const estMin = Math.round((cellEstimate(j, 'cal', doc, [0, MIN_CAL_BLOCKS - 1], plan.restartEvery, plan.pause) / j.modes.length) * 100) / 100;
      const cell: Cell = { id: `${j.name}.cal.${doc}.b${blocks[0]}-${blocks[1]}.bundle.${mode}`, judgment: j.name, role: 'cal', doc, blocks, estMin, group, seq: ++maxSeq, bundle: true, modes: [mode] };
      appendEvent(ledger, { type: 'bundle-planned', judgment: j.name, row: p.row, cells: [cell], fresh: p.fresh });
      cells.push(cell);
      log(`${j.name} ${p.row}: ${p.fresh} fresh calibration block${p.fresh === 1 ? '' : 's'}, fewer than ${MIN_CAL_BLOCKS}: its test is voided and measured again with new calibration blocks ${blocks[0]}-${blocks[1]}, in one batch`);
      added = true;
    }
  }
  return added;
}

/** HH:MM today, or tomorrow when it has passed. */
export function untilTime(now: Date, hhmm: string): Date {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) {
    throw new Error(`--until needs HH:MM, not ${hhmm}`);
  }
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), 0);
  return d <= now ? new Date(d.getTime() + 24 * 3600 * 1000) : d;
}

// ---- status ----------------------------------------------------------------------------------------------------------

export interface StatusReport {
  plan: string;
  now: string;
  /** The build check: `checked` when this call read the worktrees (status --verify), else the queue's last check from its events. */
  identity: { ok: boolean; problems: string[]; checked: boolean; last: { at: string; ok: boolean; detail: string } | null };
  stopPending: boolean;
  locks: { queue: string | null; measuring: string | null; timing: boolean };
  judgments: { name: string; status: string; cal: [number, number]; test: [number, number]; rowsJudged: number; rowsPlanned: number; failedRows: string[]; standing: string[]; verdict: string; poolExpires: string | null }[];
  blocks: { done: number; planned: number };
  measuredMin: number;
  batches: number;
  leftMin: number;
  leftBatches: number;
  next: string | null;
  lastStop: { at: string; by: string; lost: boolean } | null;
  voidBlocks: number;
  duplicates: number;
}

/** The status of a ledger, from the files alone (it works while `run` holds the queue lock). `identity` is read only when given. */
export function statusOf(ledger: string, now: Date, o: { identityProblems?: string[]; locks?: StatusReport['locks'] } = {}): StatusReport {
  const plan = readPlan(ledger);
  const events = readEvents(ledger);
  const judgments = judgmentsOf(plan, events);
  const rec = reconcile(ledger, checkFor(judgments), undefined, events);
  const states = judgmentStates(ledger, plan, rec, events, now);
  const cells = cellsOf(plan, events);
  let planned = 0;
  for (const j of Object.values(judgments)) {
    for (const role of ['cal', 'test'] as const) {
      for (const [k, v] of plannedBlocks(plan, cells, j, role)) {
        if (j.family.includes(k)) {
          planned += v.length;
        }
      }
    }
  }
  const batch = nextBatch(ledger, plan, rec, events, states, 1e9, now);
  const measuredMin = [...rec.done.values()].reduce((t, d) => t + (d.line.endedAt - d.line.startedAt) / 60000, 0);
  const stops = events.filter((e) => e.type === 'stop');
  const lastStop = stops.length > 0 ? { at: stops[stops.length - 1].at, by: String(stops[stops.length - 1].by), lost: Boolean(stops[stops.length - 1].lostBlockInProgress) } : null;
  const idProblems = o.identityProblems ?? [];
  const idEvent = events.filter((e) => e.type === 'identity-ok' || e.type === 'identity-refused').at(-1);
  const lastIdentity = idEvent ? { at: idEvent.at, ok: idEvent.type === 'identity-ok', detail: idEvent.type === 'identity-ok' ? `every worktree of the batch matched the plan (${(idEvent.worktrees as string[]).join(', ')})` : (idEvent.problems as string[]).join('; ') } : null;
  const windowMs = plan.pool.windowHours * 3600 * 1000;
  const nextShard = nextBatch(ledger, plan, rec, events, states, BATCH_MIN, now).shards[0];
  const report: StatusReport = {
    plan: plan.id,
    now: now.toISOString(),
    identity: { ok: idProblems.length === 0, problems: idProblems, checked: o.identityProblems !== undefined, last: lastIdentity },
    stopPending: existsSync(stopPath(ledger)),
    locks: o.locks ?? { queue: lockHolder(path.join(ledger, 'queue.lock')), measuring: null, timing: false },
    judgments: [...states.values()].map((st) => {
      const calEnds = [...rec.done.values()].filter((d) => d.judgment === st.name && d.role === 'cal').map((d) => d.line.endedAt);
      const expires = calEnds.length > 0 ? new Date(Math.min(...calEnds) + windowMs).toISOString() : null;
      const open = st.status === 'open' || st.status === 'rerun pending';
      const verdict = st.status === 'pass' || st.status === 'pass on rerun' ? `PASS${st.status === 'pass on rerun' ? ' on its rerun' : ''}` : st.status === 'fail' ? `FAIL settled on rows measured ${st.result.rowsJudged.length} of ${st.result.rowsPlanned.length}: ${st.standing.join(', ')}` : open ? `open${st.result.failedRows.length > 0 ? ` (${st.result.failedRows.join(', ')} failed, rerun ${st.status === 'rerun pending' ? 'pending' : 'done'})` : ''}` : st.status;
      return { name: st.name, status: st.status, cal: st.result.blocks.cal, test: st.result.blocks.test, rowsJudged: st.result.rowsJudged.length, rowsPlanned: st.result.rowsPlanned.length, failedRows: st.failedRows, standing: st.standing, verdict, poolExpires: expires };
    }),
    blocks: { done: rec.done.size, planned },
    measuredMin: Math.round(measuredMin * 10) / 10,
    batches: events.filter((e) => e.type === 'batch-start').length,
    leftMin: Math.round(batch.shards.reduce((t, s) => t + s.estMin, 0) * 10) / 10,
    leftBatches: Math.ceil(batch.shards.reduce((t, s) => t + s.estMin, 0) / BATCH_MIN),
    next: nextShard ? `${nextShard.judgment} ${nextShard.role} ${nextShard.docs.join('+')} blocks ${nextShard.blocks[0]}-${nextShard.blocks[1]}, about ${Math.round(nextShard.estMin)} min` : null,
    lastStop,
    voidBlocks: rec.voids.length,
    duplicates: rec.duplicates.length,
  };
  return report;
}

export function statusText(r: StatusReport): string {
  const lines = [`ledger ${r.plan}   now ${r.now.replace('T', ' ').slice(0, 19)}   build check ${r.identity.checked ? (r.identity.ok ? 'matches the worktrees (read now)' : `DOES NOT MATCH (read now): ${r.identity.problems.join('; ')}`) : r.identity.last ? `at ${r.identity.last.at.replace('T', ' ').slice(0, 19)}: ${r.identity.last.ok ? 'ok' : 'REFUSED'}, ${r.identity.last.detail} (status --verify reads the worktrees now)` : 'none yet (status --verify reads the worktrees now)'}`];
  lines.push(`stop pending: ${r.stopPending ? 'YES (a STOP file is there)' : 'no'}   queue lock: ${r.locks.queue ?? 'free'}   measuring lock: ${r.locks.measuring ?? 'free'}   locks/timing: ${r.locks.timing ? 'held' : 'free'}`);
  lines.push('judgment     cal blocks   test blocks   rows judged   verdict so far');
  for (const j of r.judgments) {
    lines.push(`${j.name.padEnd(12)} ${`${j.cal[0]} / ${j.cal[1]}`.padEnd(12)} ${`${j.test[0]} / ${j.test[1]}`.padEnd(13)} ${`${j.rowsJudged} of ${j.rowsPlanned}`.padEnd(13)} ${j.verdict}${j.poolExpires ? `   (calibration pool ok until ${j.poolExpires.replace('T', ' ').slice(0, 16)})` : ''}`);
  }
  lines.push(`done ${r.blocks.done} of ${r.blocks.planned} blocks (${r.blocks.planned > 0 ? Math.round((100 * r.blocks.done) / r.blocks.planned) : 0} %); ${r.measuredMin} min measured in ${r.batches} batch${r.batches === 1 ? '' : 'es'}${r.voidBlocks > 0 ? `; ${r.voidBlocks} void block${r.voidBlocks === 1 ? '' : 's'}` : ''}${r.duplicates > 0 ? `; ${r.duplicates} duplicate${r.duplicates === 1 ? '' : 's'} ignored` : ''}`);
  lines.push(`left: about ${r.leftMin} min (estimate), in ${r.leftBatches} batch${r.leftBatches === 1 ? '' : 'es'} of at most ${BATCH_MIN} min${r.next ? `; first next: ${r.next}` : ''}`);
  lines.push(r.lastStop ? `last stop: ${r.lastStop.at.replace('T', ' ').slice(0, 19)} by ${r.lastStop.by}${r.lastStop.lost ? ', lost the block in progress' : ', nothing lost'}` : 'last stop: none');
  return lines.join('\n');
}

// ---- the pause validation -------------------------------------------------------------------------------------------

export interface PauseCheck {
  passed: boolean;
  pause: number;
  criteria: { name: string; ok: boolean; detail: string }[];
}

/**
 * The validation of a shorter pause (gate review, change 8): one A/A calibration at that pause, on article, bib, xefonts
 * and beamer, must show (1) no row that leans, (2) no position effect (the first compile of a pair against the second,
 * Holm over rows), (3) every row's d inside the range of the stored calibrations at 1000 ms, widened by a quarter.
 * Two identical 1000 ms calibrations had d up to 2.2 times apart, so "d no worse" is not a test.
 */
export function pauseCheck(cal: import('./samples').Run, stored: import('./samples').Run[], pause: number): PauseCheck {
  const rows = [...calibration(cal).keys()];
  const c = calibration(cal);
  const criteria: PauseCheck['criteria'] = [];
  const leans = leanRows(c, rows);
  criteria.push({ name: 'no row leans', ok: leans.length === 0, detail: leans.length === 0 ? `${rows.length} rows` : leans.map((l) => `${l.key} (p ${l.p.toFixed(4)})`).join(', ') });
  const pos = positionLeans(cal, rows);
  criteria.push({ name: 'no position effect (first against second compile of a pair)', ok: pos.length === 0, detail: pos.length === 0 ? `${rows.length} rows` : pos.map((l) => `${l.key} (first faster ${l.firstFaster}, second ${l.secondFaster}, p ${l.p.toFixed(4)})`).join(', ') });
  const storedD = stored.map((s) => calibration(s));
  const bad: string[] = [];
  for (const row of rows) {
    const ds = storedD.map((m) => m.get(row)?.wall).filter((x): x is number => typeof x === 'number');
    if (ds.length === 0) {
      bad.push(`${row}: no stored calibration at 1000 ms has this row`);
      continue;
    }
    const lo = Math.min(...ds) * 0.75;
    const hi = Math.max(...ds) * 1.25;
    const d = c.get(row)?.wall ?? NaN;
    if (!(d >= lo && d <= hi)) {
      bad.push(`${row}: d ${d} % outside ${Math.round(lo * 10) / 10} to ${Math.round(hi * 10) / 10} %`);
    }
  }
  criteria.push({ name: "d inside the 1000 ms calibrations' range widened by a quarter", ok: bad.length === 0, detail: bad.length === 0 ? `${rows.length} rows, ${stored.length} stored calibration${stored.length === 1 ? '' : 's'}` : bad.join('; ') });
  const need = ['article', 'bib', 'xefonts', 'beamer'].filter((d) => !rows.some((r) => r.startsWith(`${d}:`)));
  criteria.push({ name: 'article, bib, xefonts and beamer are all in it', ok: need.length === 0, detail: need.length === 0 ? 'yes' : `missing: ${need.join(', ')}` });
  return { passed: criteria.every((x) => x.ok), pause, criteria };
}

// ---- identity: the files a run loads -----------------------------------------------------------------------------

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex').slice(0, 16)));
  });
}

function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...filesUnder(p, keep));
    } else if (keep(e.name)) {
      out.push(p);
    }
  }
  return out.sort();
}

/**
 * The digest of everything a run of the worktree loads (gate review, change 3): every file in dist/ (the bundles, the
 * engine, the data image and its index; not the source maps), the compiled tools and the compiled sources they import
 * (out/test/speed, out/test/support, out/src), and the scripts that start a run. Checked at the start and at the end of
 * every shard. The runtime's versions are recorded in each shard and must match too (shards.ts, identityDiff).
 */
export async function buildIdentity(dir: string): Promise<{ digest: string; files: number }> {
  const files = [
    ...filesUnder(path.join(dir, 'dist'), (n) => !n.endsWith('.map')),
    ...filesUnder(path.join(dir, 'out', 'test', 'speed'), (n) => n.endsWith('.js')),
    ...filesUnder(path.join(dir, 'out', 'test', 'support'), (n) => n.endsWith('.js')),
    ...filesUnder(path.join(dir, 'out', 'src'), (n) => n.endsWith('.js')),
    path.join(dir, 'test', 'speed', 'measure.sh'),
  ].filter((f) => existsSync(f));
  const h = createHash('sha256');
  for (const f of files) {
    h.update(`${path.relative(dir, f).replace(/\\/g, '/')}:${statSync(f).size}:${await hashFile(f)}\n`);
  }
  return { digest: h.digest('hex'), files: files.length };
}

// ---- the real surroundings -----------------------------------------------------------------------------------------

export class RealLedgerEnv implements LedgerEnv {
  private stopWhy: string | null = null;
  private readonly started = Date.now();
  private readonly holdEnv: RealEnv;
  private quick = false;

  constructor(
    private readonly ledger: string,
    private readonly plan: LedgerPlan,
  ) {
    this.holdEnv = new RealEnv({ logFile: path.join(ledger, 'queue.log'), steps: [] }, { minFreeMiB: plan.hold.minFreeMiB, lockDir: plan.hold.lockDir ? path.resolve(plan.hold.lockDir) : null, strays: DEFAULT_STRAYS, waitMs: 10 * 60 * 1000, requireMains: true, measuringLock: plan.hold.measuringLock ? path.resolve(plan.hold.measuringLock) : null });
    for (const sig of ['SIGINT', 'SIGBREAK', 'SIGTERM'] as const) {
      process.on(sig, () => {
        this.stopWhy = sig;
      });
    }
  }

  now(): Date {
    const fake = process.env.LIVEMD2TEX_QUEUE_NOW;
    return fake ? new Date(Date.parse(fake) + (Date.now() - this.started)) : new Date();
  }
  /** A sleep that ends within a second of a stop (a wait for midnight can be hours). */
  async sleep(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end && !this.stopRequested()) {
      await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
    }
  }
  log(line: string): void {
    console.log(line);
    mkdirSync(this.ledger, { recursive: true });
    writeFileSync(path.join(this.ledger, 'queue.log'), `${line}\n`, { flag: 'a' });
  }
  hold(quick: boolean): Promise<HoldResult> {
    // The hold's own checks are cheap; measure.sh's QUICK mode (one load reading, not two 10 s apart) is passed to the shard.
    this.quick = quick;
    // The hold can wait minutes for memory or another measurement: a stop ends the wait within a second.
    const waiting = this.holdEnv.hold();
    const t0 = Date.now();
    return new Promise<HoldResult>((resolve) => {
      const poll = setInterval(() => {
        if (this.stopRequested()) {
          clearInterval(poll);
          resolve({ ok: false, waitedMs: Date.now() - t0, problems: ['a stop was asked for'] });
        }
      }, 1000);
      void waiting.then((h) => {
        clearInterval(poll);
        resolve(h);
      });
    });
  }
  async identity(worktree: 'base' | 'n' | 'p'): Promise<string | null> {
    try {
      return (await buildIdentity(this.plan.worktrees[worktree])).digest;
    } catch {
      return null;
    }
  }
  stopRequested(): string | null {
    if (this.stopWhy) {
      return this.stopWhy;
    }
    if (existsSync(stopPath(this.ledger))) {
      return 'the STOP file';
    }
    return null;
  }
  async orphan(): Promise<string | null> {
    const lock = this.plan.hold.measuringLock ? path.resolve(this.plan.hold.measuringLock) : null;
    if (!lock) {
      return null;
    }
    const left = removeStaleLock(lock);
    const holder = lockHolder(lock);
    if (!holder || !/\.(cal|test)\.g\d+\./.test(holder)) {
      return left ? `no bench was running; the measuring lock of ${left} was left by a dead process and is removed` : null;
    }
    // A bench of an earlier run (it ends at its next block when its parent has gone): wait up to 30 s, then end its tree.
    for (let i = 0; i < 6 && lockHolder(lock) !== null; i++) {
      await this.sleep(5000);
    }
    const still = lockHolder(lock);
    if (still) {
      const pid = Number(/pid (\d+)/.exec(still)?.[1]);
      if (pid) {
        killTree(pid);
      }
      return `${still} did not end on its own: its process tree was ended`;
    }
    return `${holder} ended at its block`;
  }

  runShard(spec: ShardSpec, carry: Record<string, Carry>, limitMs: number): Promise<ShardOutcome> {
    const plan = this.plan;
    const events = readEvents(this.ledger);
    const j = (judgmentsOf(plan, events))[spec.judgment];
    const reps = spec.role === 'cal' ? j.calReps : j.testReps;
    // A bundle's calibration (or a top-up of an older queue) goes past the blocks the plan has for the row.
    const topup = cellsOf(plan, events).some((c) => spec.cells.includes(c.id) && (c.bundle || (c.topup && c.modes !== undefined)));
    const carryFile = spec.blocks[0] > 0 ? path.join(this.ledger, 'carry', `${spec.id}.json`) : null;
    if (carryFile) {
      atomicWrite(carryFile, JSON.stringify(carry));
    }
    const out = path.join(this.ledger, 'shards');
    const bench = [
      '--docs', spec.docs.join(','),
      '--modes', spec.modes.join(','),
      // A bundle's calibration goes past the blocks the plan has for the row: its repetitions continue where the row's last block ended.
      ...spec.modes.flatMap((m) => [`--${m}`, String(topup ? Math.max(reps[m], (spec.blocks[1] + 1) * plan.restartEvery) : reps[m])]),
      '--restart-every', String(plan.restartEvery),
      '--epoch', j.epoch === 'fixed' ? 'fixed' : 'auto',
      '--pause', String(plan.pause),
      '--host-starts', '1',
      '--no-render',
      ...(spec.role === 'cal' ? j.calArgs : j.testArgs),
      '--blocks', `${spec.blocks[0]}-${spec.blocks[1]}`,
      '--journal', journalPath(this.ledger, spec.id),
      '--stop-file', stopPath(this.ledger),
      '--shard', spec.id,
      '--gen', String(spec.gen),
      '--cells', spec.cells.join(','),
      ...(carryFile ? ['--carry', carryFile] : []),
    ];
    const cwd = path.resolve(plan.worktrees[spec.worktree]);
    const lockDir = plan.hold.lockDir ? path.resolve(plan.hold.lockDir) : null;
    if (lockDir) {
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(path.join(lockDir, 'queue.json'), JSON.stringify({ shard: spec.id, pid: process.pid, since: new Date().toISOString() }));
    }
    const logPath = path.join(this.ledger, 'logs', `${spec.id}.log`);
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, '');
    // The shard writes to its log file itself, not through a pipe to this process: with a pipe, a queue that dies (a kill
    // of its node process alone) makes the bench's next write fail and the block in progress is lost; with the file the
    // bench goes on to the end of its block and ends by its parent-gone check (exit 6).
    const logFd = openSync(logPath, 'a');
    const stdio = shardStdio(logFd);
    const t0 = Date.now();
    return new Promise<ShardOutcome>((resolve) => {
      const child = spawn('bash', ['test/speed/measure.sh', spec.id, '--out', out, ...bench], {
        cwd,
        env: { ...process.env, ...j.env, ELECTRON_RUN_AS_NODE: '1', LIVEMD2TEX_SPEED_PARENT_PID: String(process.pid), QUICK: this.quick ? '1' : '' },
        stdio,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      let killed: ShardOutcome['killed'] = null;
      const end = (why: 'stop' | 'timeout') => {
        killed = why;
        if (child.pid !== undefined) {
          killTree(child.pid);
        }
      };
      // The poll: a STOP file or a signal ends the tree within 5 s.
      const poll = setInterval(() => {
        if (killed === null && this.stopRequested()) {
          end('stop');
        }
      }, 2000);
      const timer = setTimeout(() => end('timeout'), limitMs);
      // 'error' and 'close' can both fire for one child: the shard ends once.
      const done = once((exitCode: number | null) => {
        clearInterval(poll);
        clearTimeout(timer);
        closeSync(logFd);
        if (lockDir) {
          rmSync(lockDir, { recursive: true, force: true });
        }
        // A shard the queue ended (a stop, a timeout) cannot release the measuring lock itself: the queue does.
        if (killed !== null && plan.hold.measuringLock) {
          removeStaleLock(path.resolve(plan.hold.measuringLock));
        }
        resolve({ exitCode, killed, seconds: (Date.now() - t0) / 1000 });
      });
      child.on('error', () => done(-1));
      child.on('close', (code) => done(code));
    });
  }
}

/** A function that runs its first call only. */
export function once<A extends unknown[]>(f: (...args: A) => void): (...args: A) => void {
  let called = false;
  return (...args: A) => {
    if (!called) {
      called = true;
      f(...args);
    }
  };
}

/** The stdio of a shard's process: nothing in, the log file for output and errors (never a pipe to the queue: see runShard). */
export const shardStdio = (logFd: number): ['ignore', number, number] => ['ignore', logFd, logFd];

/**
 * Removes a lock file whose owner process is no longer alive (a bench the queue ended with its process tree could not
 * release the measuring lock). A lock of a living process stays. Returns the dead owner's description, or null.
 */
export function removeStaleLock(file: string, alive?: (pid: number) => boolean, now: number = Date.now()): string | null {
  if (!existsSync(file) || lockHolder(file, alive) !== null) {
    return null;
  }
  let what = '?';
  try {
    const held = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number; label?: string };
    what = `${held.label ?? '?'} (pid ${String(held.pid)})`;
  } catch {
    // An unreadable lock is stale only when it is old: a lock being taken is created empty (common.ts, takeLock opens it
    // and writes its owner after), so a fresh one is left alone.
    try {
      if (now - statSync(file).mtimeMs < UNREADABLE_LOCK_MS) {
        return null;
      }
    } catch {
      return null;
    }
  }
  rmSync(file, { force: true });
  return what;
}

/** An unreadable lock file younger than this is a lock still being written, not a stale one. */
export const UNREADABLE_LOCK_MS = 30000;

// ---- the commands --------------------------------------------------------------------------------------------------

const COMMANDS = ['plan', 'run', 'status', 'stop', 'verify', 'close', 'pause-check'];
export const isLedgerCommand = (arg: string | undefined): boolean => arg !== undefined && COMMANDS.includes(arg);

function takeQueueLock(ledger: string): () => void {
  const file = path.join(ledger, 'queue.lock');
  const held = lockHolder(file);
  if (held) {
    throw new Error(`another queue is running this ledger: ${held}`);
  }
  mkdirSync(ledger, { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: process.pid, label: 'queue', since: new Date().toISOString() }));
  const release = () => rmSync(file, { force: true });
  process.on('exit', release);
  return release;
}

export async function ledgerCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const arg = (name: string, fallback?: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 && rest[i + 1] !== undefined ? rest[i + 1] : fallback;
  };
  const ledger = path.resolve(cmd === 'plan' ? (arg('--out') ?? '') : (rest.find((a) => !a.startsWith('--')) ?? ''));
  if (!ledger || ledger === path.resolve('')) {
    console.error(`usage: queue.js ${cmd} LEDGER (see the header of ledgerQueue.ts)`);
    return 2;
  }
  if (cmd === 'plan') {
    const dirs = { base: arg('--base'), n: arg('--n'), p: arg('--p') };
    if (!dirs.base || !dirs.n || !dirs.p) {
      console.error('plan needs --base DIR --n DIR --p DIR --out LEDGER');
      return 2;
    }
    const pause = Number(arg('--pause', '1000'));
    const validatedFrom = arg('--pause-validated');
    let validated = false;
    if (validatedFrom) {
      const v = JSON.parse(readFileSync(path.join(path.resolve(validatedFrom), 'pause-validation.json'), 'utf8')) as PauseCheck;
      validated = v.passed && v.pause === pause;
      if (!validated) {
        console.error(`the validation in ${validatedFrom} did not pass at ${pause} ms`);
        return 4;
      }
    }
    const identity: LedgerPlan['identity'] = {};
    for (const k of ['base', 'n', 'p'] as const) {
      identity[k] = (await buildIdentity(dirs[k] as string)).digest;
    }
    let plan: LedgerPlan;
    try {
      plan = makePlan({ base: path.resolve(dirs.base), n: path.resolve(dirs.n), p: path.resolve(dirs.p), out: ledger, pairs: Number(arg('--pairs', '16')), aimedPairs: Number(arg('--aimed-pairs', '8')), pause, calFresh: arg('--cal-fresh') ? Number(arg('--cal-fresh')) : undefined, poolHours: Number(arg('--pool-hours', '24')), rerun: (arg('--rerun') as 'rows' | 'whole' | undefined) ?? undefined, judgments: arg('--judgments')?.split(','), pauseValidated: validated, pauseValidation: rest.includes('--pause-validation'), identity });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 4;
    }
    if (existsSync(path.join(ledger, 'plan.json'))) {
      console.error(`${ledger} already has a plan: a plan is made once, before any data`);
      return 4;
    }
    atomicWrite(path.join(ledger, 'plan.json'), `${JSON.stringify(plan, null, 1)}\n`);
    appendEvent(ledger, { type: 'plan', id: plan.id });
    const est = plan.cells.reduce((t, c) => t + c.estMin, 0);
    console.log(`plan ${plan.id}: ${Object.keys(plan.judgments).length} judgment(s), ${plan.cells.length} cells, about ${Math.round(est)} min of measuring (${Math.round(est + plan.shardOverheadMin * 30)} min with about 30 shards' overhead)`);
    return 0;
  }
  if (cmd === 'stop') {
    writeFileSync(stopPath(ledger), `${new Date().toISOString()}\n`);
    console.log(`STOP written: a running queue ends within about 10 s, losing the block in progress`);
    return 0;
  }
  const plan = readPlan(ledger);
  if (cmd === 'status') {
    const holder = plan.hold.measuringLock ? lockHolder(path.resolve(plan.hold.measuringLock)) : null;
    const timing = plan.hold.lockDir ? existsSync(path.resolve(plan.hold.lockDir)) : false;
    // Reading the worktrees (a hash of everything a run loads) takes a few seconds of disk and CPU: only on --verify, never while a run is timing.
    let identityProblemsNow: string[] | undefined;
    if (rest.includes('--verify')) {
      const ids: Record<string, string> = {};
      for (const k of ['base', 'n', 'p'] as const) {
        if (plan.identity[k] !== undefined) {
          ids[k] = (await buildIdentity(plan.worktrees[k])).digest;
        }
      }
      identityProblemsNow = await identityProblems(plan, { identity: async (w) => ids[w] ?? null });
    }
    const r = statusOf(ledger, new Date(), { identityProblems: identityProblemsNow, locks: { queue: lockHolder(path.join(ledger, 'queue.lock')), measuring: holder, timing } });
    console.log(rest.includes('--json') ? JSON.stringify(r, null, 1) : statusText(r));
    return 0;
  }
  if (cmd === 'verify') {
    const ids: Record<string, string> = {};
    for (const k of ['base', 'n', 'p'] as const) {
      if (plan.identity[k] !== undefined) {
        ids[k] = (await buildIdentity(plan.worktrees[k])).digest;
      }
    }
    const problems = await identityProblems(plan, { identity: async (w) => ids[w] ?? null });
    const events = readEvents(ledger);
    const rec = reconcile(ledger, checkFor(judgmentsOf(plan, events)), undefined, events);
    console.log(`identity: ${problems.length === 0 ? 'every worktree matches the plan' : problems.join('; ')}`);
    console.log(`blocks in: ${rec.done.size}; void: ${rec.voids.length}${rec.voids.slice(0, 10).map((v) => `\n  ${v.key} (${v.shard}): ${v.why}`).join('')}; duplicates ignored: ${rec.duplicates.length}`);
    for (const s of rec.shards.filter((x) => x.read.torn)) {
      console.log(`shard ${s.id}: its last line was torn (a kill during the write) and was dropped`);
    }
    const lock = plan.hold.measuringLock ? lockHolder(path.resolve(plan.hold.measuringLock)) : null;
    console.log(`measuring lock: ${lock ?? 'free'}`);
    return problems.length > 0 ? 4 : 0;
  }
  if (cmd === 'pause-check') {
    const stored = [] as import('./samples').Run[];
    const at = rest.indexOf('--against');
    for (const f of at >= 0 ? rest.slice(at + 1).filter((x) => !x.startsWith('--')) : []) {
      stored.push(JSON.parse(readFileSync(f, 'utf8')) as import('./samples').Run);
    }
    const events = readEvents(ledger);
    const rec = reconcile(ledger, checkFor(judgmentsOf(plan, events)), undefined, events);
    const m = mergeShards(rec, 'pause-cal', 'cal');
    if (!m.run) {
      console.error('no calibration blocks of the validation are in yet');
      return 5;
    }
    const c = pauseCheck(m.run, stored, plan.pause);
    for (const x of c.criteria) {
      console.log(`${x.ok ? 'ok  ' : 'FAIL'} ${x.name}: ${x.detail}`);
    }
    console.log(c.passed ? `the ${plan.pause} ms pause passed its validation` : `the ${plan.pause} ms pause did NOT pass: keep 1000 ms`);
    atomicWrite(path.join(ledger, 'pause-validation.json'), `${JSON.stringify({ ...c, at: new Date().toISOString() }, null, 1)}\n`);
    return c.passed ? 0 : 1;
  }
  if (cmd === 'close') {
    if (lockHolder(path.join(ledger, 'queue.lock'))) {
      console.error('a queue is running this ledger: stop it first');
      return 4;
    }
    const code = await closeSteps(ledger, plan);
    appendEvent(ledger, { type: 'close', code });
    return code;
  }
  // run
  const release = takeQueueLock(ledger);
  rmSync(stopPath(ledger), { force: true });
  const awake = startKeepAwake();
  const env = new RealLedgerEnv(ledger, plan);
  try {
    const s = await runLedger(ledger, env, { batchMin: arg('--batch-min') ? Number(arg('--batch-min')) : undefined, forMin: arg('--for') ? Number(arg('--for')) : undefined, until: arg('--until') });
    return s.stopped === 'complete' || s.stopped === 'STOP' || s.stopped === 'the STOP file' || s.stopped === 'SIGINT' || s.stopped === 'SIGBREAK' || s.stopped === 'time' ? 0 : 1;
  } finally {
    awake?.stop();
    const lockDir = plan.hold.lockDir ? path.resolve(plan.hold.lockDir) : null;
    if (lockDir) {
      rmSync(lockDir, { recursive: true, force: true });
    }
    release();
  }
}

/** The end steps of a window (plain builds, the unit tests, the marker scans in the three worktrees), once, when the window is over. */
async function closeSteps(ledger: string, plan: LedgerPlan): Promise<number> {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npm = existsSync(npmCli) ? [process.execPath, npmCli] : ['npm'];
  let code = 0;
  for (const [tag, dir] of Object.entries(plan.worktrees)) {
    for (const [name, args] of [['unit', ['run', 'test:unit']], ['markers', ['run', 'scan:markers']]] as const) {
      console.log(`close: ${name} in ${tag}`);
      const r = spawnSync(npm[0], [...npm.slice(1), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 20 * 60 * 1000 });
      mkdirSync(path.join(ledger, 'logs'), { recursive: true });
      writeFileSync(path.join(ledger, 'logs', `close-${name}-${tag}.log`), `${r.stdout ?? ''}${r.stderr ?? ''}`);
      if (r.status !== 0) {
        console.log(`close: ${name} in ${tag} failed (exit ${String(r.status)})`);
        code = 1;
      }
    }
  }
  return code;
}

