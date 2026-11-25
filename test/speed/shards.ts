// A speed run made of shards (test/speed/README.md, "Measuring speed in batches"). Each shard is one bench.js process with a
// journal (journal.ts); a ledger folder holds the plan, the events and the journals. The state of a ledger is the
// files: `reconcile` reads them and works out which blocks are in, with the same answer every time it reads the same
// files. This file holds what the queue and compare.js need to read a ledger: the per-shard checks, the done blocks,
// the merge of shards into one Run, and the pool of calibration blocks with its drift check.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { epochDay, epochDayProblem, localDay } from './assets';
import { blocksOf, busyStart, calibration, isNoisy, powerProblem, type CalibrationRow } from './compare';
import { median, signTestP } from './common';
import { readShard, recover, type BlockLine, type JournalRead } from './journal';
import { pairsOf, type HostRestart, type PowerMode, type PowerReading, type Run, type RunMachine, type Sample } from './samples';

export type Role = 'cal' | 'test';

/** How long a calibration block stays in the pool (a parameter; plan.pool.windowHours overrides it). */
export const POOL_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A calibration shard and a test shard that start within this long of each other are in one batch. */
export const SAME_BATCH_MS = 10 * 60 * 1000;
/** The drift check (below): a row's new calibration blocks may differ from its pool by this much and still pool. */
export const DRIFT = { dRatio: 2.5, speedShare: 0.2, blockWiden: 0.5, blockFloorPct: 1, leanP: 0.05, minUntiedForLean: 8 } as const;
/** A guard row's calibration needs this many blocks in all (compare.ts CALIBRATION_MIN_BLOCKS). */
export const MIN_CAL_BLOCKS = 4;

// ---- the ledger's files ------------------------------------------------------------------------------------------

export const shardsDir = (ledger: string): string => path.join(ledger, 'shards');
export const journalPath = (ledger: string, id: string): string => path.join(shardsDir(ledger), `${id}.blocks.jsonl`);
export const eventsPath = (ledger: string): string => path.join(ledger, 'events.jsonl');
export const stopPath = (ledger: string): string => path.join(ledger, 'STOP');

