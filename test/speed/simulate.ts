// The simulation that decides the rerun policy of a ledger (test/speed/README.md, "Measuring speed in batches"): does
// rerunning only the rows that failed keep the false-revert rate of a correct change under 2 %, and keep the power to
// catch a real slowdown? A block bootstrap of stored A/A calibrations (result files of runs that compared a build with itself):
// a test and its calibration are drawn from the stored blocks of each row, a slowdown is put on B where a scenario says
// so, and the rules of compare.ts judge it as they judge a real run. Nothing here times anything.
//
//   node out/test/speed/simulate.js --aa FILE.json,FILE2.json [--trials 1500] [--rows doc:mode,...] [--seed 1] [--cross]
//
// Two ways to draw a test and its calibration: by default a random half of a row's stored blocks each (they come from
// the same runs, so the machine's speed is common to both: the false-FAIL rate is then optimistic); with --cross, each
// row's test is the blocks of one file and its calibration those of the other (a test and its calibration from two
// different runs an hour apart, as a ledger has them: closer to real, but only two files' worth of combinations).
//
// Policies compared, on the same first run:
//  - whole (the second window's policy): a FAIL in the first run, then a rerun of every row with fresh blocks;
//    reverted only if the rerun fails too.
//  - rows (the ledger): a FAIL in the first run, then a rerun of the failed rows alone with fresh blocks of their own and a fresh
//    calibration, Holm over the planned family of the whole judgment; reverted only if a row fails again.
// The stored blocks are few (two files give 8 blocks of a row, 4 for the test and 4 for the calibration), so the second run
// draws from the same blocks as the first: its noise is not independent of the first's, which makes the false-revert rate
// here an over-estimate (a pessimistic one) and the power an under-estimate.

import { readFileSync } from 'node:fs';
import { blocksOf, judgePaired } from './compare';
import { pairsOf, type HostRestart, type Pair, type Run, type Sample } from './samples';

export interface Block {
  /** The stored file the block is from. */
  src: number;
  row: string;
  doc: string;
  mode: string;
  pairs: Pair[];
  order: ('A' | 'B')[];
}

/** The blocks of a stored two-host calibration, by row. */
export function blocksByRow(runs: Run[]): Map<string, Block[]> {
  const out = new Map<string, Block[]>();
  for (const [src, run] of runs.entries()) {
    const pairs = pairsOf(run.samples);
    for (const row of new Set(pairs.map((p) => `${p.doc}:${p.mode}`))) {
      const g = pairs.filter((p) => `${p.doc}:${p.mode}` === row);
      for (const b of blocksOf(run, g)) {
        const start = Math.min(...b.map((p) => p.rep));
        const restart = (run.hostRestarts ?? []).find((r) => r.doc === b[0].doc && r.mode === b[0].mode && r.beforeRep === start);
        out.set(row, [...(out.get(row) ?? []), { src, row, doc: b[0].doc, mode: b[0].mode, pairs: b, order: restart?.order ?? ['A', 'B'] }]);
      }
    }
  }
  return out;
}

/** A seeded generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** A Run from chosen blocks of each row, repetitions renumbered block by block (the parity of each stays), B slowed by `slow(row)`. */
function runOf(template: Run, chosen: Map<string, Block[]>, slow: (row: string) => number): Run {
  const samples: Sample[] = [];
  const hostRestarts: HostRestart[] = [];
  for (const [row, blocks] of chosen) {
    blocks.forEach((b, idx) => {
      const base = idx * 4;
      const first = Math.min(...b.pairs.map((p) => p.rep));
      hostRestarts.push({ doc: b.doc, mode: b.mode, beforeRep: base, order: b.order, ms: [1, 1] });
      for (const p of b.pairs) {
        const rep = base + (p.rep - first);
        samples.push({ ...p.a, rep }, { ...p.b, rep, serviceMs: p.b.serviceMs * (1 + slow(row)), jobCpuMs: p.b.jobCpuMs === null ? null : p.b.jobCpuMs * (1 + slow(row)) });
      }
    });
  }
  return { ...template, samples, hostRestarts, hostStarts: [] };
}

export interface Draw {
  test: Run;
  cal: Run;
}

/**
 * One draw: for each row, a random half of its blocks for the test and the rest for the calibration, or with `cross` the
 * blocks of one stored file for the test and those of the other for the calibration (the file chosen by chance for each row).
 */
export function draw(template: Run, pool: Map<string, Block[]>, rows: string[], slow: (row: string) => number, r: () => number, cross = false, per = 4): Draw {
  const test = new Map<string, Block[]>();
  const cal = new Map<string, Block[]>();
  for (const row of rows) {
    const all = pool.get(row) ?? [];
    if (cross) {
      const s = r() < 0.5 ? 0 : 1;
      test.set(row, all.filter((b) => b.src === s).slice(0, per));
      cal.set(row, all.filter((b) => b.src === 1 - s).slice(0, per));
    } else {
      const sh = shuffle(all, r);
      test.set(row, sh.slice(0, per));
      cal.set(row, sh.slice(per, 2 * per));
    }
  }
  return { test: runOf(template, test, slow), cal: runOf(template, cal, () => 0) };
}

