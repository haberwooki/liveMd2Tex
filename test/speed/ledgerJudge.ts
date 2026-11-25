// Judging a judgment of a ledger (test/speed/README.md, "Measuring speed in batches"): compare.js --ledger DIR --judgment NAME.
// The rules of compare.ts are the rules here; this file only gathers what they judge:
//  - a row is judged only when every block the plan has for it is in (and its calibration has four usable blocks), also in
//    an interim judgment after a batch: a row measured in part is never judged, so no row is judged at a size the plan
//    did not set, and the 3-times-band rule never reads a half-measured row;
//  - Holm runs over the planned family, the rows not yet judged at p = 1 (compare.ts, plannedFamily): a FAIL on the rows
//    in hand is also a FAIL of the complete run, since Holm only rejects more when a p-value falls;
//  - a judgment with no failure and not every row in is exit 5, "open": never a PASS;
//  - the calibration is the pool (shards.ts, poolCalibration): this batch's blocks, with older blocks of the same
//    build and power mode when they pass the drift check.
// Exit codes: 0 PASS (every planned row judged), 1 FAIL (on the rows judged), 3 run again, 4 tool fault, 5 open.

import { readFileSync } from 'node:fs';
import { exitCodeOf, judgePaired, EXIT_OPEN, type PairedOptions, type Verdict } from './compare';
import { blocksOfReps, readPlan, type Cell, type JudgmentPlan, type LedgerPlan } from './ledgerPlan';
import { poolCalibration, mergeShards, reconcile, readEvents, blockKey, POOL_WINDOW_MS, type PoolRow, type Reconciled, type Role, type LedgerEvent, type CheckOptions } from './shards';
import { witnessProblems } from './standby';

export interface JudgmentResult {
  name: string;
  code: 0 | 1 | 3 | 4 | 5;
  verdict: 'PASS' | 'FAIL' | 'open' | 'run again' | 'tool fault';
  lines: string[];
  rowsPlanned: string[];
  rowsJudged: string[];
  /** Rows that failed as a judged FAIL of the change (not a tool fault or a run-again). */
  failedRows: string[];
  blocks: { cal: [number, number]; test: [number, number] };
  pool: PoolRow[];
  /** Rows whose calibration blocks need replacing (a lean or a position effect), and rows whose test blocks were noisy. */
  againCal: string[];
  againTest: string[];
  /** Why the judgment is open, when it is. */
  waiting: string[];
}

/** The judgments of a ledger: the plan's, and the reruns the events planned. */
export function judgmentsOf(plan: LedgerPlan, events: LedgerEvent[]): Record<string, JudgmentPlan> {
  const out = { ...plan.judgments };
  for (const e of events) {
    if (e.type === 'rerun-planned') {
      const j = e.judgment as JudgmentPlan;
      out[j.name] = j;
    }
  }
  return out;
}

/** The cells of a ledger: the plan's, those of the reruns the events planned, and the cells the queue planned for a row whose calibration was not fresh. */
export function cellsOf(plan: LedgerPlan, events: LedgerEvent[]): Cell[] {
  return [...plan.cells, ...events.filter((e) => e.type === 'rerun-planned' || e.type === 'topup-planned' || e.type === 'bundle-planned').flatMap((e) => e.cells as Cell[])];
}

/** The checks a judgment's shards are held to: P's epoch must name the day each shard ran on. */
export const checkFor = (judgments: Record<string, JudgmentPlan>) => (judgment: string): CheckOptions => ({ epochDay: judgments[judgment]?.epoch === 'auto' });

/**
 * The (doc, mode) -> blocks the plan has for a judgment's role, from its cells. With `withTopup`, the plan's own top-up cells
 * (the extra calibration blocks of `--cal-fresh` below 4; they have no `modes`) count too, past the blocks the repetitions
 * give: the queue needs them to number a bundle after them. The judging does not count them (a row needs four blocks, not
 * these particular ones).
 */
export function plannedBlocks(plan: LedgerPlan, cells: Cell[], j: JudgmentPlan, role: Role, withTopup = false): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const reps = role === 'cal' ? j.calReps : j.testReps;
  for (const c of cells.filter((x) => x.judgment === j.name && x.role === role && !x.bundle && (!x.topup || (withTopup && x.modes === undefined)))) {
    for (const m of j.modes) {
      const n = c.topup ? c.blocks[1] + 1 : blocksOfReps(reps[m], plan.restartEvery);
      const list = out.get(`${c.doc}:${m}`) ?? [];
      for (let b = c.blocks[0]; b <= Math.min(c.blocks[1], n - 1); b++) {
        list.push(b);
      }
      out.set(`${c.doc}:${m}`, list);
    }
  }
  return out;
}

const rowsOf = (j: JudgmentPlan): string[] => j.family.filter((r) => (j.rows ?? j.family).includes(r));