/** `<judgment>.<role>.g<generation>.<UTC time>`: the judgment may hold "-" and "#" but no ".". */
export function shardId(judgment: string, role: Role, gen: number, at: Date): string {
  return `${judgment}.${role}.g${gen}.${at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
}

export function parseShardId(id: string): { judgment: string; role: Role; gen: number; time: string } {
  const m = /^([^.]+)\.(cal|test)\.g(\d+)\.(.+)$/.exec(id);
  if (!m) {
    throw new Error(`${id} is not a shard id`);
  }
  return { judgment: m[1], role: m[2] as Role, gen: Number(m[3]), time: m[4] };
}

/** Block key: one per (judgment, role, document, mode, block). */
export const blockKey = (judgment: string, role: Role, doc: string, mode: string, block: number): string => `${judgment}|${role}|${doc}|${mode}|${block}`;

export interface LedgerEvent {
  at: string;
  type: string;
  [k: string]: unknown;
}

export function appendEvent(ledger: string, ev: Omit<LedgerEvent, 'at'> & { at?: string }): void {
  mkdirSync(ledger, { recursive: true });
  appendFileSync(eventsPath(ledger), `${JSON.stringify({ at: new Date().toISOString(), ...ev })}\n`);
}

export function readEvents(ledger: string): LedgerEvent[] {
  const file = eventsPath(ledger);
  if (!existsSync(file)) {
    return [];
  }
  const out: LedgerEvent[] = [];
  const rows = readFileSync(file, 'utf8').split('\n').filter((r) => r.trim() !== '');
  rows.forEach((r, i) => {
    try {
      out.push(JSON.parse(r) as LedgerEvent);
    } catch {
      if (i !== rows.length - 1) {
        throw new Error(`${file}: line ${i + 1} is not JSON`);
      }
    }
  });
  return out;
}

export interface LoadedShard {
  id: string;
  judgment: string;
  role: Role;
  gen: number;
  file: string;
  read: JournalRead;
  /** The shard's own Run (journal.ts, recover): its blocks with a closing power reading. */
  run: Run;
}

/** Every shard of a ledger that has a header, oldest first. A journal with no header (killed before it began) is left out. */
export function loadShards(ledger: string): LoadedShard[] {
  const dir = shardsDir(ledger);
  if (!existsSync(dir)) {
    return [];
  }
  const out: LoadedShard[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.blocks.jsonl')).sort()) {
    const file = path.join(dir, name);
    const read = readShard(file);
    const run = recover(file);
    if (!read || !run) {
      continue;
    }
    const id = read.header.shard;
    const { judgment, role, gen } = parseShardId(id);
    out.push({ id, judgment, role, gen, file, read, run });
  }
  return out.sort((a, b) => Date.parse(a.read.header.started) - Date.parse(b.read.header.started) || a.id.localeCompare(b.id));
}

// ---- per-shard checks -----------------------------------------------------------------------------------------------

export interface CheckOptions {
  noWsl?: boolean;
  noPower?: boolean;
  /** P: the shard's epoch must name the local date its run started on (assets.ts, epochDayProblem). N: the epoch is fixed. */
  epochDay?: boolean;
}

export interface ShardCheck {
  /** A problem with the whole shard (a busy start, a power reading that is not mains, another day's epoch): every block is void. */
  shardProblems: string[];
  accepted: BlockLine[];
  voids: { block: BlockLine; why: string }[];
}

/**
 * The checks compare.js makes on a whole run, made on one shard: its start (CPU, WSL load, free memory), its power
 * readings (mains, no gap over 90 s through the shard), the epoch's day for P, a block with its closing power reading,
 * and a block with more than half its pairs noisy. They read only the shard's files, never a verdict, so which blocks
 * are void is the same whenever it is worked out.
 */
export function checkShard(s: LoadedShard, o: CheckOptions = {}): ShardCheck {
  const problems: string[] = [];
  const busy = busyStart(s.run, Boolean(o.noWsl));
  if (busy) {
    problems.push(`the shard started busy or cannot show its start (${busy})`);
  }
  const power = powerProblem(s.run, Boolean(o.noPower));
  if (power) {
    problems.push(power);
  }
  if (o.epochDay) {
    const epoch = s.run.machine.engineEnv?.SOURCE_DATE_EPOCH;
    const day = epoch ? epochDayProblem(epoch, new Date(s.read.header.started)) : 'no epoch recorded';
    if (day) {
      problems.push(day);
    }
  }
  for (const f of s.run.failedRows ?? []) {
    problems.push(`the benchmark could not run ${f.doc}'s rows (${f.error})`);
  }
  const voids: ShardCheck['voids'] = s.read.unpowered.map(({ block, why }) => ({ block, why }));
  if (problems.length > 0) {
    return { shardProblems: problems, accepted: [], voids: [...voids, ...s.read.blocks.map((block) => ({ block, why: problems.join('; ') }))] };
  }
  const accepted: BlockLine[] = [];
  for (const block of s.read.blocks) {
    const pairs = pairsOf(block.samples);
    const noisy = pairs.filter(isNoisy).length;
    if (pairs.length > 0 && noisy * 2 > pairs.length) {
      voids.push({ block, why: `${noisy} of ${pairs.length} pairs noisy` });
    } else {
      accepted.push(block);
    }
  }
  return { shardProblems: [], accepted, voids };
}

// ---- reconcile -----------------------------------------------------------------------------------------------------

export interface DoneBlock {
  shard: string;
  line: BlockLine;
  judgment: string;
  role: Role;
}

export interface Reconciled {
  shards: LoadedShard[];
  checks: Map<string, ShardCheck>;
  /** The blocks that count, by block key. A replacement of a void block is the block's first accepted line. */
  done: Map<string, DoneBlock>;
  /** Blocks that were void (with the shard and the reason): their cells need a replacement. */
  voids: { key: string; shard: string; why: string }[];
  /** A block a second shard wrote after one was already in: not counted, not merged. */
  duplicates: { key: string; shard: string }[];
}