/** The rows that failed as a judged FAIL (a reason of the change, not a tool fault or a run-again). */
export function failedRows(run: Run, cal: Run, planned: string[], rows: string[]): string[] {
  const v = judgePaired(run, { aim: [], band: cal, minPairs: 8, useCpu: true, outputsMayDiffer: false, guards: true, plannedFamily: planned });
  return rows.filter((k) => v.failures.some((f) => f.startsWith(`${k}: `) && v.kinds?.[f] === undefined));
}

export interface Scenario {
  name: string;
  /** B's slowdown by row. */
  slow: (row: string) => number;
}

export interface PolicyRates {
  /** Runs whose first run failed (before any rerun). */
  firstFail: number;
  /** Reverted by the second window's policy: the whole run again, both fail. */
  whole: number;
  /** Reverted by the ledger policy: the failed rows again, a row fails again. */
  rows: number;
}

export function simulate(template: Run, pool: Map<string, Block[]>, rows: string[], scenario: Scenario, trials: number, seed: number, cross = false): PolicyRates {
  const r = rng(seed);
  let first = 0;
  let whole = 0;
  let byRows = 0;
  for (let t = 0; t < trials; t++) {
    const d1 = draw(template, pool, rows, scenario.slow, r, cross);
    const f1 = failedRows(d1.test, d1.cal, rows, rows);
    if (f1.length === 0) {
      continue;
    }
    first++;
    // the second window's policy: every row again, fresh blocks and calibration
    const dw = draw(template, pool, rows, scenario.slow, r, cross);
    if (failedRows(dw.test, dw.cal, rows, rows).length > 0) {
      whole++;
    }
    // the ledger: the failed rows again, judged with Holm over the planned family
    const dr = draw(template, pool, f1, scenario.slow, r, cross);
    if (failedRows(dr.test, dr.cal, rows, f1).length > 0) {
      byRows++;
    }
  }
  return { firstFail: first / trials, whole: whole / trials, rows: byRows / trials };
}

export const SCENARIOS = (rows: string[]): Scenario[] => {
  const one = rows.includes('article:save') ? 'article:save' : rows[0];
  return [
    { name: 'a correct change (no slowdown)', slow: () => 0 },
    { name: `1.5 % on ${one}`, slow: (row) => (row === one ? 0.015 : 0) },
    { name: `3 % on ${one}`, slow: (row) => (row === one ? 0.03 : 0) },
    { name: `5 % on ${one}`, slow: (row) => (row === one ? 0.05 : 0) },
    { name: `10 % on ${one}`, slow: (row) => (row === one ? 0.1 : 0) },
    { name: '0.5 % spread over every row', slow: () => 0.005 },
    { name: '1 % spread over every row', slow: () => 0.01 },
    { name: '1.5 % spread over every row', slow: () => 0.015 },
    { name: '2 % spread over every row', slow: () => 0.02 },
    { name: '3 % spread over every row', slow: () => 0.03 },
  ];
};

if (require.main === module) {
  const arg = (n: string, f: string) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : f;
  };
  const files = arg('--aa', '').split(',').filter(Boolean);
  if (files.length === 0) {
    console.error('usage: simulate.js --aa A.json,B.json [--trials 1500] [--rows doc:mode,...] [--seed 1]');
    process.exit(2);
  }
  const runs = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Run);
  const pool = blocksByRow(runs);
  const rows = arg('--rows', '') ? arg('--rows', '').split(',') : [...pool.keys()].filter((k) => (pool.get(k)?.length ?? 0) >= 8);
  const trials = Number(arg('--trials', '1500'));
  const cross = process.argv.includes('--cross');
  console.log(`${cross ? 'cross-run draws (test from one file, calibration from the other)' : 'split draws (half of the stored blocks each)'}; A/A files: ${files.length}; rows: ${rows.length} (${rows.join(', ')}); blocks per row: ${rows.map((k) => pool.get(k)?.length).join(',')}; trials ${trials} per scenario`);
  console.log('| scenario | first run FAILs | reverted, whole rerun (second window) | reverted, failed rows rerun (ledger) |');
  console.log('|---|---|---|---|');
  for (const s of SCENARIOS(rows)) {
    const x = simulate(runs[0], pool, rows, s, trials, Number(arg('--seed', '12345')), cross);
    const pctText = (v: number) => `${(100 * v).toFixed(1)} %`;
    console.log(`| ${s.name} | ${pctText(x.firstFail)} | ${pctText(x.whole)} | ${pctText(x.rows)} |`);
  }
}