export function judgeJudgment(ledger: string, plan: LedgerPlan, name: string, o: { now?: Date; rec?: Reconciled; events?: LedgerEvent[]; judgments?: Record<string, JudgmentPlan> } = {}): JudgmentResult {
  const events = o.events ?? readEvents(ledger);
  const judgments = o.judgments ?? judgmentsOf(plan, events);
  const j = judgments[name];
  if (!j) {
    throw new Error(`no judgment ${name} in the ledger (${Object.keys(judgments).join(', ')})`);
  }
  const cells = cellsOf(plan, events);
  const rec = o.rec ?? reconcile(ledger, checkFor(judgments), undefined, events);
  const planned = rowsOf(j);
  const testPlan = plannedBlocks(plan, cells, j, 'test');
  const calPlan = plannedBlocks(plan, cells, j, 'cal');
  const have = (role: Role, key: string) => {
    const [doc, mode] = key.split(':');
    return (role === 'test' ? testPlan : calPlan).get(key)?.filter((b) => rec.done.has(blockKey(name, role, doc, mode, b))).length ?? 0;
  };
  const total = (role: Role) => [...(role === 'test' ? testPlan : calPlan).entries()].filter(([k]) => planned.includes(k)).reduce((t, [, v]) => t + v.length, 0);
  const done = (role: Role) => planned.reduce((t, k) => t + have(role, k), 0);
  const result = (r: Partial<JudgmentResult> & Pick<JudgmentResult, 'code' | 'verdict'>): JudgmentResult => ({
    name,
    lines: [],
    rowsPlanned: planned,
    rowsJudged: [],
    failedRows: [],
    blocks: { cal: [done('cal'), total('cal')], test: [done('test'), total('test')] },
    pool: [],
    againCal: [],
    againTest: [],
    waiting: [],
    ...r,
  });
  const testComplete = planned.filter((k) => (testPlan.get(k)?.length ?? 0) > 0 && have('test', k) === testPlan.get(k)?.length);
  if (testComplete.length === 0) {
    return result({ code: EXIT_OPEN, verdict: 'open', waiting: ['no row has all its planned blocks in yet'], lines: [header(name, [], planned, done, total)] });
  }
  const testMerged = mergeShards(rec, name, 'test');
  if (!testMerged.run) {
    return result({ code: 4, verdict: 'tool fault', lines: [header(name, [], planned, done, total), ...testMerged.problems.map((p) => `tool fault: ${p}`)] });
  }
  const testShards = rec.shards.filter((s) => s.judgment === name && s.role === 'test');
  // The calibration: this judgment's, and the earlier judgments it reruns (same build: their blocks may pool).
  const family = [name, ...(j.rerunOf ? [j.rerunOf] : []), ...Object.values(judgments).filter((x) => x.rerunOf === (j.rerunOf ?? name)).map((x) => x.name)];
  const calNames = [...new Set(family)];
  const calMerged = mergeShards(rec, calNames, 'cal', testMerged.run.machine);
  if (!calMerged.run) {
    return result({ code: 5, verdict: 'open', waiting: ['no calibration blocks in yet'], lines: [header(name, [], planned, done, total)] });
  }
  const calShards = rec.shards.filter((s) => calNames.includes(s.judgment) && s.role === 'cal' && !calMerged.dropped.some((d) => d.shard === s.id));
  const windowMs = plan.pool.windowHours * 3600 * 1000 || POOL_WINDOW_MS;
  // The batches the shards ran in (the queue's batch-start events): a calibration is fresh for a test of its own batch.
  const batchOf = new Map(events.filter((e) => e.type === 'batch-start').flatMap((e) => (e.shards as string[]).map((sid): [string, number] => [sid, e.n as number])));
  // Fresh calibration is this judgment's own, from a batch that also measured the row's counted test blocks (a rerun's pool
  // takes the original's blocks as older ones whatever their batch).
  const pool = poolCalibration(calMerged.run, calShards, testShards, testComplete, windowMs, batchOf.size > 0 ? batchOf : undefined, { done: rec.done, freshJudgment: name });
  const poolRow = new Map(pool.rows.map((r) => [r.row, r]));
  // A row is judged when its test blocks are in and its calibration has four blocks to use.
  const ready = testComplete.filter((k) => !poolRow.get(k)?.needsMore && (calPlan.get(k)?.length ?? 0) > 0);
  const waiting = testComplete.filter((k) => !ready.includes(k)).map((k) => `${k}: its calibration has ${poolRow.get(k) ? poolRow.get(k)!.fresh + poolRow.get(k)!.old : 0} blocks, fewer than 4`);
  if (ready.length === 0) {
    return result({ code: 5, verdict: 'open', waiting, pool: pool.rows, lines: [header(name, [], planned, done, total), ...waiting.map((w) => `waiting: ${w}`)] });
  }
  const run = { ...testMerged.run, samples: testMerged.run.samples.filter((s) => s.mode === 'warmup' || ready.includes(`${s.doc}:${s.mode}`)) };
  const opts: PairedOptions = {
    aim: j.aim.filter((a) => ready.includes(a)),
    band: pool.run,
    minPairs: 8,
    useCpu: true,
    outputsMayDiffer: false,
    preambleOutputs: j.judgeFlags.includes('--preamble-outputs'),
    // With every aimed row still unjudged the run holds guard rows only; the planned aimed rows stay out of their family.
    guards: j.judgeFlags.includes('--guards') || ready.every((k) => !j.aim.includes(k)),
    plannedFamily: j.family,
    plannedAim: j.aim,
    // The position check is a standing check on every calibration of a ledger.
    positionCheck: true,
  };
  const v: Verdict = judgePaired(run, opts);
  if (v.error) {
    return result({ code: 4, verdict: 'tool fault', lines: [header(name, ready, planned, done, total), `tool fault: ${v.error}`] });
  }
  let code: 0 | 1 | 3 | 4 | 5 = exitCodeOf(v);
  const witness = j.witness ? witnessProblems(run, { earlyOnB: j.earlyOnB }) : { faults: [], failures: [] };
  const lines = [header(name, ready, planned, done, total), ...v.lines];
  if (witness.faults.length > 0) {
    code = 4;
    lines.push('', ...witness.faults.map((f) => `tool fault in the witness: ${f}`));
  }
  const failedRows = ready.filter((k) => v.failures.some((f) => f.startsWith(`${k}: `) && v.kinds?.[f] === undefined));
  for (const w of witness.failures) {
    const row = w.split(':').slice(0, 2).join(':');
    if (ready.includes(row) && !failedRows.includes(row)) {
      failedRows.push(row);
    }
  }
  if (code === 0 && witness.failures.length > 0 && failedRows.length > 0) {
    code = 1;
    lines.push('', ...witness.failures.map((f) => `witness: ${f}`));
  }
  if (code === 0 && ready.length < planned.length) {
    code = EXIT_OPEN;
    lines.push(`OPEN: ${ready.length} of ${planned.length} rows judged; no PASS until every planned row is in`);
  } else if (code === 1) {
    lines.push(`FAIL settled on the rows measured (${ready.length} of ${planned.length} rows): ${failedRows.join(', ')}`);
  }
  const againCal: string[] = [];
  const againTest: string[] = [];
  for (const [msg, kind] of Object.entries(v.kinds ?? {})) {
    if (kind !== 'again') {
      continue;
    }
    const calRow = /^the calibration .*?'s row (\S+?:\S+?) /.exec(msg);
    const testRow = /^(\S+?:\S+?): /.exec(msg);
    if (calRow) {
      againCal.push(calRow[1]);
    } else if (testRow) {
      againTest.push(testRow[1]);
    }
  }
  const verdictName = code === 0 ? 'PASS' : code === 1 ? 'FAIL' : code === 3 ? 'run again' : code === 4 ? 'tool fault' : 'open';
  return result({ code, verdict: verdictName, lines, rowsJudged: ready, failedRows, pool: pool.rows, againCal: [...new Set(againCal)], againTest: [...new Set(againTest)], waiting });
}