/**
 * Works out which blocks of a ledger are in. A block counts when its line is whole, has its closing power reading and
 * passed its shard's checks; the first shard to write it counts, and a later shard's copy is a duplicate that is never
 * counted or merged (a replacement for a void block is the first accepted line). `check(judgment)` gives the checks
 * a judgment's shards are held to.
 */
export function reconcile(ledger: string, check: (judgment: string, role: Role) => CheckOptions = () => ({}), shards: LoadedShard[] = loadShards(ledger), events: LedgerEvent[] = readEvents(ledger)): Reconciled {
  // A void event (the queue's, for a row of a calibration that leans or of a test that was noisy: rules that read the
  // block's own data and never the verdict) takes a shard's blocks of one row out of the count.
  const voided = new Set(events.filter((e) => e.type === 'void').map((e) => `${String(e.shard)}|${String(e.doc)}|${String(e.mode)}`));
  const checks = new Map<string, ShardCheck>();
  const done = new Map<string, DoneBlock>();
  const voids: Reconciled['voids'] = [];
  const duplicates: Reconciled['duplicates'] = [];
  for (const s of shards) {
    const c = checkShard(s, check(s.judgment, s.role));
    checks.set(s.id, c);
    for (const v of c.voids) {
      voids.push({ key: blockKey(s.judgment, s.role, v.block.doc, v.block.mode, v.block.block), shard: s.id, why: v.why });
    }
    for (const line of c.accepted) {
      const key = blockKey(s.judgment, s.role, line.doc, line.mode, line.block);
      if (voided.has(`${s.id}|${line.doc}|${line.mode}`)) {
        voids.push({ key, shard: s.id, why: 'void by the queue (a row rule)' });
      } else if (done.has(key)) {
        duplicates.push({ key, shard: s.id });
      } else {
        done.set(key, { shard: s.id, line, judgment: s.judgment, role: s.role });
      }
    }
  }
  return { shards, checks, done, voids, duplicates };
}

/** The carried state a block `block` of a row starts from: the carry in the counted line of block - 1. */
export function carryOf(done: Map<string, DoneBlock>, judgment: string, role: Role, doc: string, mode: string, block: number): BlockLine['carry'] | undefined {
  return done.get(blockKey(judgment, role, doc, mode, block - 1))?.line.carry;
}

// ---- identity and the merge ----------------------------------------------------------------------------------------

/** The variables of the shard's own that differ from shard to shard and say nothing about the build. */
const SHARD_ENV = new Set(['LIVEMD2TEX_SPEED_START_LOAD', 'LIVEMD2TEX_SPEED_PARENT_PID']);

/**
 * What must be equal in every shard of a judgment and role (and of its calibration): the build, the flags, the runtime.
 * The build is the hashes of the host bundles. The queue checks the digest of every file a run loads (ledgerQueue.ts,
 * buildIdentity) before and after each shard, and that is what binds; the git commit and the dirty flag are records
 * only, so a docs commit or an untracked file between two sittings does not make the merge refuse a judgment after the
 * quiet time is spent.
 */
function identityOf(m: RunMachine & Record<string, unknown>): Record<string, unknown> {
  const env = Object.fromEntries(Object.entries(m.env ?? {}).filter(([k]) => !SHARD_ENV.has(k)).sort());
  return { hostArgs: m.hostArgs, data: m.dataSha, engine: m.engineSha, build: m.build ? { engineHostSha: m.build.engineHostSha, engineWorkerSha: m.build.engineWorkerSha } : m.build, runtime: m.runtime, ab: m.ab, abHost: m.abHost, abData: m.abDataSha ?? m.abData, abEnv: m.abEnv, abEngine: m.abEngineSha ?? m.abEngine, restartEvery: m.restartEvery, pauseMs: m.pauseMs, preamblePasses: m.preamblePasses, prepareNext: m.prepareNext, idleWait: m.idleWait, env };
}

/** What differs between two shards' identities (field names), empty when they match. */
export function identityDiff(a: RunMachine, b: RunMachine): string[] {
  const x = identityOf(a as RunMachine & Record<string, unknown>);
  const y = identityOf(b as RunMachine & Record<string, unknown>);
  return Object.keys(x).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
}

/** Whether two shards ran in the same power mode: the same plan and the same top CPU clock. */
export function samePowerMode(a: PowerMode | undefined, b: PowerMode | undefined): boolean {
  if (!a || !b) {
    return !a && !b;
  }
  return a.plan === b.plan && a.maxMHz === b.maxMHz;
}

export interface Merged {
  /** null when the shards do not share an identity (the whole merge is refused). */
  run: Run | null;
  /** Why the merge was refused. */
  problems: string[];
  /** The blocks in it, by block key. */
  blocks: string[];
}

/** One Run from the counted blocks of the given shards (those of one judgment and role), with every sample marked with its shard. */
export function mergeShards(rec: Reconciled, judgment: string | string[], role: Role, against?: RunMachine): Merged & { dropped: { shard: string; why: string }[] } {
  const names = Array.isArray(judgment) ? judgment : [judgment];
  const mine = rec.shards.filter((s) => names.includes(s.judgment) && s.role === role);
  const dropped: { shard: string; why: string }[] = [];
  const parts = mine
    .map((s) => ({ s, blocks: [...rec.done.values()].filter((d) => d.shard === s.id).map((d) => d.line) }))
    .filter((p) => p.blocks.length > 0);
  if (parts.length === 0) {
    return { run: null, problems: [], blocks: [], dropped };
  }
  if (against) {
    // A calibration pool: a shard of another build, runtime or pause is left out (a code change invalidates the
    // calibrations of that worktree), where the shards of a run that must be one are refused as a whole.
    const ignore = new Set(['env', 'ab', 'abHost', 'abEnv', 'abData', 'abEngine', 'prepareNext', 'preamblePasses']);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      const diff = identityDiff(against, p.s.run.machine).filter((k) => !ignore.has(k));
      if (diff.length > 0) {
        dropped.push({ shard: p.s.id, why: `another ${diff.join(', ')}` });
        parts.splice(i, 1);
      }
    }
    if (parts.length === 0) {
      return { run: null, problems: [], blocks: [], dropped };
    }
  }
  const first = parts[0].s;
  const problems = against ? [] : parts.slice(1).flatMap((p) => {
    const diff = identityDiff(first.run.machine, p.s.run.machine);
    return diff.length > 0 ? [`shard ${p.s.id} differs from ${first.id} in ${diff.join(', ')}`] : [];
  });
  if (problems.length > 0) {
    return { run: null, problems, blocks: [], dropped };
  }
  return { run: buildRun(parts), problems: [], blocks: parts.flatMap((p) => p.blocks.map((b) => blockKey(p.s.judgment, p.s.role, b.doc, b.mode, b.block))), dropped };
}

/** A Run from parts of shards (`blocks` of each shard that count): samples keep their global rep and get their shard's id. */
export function buildRun(parts: { s: LoadedShard; blocks: BlockLine[] }[]): Run {
  const first = parts[0].s;
  const readings: PowerReading[] = parts.flatMap((p) => p.s.read.readings);
  // Judgments number their repetitions from 0, so blocks of one row from two judgments (a rerun's, the original's) would
  // pair with each other: the repetitions of the second judgment on are moved up by a multiple of 10000 (even: the order of a pair's sides keeps its parity).
  const judgments = [...new Set(parts.map((p) => p.s.judgment))];
  const shift = (judgment: string): number => judgments.indexOf(judgment) * 10000;
  const samples: Sample[] = parts.flatMap((p) => p.blocks.flatMap((b) => b.samples.map((x) => ({ ...x, rep: x.rep + shift(p.s.judgment), shard: p.s.id }))));
  const hostRestarts: HostRestart[] = parts.flatMap((p) => p.blocks.flatMap((b) => b.hostRestarts.map((h) => ({ ...h, beforeRep: h.beforeRep + shift(p.s.judgment) }))));
  const rowFacts = <T>(pick: (r: Run) => Record<string, T> | undefined): Record<string, T> => Object.assign({}, ...parts.map((p) => pick(p.s.run) ?? {}));
  const docsWithBlocks = (from: number) => new Set(parts.slice(from).flatMap((p) => p.blocks.map((b) => b.doc)));
  // A failed row counts unless a later shard has blocks for the document.
  const failedRows = parts.flatMap((p, i) => (p.s.run.failedRows ?? []).filter((f) => !docsWithBlocks(i + 1).has(f.doc)));
  const times = parts.map((p) => Date.parse(p.s.read.header.started));
  const ends = parts.map((p) => Date.parse(p.s.run.finished ?? p.s.read.header.started));
  const preambleChecks = rowFacts((r) => r.preambleChecks);
  const preamblePassesRun = rowFacts((r) => r.preamblePassesRun);
  const preambleCounts = rowFacts((r) => r.preambleCounts);
  return {
    label: first.run.label,
    started: new Date(Math.min(...times)).toISOString(),
    finished: new Date(Math.max(...ends)).toISOString(),
    machine: { ...first.run.machine, power: { readings } },
    samples,
    hostStarts: parts.flatMap((p) => p.s.run.hostStarts),
    hostRestarts,
    memory: rowFacts((r) => r.memory),
    ...(Object.keys(preambleChecks).length > 0 ? { preambleChecks } : {}),
    ...(Object.keys(preamblePassesRun).length > 0 ? { preamblePassesRun } : {}),
    ...(Object.keys(preambleCounts).length > 0 ? { preambleCounts } : {}),
    ...(failedRows.length > 0 ? { failedRows } : {}),
    merged: { shards: parts.map((p) => p.s.id) },
  };
}