function header(name: string, judged: string[], planned: string[], done: (r: Role) => number, total: (r: Role) => number): string {
  return `ledger judgment ${name}: rows judged ${judged.length} of ${planned.length}; blocks in: test ${done('test')} of ${total('test')}, calibration ${done('cal')} of ${total('cal')}`;
}

/** compare.js --ledger DIR --judgment NAME [--json]: the report, and the exit code (0 PASS, 1 FAIL, 3 run again, 4 tool fault, 5 open). */
export function ledgerMain(argv: string[]): void {
  const at = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = at('--ledger');
  const name = at('--judgment');
  if (!dir || !name) {
    console.error('usage: compare.js --ledger DIR --judgment NAME [--json]');
    process.exit(2);
  }
  try {
    const plan = readPlan(dir);
    const r = judgeJudgment(dir, plan, name);
    if (argv.includes('--json')) {
      console.log(JSON.stringify({ ...r, lines: undefined }, null, 1));
    } else {
      console.log(r.lines.join('\n'));
      for (const p of r.pool) {
        console.log(`calibration ${p.row}: ${p.fresh} fresh block${p.fresh === 1 ? '' : 's'}${p.old > 0 ? ` and ${p.old} older` : ''}; ${p.why}`);
      }
      console.log(r.code === 5 ? 'OPEN (no verdict)' : r.verdict);
    }
    process.exit(r.code);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(4);
  }
}

/** Reads a plan file for the callers that only have its path. */
export const readPlanFile = (file: string): LedgerPlan => JSON.parse(readFileSync(file, 'utf8')) as LedgerPlan;