// ---- the calibration pool ----------------------------------------------------------------------------------------

export interface PoolRow {
  row: string;
  /** Blocks of this row from the test's own batch, and from older batches that were pooled with them. */
  fresh: number;
  old: number;
  pooled: boolean;
  /** Why older blocks were or were not pooled, in words. */
  why: string;
  /** The row has fewer than MIN_CAL_BLOCKS blocks to use: the ledger adds calibration blocks. */
  needsMore: boolean;
}

export interface Pool {
  run: Run;
  rows: PoolRow[];
  /** Calibration shards left out and why (another build, another power mode, older than the window). */
  left: { shard: string; why: string }[];
}

/**
 * The blocks a calibration run holds for a row, from the samples' repetitions in groups of restartEvery, per shard. Used
 * only when the counted blocks are not at hand (poolCalibration takes them from the reconciled ledger when it is given
 * them): a one-host row has one block median in all (compare.ts, blocksOf), so the median count says nothing of how many
 * blocks were measured.
 */
export function journalBlocks(run: Run): number {
  const every = run.machine.restartEvery && run.machine.restartEvery > 0 ? run.machine.restartEvery : 4;
  return new Set(pairsOf(run.samples).map((p) => `${p.a.shard ?? ''}|${Math.floor(p.rep / every)}`)).size;
}

const pct = (x: number): string => `${Math.round(x * 10) / 10} %`;

/**
 * The calibration for a test: the calibration shards of its judgment in `merged` (their counted blocks, one Run),
 * with each row's blocks from older batches pooled with the fresh ones only when the row's fresh blocks agree with
 * them. A calibration shard is fresh for a row only when it ran in the same batch as counted test blocks of that row (the
 * machine state is the test's): with no batch record, when it started within SAME_BATCH_MS of a test shard of the row. It
 * is old when it is within the pool window of a test shard, and left out when it is older, of another build, or ran under
 * another power mode. Nothing else makes a calibration fresh: not the shard's cell ids, not a later measurement of the
 * row: a row with fewer than four fresh blocks is measured again with its test (the queue's bundle).
 *
 * `o.done` is the ledger's counted blocks (shards.ts, reconcile): with it, a test shard holds a row's test blocks only
 * if they count (a voided shard does not), and the blocks of a row are the block lines in it. `o.freshJudgment` limits
 * fresh calibration to the shards of that judgment: a rerun has fresh blocks and a fresh calibration of its own, and the
 * original judgment's blocks, whatever batch they ran in, are older ones for it.
 *
 * The drift check, per row, on the fresh blocks against the older ones: the fresh blocks do not lean on their own
 * (two-sided sign test below DRIFT.leanP, from DRIFT.minUntiedForLean untied pairs); each fresh block's median of
 * (B - A) / A lies within the older blocks' range widened by half of it (and at least a point); d, the median of
 * |B - A| / A, is within a factor DRIFT.dRatio of the older rows' d (two identical calibrations of 2026-11-15 gave d
 * 2.2 times apart); and A's median time is within DRIFT.speedShare of the older one (the machine was as fast). A row
 * that fails the check uses its fresh blocks only.
 */
export function poolCalibration(merged: Run, calShards: LoadedShard[], testShards: LoadedShard[], rows: string[], windowMs: number = POOL_WINDOW_MS, batchOf?: Map<string, number>, o: { done?: Map<string, DoneBlock>; freshJudgment?: string } = {}): Pool {
  const left: Pool['left'] = [];
  const inWindow = new Set<string>();
  const testStarts = testShards.map((t) => Date.parse(t.read.header.started));
  const refMachine = testShards[0]?.run.machine ?? calShards[0]?.run.machine;
  for (const c of calShards) {
    const start = Date.parse(c.read.header.started);
    const near = Math.min(...testStarts.map((t) => Math.abs(t - start)), Infinity);
    const diff = refMachine ? identityDiff(refMachine, c.run.machine).filter((k) => !(k === 'env' || k === 'ab' || k === 'abHost' || k === 'abEnv' || k === 'abData' || k === 'abEngine' || k === 'prepareNext' || k === 'preamblePasses')) : [];
    if (diff.length > 0) {
      left.push({ shard: c.id, why: `another build or runtime (${diff.join(', ')})` });
    } else if (refMachine && !samePowerMode(refMachine.powerMode, c.run.machine.powerMode)) {
      left.push({ shard: c.id, why: `another power mode (${c.run.machine.powerMode?.plan ?? '?'}, ${c.run.machine.powerMode?.maxMHz ?? '?'} MHz, against ${refMachine.powerMode?.plan ?? '?'}, ${refMachine.powerMode?.maxMHz ?? '?'} MHz)` });
    } else if (near <= windowMs || testShards.length === 0) {
      inWindow.add(c.id);
    } else {
      left.push({ shard: c.id, why: `${Math.round(near / 3600000)} h from the nearest test shard, past the pool's ${Math.round(windowMs / 3600000)} h` });
    }
  }
  const sub = (ids: (id: string) => boolean, key?: string): Run => ({ ...merged, samples: merged.samples.filter((s) => s.shard !== undefined && ids(s.shard) && (key === undefined || `${s.doc}:${s.mode}` === key || s.mode === 'warmup')) });
  const report: PoolRow[] = [];
  const keep = new Set<string>();
  const calById = new Map(calShards.map((c) => [c.id, c]));
  for (const row of rows) {
    // A calibration is fresh for a row when it ran in a batch (under one hold) with a test shard that holds the row's counted
    // test blocks (any one of them: a calibration that shares a batch with one counted test shard of the row is fresh, though
    // others of the row's test shards ran in other batches); with no batch record, when it started within SAME_BATCH_MS of such a test shard.
    const mine = testShards.filter((t) => (o.done ? [...o.done.values()].some((d) => d.shard === t.id && d.role === 'test' && `${d.line.doc}:${d.line.mode}` === row) : t.read.blocks.some((b) => `${b.doc}:${b.mode}` === row)));
    const testBatches = new Set(mine.map((t) => batchOf?.get(t.id)).filter((b): b is number => b !== undefined));
    const starts = mine.map((t) => Date.parse(t.read.header.started));
    const isFresh = (id: string): boolean => {
      const c = calById.get(id);
      if (!c || !inWindow.has(id) || (o.freshJudgment !== undefined && c.judgment !== o.freshJudgment)) {
        return false;
      }
      return batchOf ? testBatches.has(batchOf.get(id) ?? -1) : starts.some((t) => Math.abs(t - Date.parse(c.read.header.started)) <= SAME_BATCH_MS);
    };
    const isOld = (id: string) => inWindow.has(id) && !isFresh(id);
    const blocksIn = (ids: (id: string) => boolean): number => (o.done ? [...o.done.values()].filter((d) => d.role === 'cal' && ids(d.shard) && `${d.line.doc}:${d.line.mode}` === row).length : journalBlocks(sub(ids, row)));
    const f = calibration(sub(isFresh, row)).get(row);
    const oldRow = calibration(sub(isOld, row)).get(row);
    const nf = f ? blocksIn(isFresh) : 0;
    const no = oldRow ? blocksIn(isOld) : 0;
    let pooled = false;
    let why = no === 0 ? 'no older blocks in the window' : '';
    if (f && oldRow && no > 0) {
      const problems = driftProblems(f, oldRow, sub(isFresh, row), sub(isOld, row));
      pooled = problems.length === 0;
      why = pooled ? `${no} older block${no === 1 ? '' : 's'} pooled: the fresh blocks agree` : `fresh blocks only: ${problems.join('; ')}`;
    } else if (!f && no > 0) {
      why = `${no} block${no === 1 ? '' : 's'} from other batches than the row's test, and no fresh blocks: the queue measures the row again, calibration and test in one batch`;
    }
    const used = pooled ? nf + no : nf;
    report.push({ row, fresh: nf, old: pooled ? no : 0, pooled, why, needsMore: used < MIN_CAL_BLOCKS });
    for (const id of inWindow) {
      if (isFresh(id) || (pooled && isOld(id))) {
        keep.add(`${id}|${row}`);
      }
    }
  }
  const samples = merged.samples.filter((s) => s.shard !== undefined && keep.has(`${s.shard}|${s.doc}:${s.mode}`));
  return { run: { ...merged, samples, merged: { shards: [...new Set(samples.map((s) => s.shard as string))] } }, rows: report, left };
}

/** Why a row's fresh calibration blocks disagree with its older ones (empty: they agree). */
export function driftProblems(f: CalibrationRow, o: CalibrationRow, freshRun: Run, oldRun: Run): string[] {
  const out: string[] = [];
  const untied = f.faster + f.slower;
  if (untied >= DRIFT.minUntiedForLean) {
    const p = Math.min(1, 2 * Math.min(signTestP(f.faster, untied), signTestP(f.slower, untied)));
    if (p < DRIFT.leanP) {
      out.push(`the fresh blocks lean (B ${f.faster > f.slower ? 'faster' : 'slower'} in ${Math.max(f.faster, f.slower)} of ${untied}, p ${p.toFixed(3)})`);
    }
  }
  if (o.blocks.length > 0 && f.blocks.length > 0) {
    const lo = Math.min(...o.blocks);
    const hi = Math.max(...o.blocks);
    const widen = Math.max(DRIFT.blockFloorPct, DRIFT.blockWiden * (hi - lo));
    const out1 = f.blocks.filter((b) => b < lo - widen || b > hi + widen);
    if (out1.length > 0) {
      out.push(`block median${out1.length === 1 ? '' : 's'} ${out1.map(pct).join(', ')} outside the pool's ${pct(lo)} to ${pct(hi)} widened by ${pct(widen)}`);
    }
  }
  if (o.wall > 0 && (f.wall / o.wall > DRIFT.dRatio || o.wall / f.wall > DRIFT.dRatio)) {
    out.push(`d ${pct(f.wall)} against the pool's ${pct(o.wall)} (more than ${DRIFT.dRatio} times apart)`);
  }
  const speed = (r: Run) => median(pairsOf(r.samples).map((p) => p.a.serviceMs));
  const sf = speed(freshRun);
  const so = speed(oldRun);
  if (Number.isFinite(sf) && Number.isFinite(so) && so > 0 && Math.abs(sf / so - 1) > DRIFT.speedShare) {
    out.push(`A's median time ${Math.round(sf)} ms against the pool's ${Math.round(so)} ms (the machine ran ${pct(100 * Math.abs(sf / so - 1))} ${sf < so ? 'faster' : 'slower'})`);
  }
  return out;
}

// ---- helpers the queue and the judge share -------------------------------------------------------------------------

export { blocksOf, epochDay, localDay };

/** The age of a calibration block for the report, hours. */
export const ageHours = (line: BlockLine, now: Date): number => Math.round(((now.getTime() - line.endedAt) / 3600000) * 10) / 10;
