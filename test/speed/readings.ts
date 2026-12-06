// Two readers a window needs beside the pass rule (test/speed/README.md). Neither judges
// a change through compare.js; both print what the rules below say about a result file.
//
//   node out/test/speed/readings.js measures m0=FILE m1a=FILE m1b=FILE m1c=FILE [m2=FILE ...]
//     The measures' reading for the TeX step on article:quick: noise (the larger of
//     m0's band and 4 ms), whether each run costs (median B - A above noise, B slower in a sign test of p <= 0.05, which is
//     12 of 16 pairs), R for each run (the mean of the two m1 runs on each side of it), whether m1 shows a cost, and
//     for each variant "about as much as m1", "most of", "part" or "little", or "not read".
//   node out/test/speed/readings.js flag --paired FILE --band CAL.json
//     The flag-row verdict, for each row whose samples carry an untimed pass that ended on its own: B's
//     flagged pass slower than A's by at most max(30 ms, the row's band), B's total of the flagged pass and the follow
//     faster by more than max(30 ms, the row's band), and faster in a sign test of p <= 0.05 (17 of 24 pairs).

import { readFileSync } from 'node:fs';
import { calibration } from './compare';
import { median, r1, signTestP } from './common';
import { pairsOf, type Pair, type Run, type Sample } from './samples';

/** The floor of the noise and of the flag-row limits, ms. */
export const NOISE_FLOOR_MS = 4;
export const FLAG_LIMIT_MS = 30;
const ROW = 'article:quick';

/** The TeX step of a sample: the time in the TeX programs (pdflatex, xelatex, lualatex, latex), ms. */
export function texMs(s: Sample): number {
  return Object.entries(s.tools ?? {})
    .filter(([name]) => /^(pdf|xe|lua)?latex(\.exe)?$/i.test(name))
    .reduce((n, [, v]) => n + v.ms, 0);
}

const rowPairs = (run: Run, row = ROW): Pair[] => pairsOf(run.samples).filter((p) => `${p.doc}:${p.mode}` === row);

/** The band (ms) of a run's row from its own pairs: max(3 d / sqrt(n), 3 d_block / sqrt(blocks)) of A's median wall time. */
export function bandMs(run: Run, row = ROW): number {
  const cal = calibration(run).get(row);
  const g = rowPairs(run, row);
  if (!cal || g.length === 0) {
    return NaN;
  }
  const blocks = Math.max(1, cal.blocks.length);
  const pct = Math.max((3 * cal.wall) / Math.sqrt(g.length), (3 * cal.blockWall) / Math.sqrt(blocks));
  return (pct / 100) * median(g.map((p) => p.a.serviceMs));
}

export interface MeasureRun {
  name: string;
  /** Median of B - A of the TeX step, ms. */
  medianMs: number;
  slower: number;
  untied: number;
  /** Median of B - A of the wall time, of hiddenWaitMs, and of the peak memory (MiB, from the host's last answer), if known. */
  wallMs: number;
  hiddenWaitMs: number;
  peakMemMiB: number | null;
  costs: boolean;
}

export function measureRun(name: string, run: Run, noiseMs: number): MeasureRun {
  const g = rowPairs(run);
  const d = g.map((p) => texMs(p.b) - texMs(p.a));
  const slower = d.filter((x) => x > 0).length;
  const untied = d.filter((x) => x !== 0).length;
  const medianMs = median(d);
  const memory = run.memory?.article;
  const peak = memory?.A?.maxRss !== undefined && memory.B?.maxRss !== undefined ? (memory.B.maxRss - memory.A.maxRss) / 1048576 : null;
  return {
    name,
    medianMs,
    slower,
    untied,
    wallMs: median(g.map((p) => p.b.serviceMs - p.a.serviceMs)),
    hiddenWaitMs: median(g.map((p) => (p.b.hiddenWaitMs ?? NaN) - (p.a.hiddenWaitMs ?? NaN))),
    peakMemMiB: peak,
    costs: medianMs > noiseMs && signTestP(slower, untied) <= 0.05,
  };
}

export type Reading = 'costs' | 'does not cost' | 'not read' | 'about as much as m1' | 'most of m1' | 'part of m1' | 'little';

/**
 * The reading of one variant against R: about as much as m1 (within the noise of R), most of m1 (60 % of R or more),
 * part of m1, or little (under 40 %, or no cost); "not read" when R is under 3 x noise or the two m1 runs differ by
 * more than 8 ms.
 */
export function readVariant(v: MeasureRun, r: number, m1Spread: number, noiseMs: number): Reading {
  if (!Number.isFinite(r) || r < 3 * noiseMs || m1Spread > 2 * noiseMs) {
    return 'not read';
  }
  if (!v.costs) {
    return 'little';
  }
  if (Math.abs(v.medianMs - r) <= noiseMs) {
    return 'about as much as m1';
  }
  const share = v.medianMs / r;
  return share >= 0.6 ? 'most of m1' : share < 0.4 ? 'little' : 'part of m1';
}

/** The whole reading as lines of Markdown. `runs` are the named result files, m1a, m1b and m1c among them. */
export function measuresReading(runs: Record<string, Run>): string[] {
  const m0 = runs.m0 ? bandMs(runs.m0) : NaN;
  const noise = Math.max(Number.isFinite(m0) ? m0 : 0, NOISE_FLOOR_MS);
  const read = Object.entries(runs).map(([name, run]) => measureRun(name, run, noise));
  const by = (n: string) => read.find((m) => m.name === n);
  const lines = [`measures on ${ROW}: noise ${r1(noise)} ms (m0's band ${Number.isFinite(m0) ? r1(m0) : 'unknown'} ms, floor ${NOISE_FLOOR_MS} ms)`, ''];
  lines.push('| run | TeX step B - A, ms | B slower in | costs | wall B - A, ms | hiddenWaitMs B - A, ms | peak memory B - A, MiB | R | reading |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  const m1 = ['m1a', 'm1b', 'm1c'].map(by);
  // R: m2 to m5 sit between m1a and m1b, m6 to m10 between m1b and m1c; m1 itself has none.
  const refs = (name: string): [MeasureRun | undefined, MeasureRun | undefined] => {
    const n = Number(/^m(\d+)/.exec(name)?.[1] ?? NaN);
    return n >= 2 && n <= 5 ? [m1[0], m1[1]] : [m1[1], m1[2]];
  };
  for (const v of read) {
    const isM1 = /^m1[abc]$/.test(v.name);
    let reading: string;
    let rText = '-';
    if (v.name === 'm0') {
      reading = 'the old order on both sides';
    } else if (isM1) {
      reading = v.costs ? 'costs' : 'does not cost';
    } else {
      const [x, y] = refs(v.name);
      const r = x && y ? (x.medianMs + y.medianMs) / 2 : NaN;
      rText = Number.isFinite(r) ? r1(r) + '' : 'unknown';
      reading = readVariant(v, r, x && y ? Math.abs(x.medianMs - y.medianMs) : NaN, noise);
    }
    lines.push(`| ${v.name} | ${r1(v.medianMs)} | ${v.slower} of ${v.untied} | ${v.costs ? 'yes' : 'no'} | ${r1(v.wallMs)} | ${r1(v.hiddenWaitMs)} | ${v.peakMemMiB === null ? '-' : r1(v.peakMemMiB)} | ${rText} | ${reading} |`);
  }
  const costing = m1.filter((m): m is MeasureRun => m !== undefined && m.costs);
  const rAll = m1.filter((m): m is MeasureRun => m !== undefined).map((m) => m.medianMs);
  const rMean = rAll.length > 0 ? rAll.reduce((a, b) => a + b, 0) / rAll.length : NaN;
  lines.push('', `m1 shows a cost: ${costing.length > 0 && rMean >= 2 * noise ? 'yes' : 'no'} (${costing.length} of ${m1.filter(Boolean).length} m1 runs cost; mean ${Number.isFinite(rMean) ? r1(rMean) : 'unknown'} ms against ${r1(2 * noise)} ms)`);
  return lines;
}

export interface FlagRowResult {
  row: string;
  pairs: number;
  /** Median of B - A of the flagged pass, and of the total of the flagged pass and the follow, ms. */
  flaggedMs: number;
  totalMs: number;
  limitMs: number;
  faster: number;
  untied: number;
  pass: boolean;
  why: string[];
}

/**
 * The flag-row verdict per row. The flagged pass is the follow sample's untimed pass; it counts only when it ended on
 * its own.
 */
export function flagRowVerdict(run: Run, band: Run): FlagRowResult[] {
  const cal = calibration(band);
  const out: FlagRowResult[] = [];
  const pairs = pairsOf(run.samples);
  for (const row of new Set(pairs.filter((p) => p.a.untimed && p.b.untimed && !p.a.untimed.cancelled && !p.b.untimed.cancelled).map((p) => `${p.doc}:${p.mode}`))) {
    const g = pairs.filter((p) => `${p.doc}:${p.mode}` === row && p.a.untimed && p.b.untimed);
    const flagged = g.map((p) => (p.b.untimed?.ms ?? NaN) - (p.a.untimed?.ms ?? NaN));
    const total = g.map((p) => (p.b.untimed?.ms ?? NaN) + p.b.serviceMs - ((p.a.untimed?.ms ?? NaN) + p.a.serviceMs));
    const c = cal.get(row);
    const aTotal = median(g.map((p) => (p.a.untimed?.ms ?? NaN) + p.a.serviceMs));
    const bandPct = c ? Math.max((3 * c.wall) / Math.sqrt(g.length), (3 * c.blockWall) / Math.sqrt(Math.max(1, c.blocks.length))) : NaN;
    const limit = Math.max(FLAG_LIMIT_MS, Number.isFinite(bandPct) ? (bandPct / 100) * aTotal : 0);
    const faster = total.filter((x) => x < 0).length;
    const untied = total.filter((x) => x !== 0).length;
    const why: string[] = [];
    if (!c) {
      why.push('the calibration has no row for it');
    }
    if (!(median(flagged) <= limit)) {
      why.push(`the flagged pass is slower by ${r1(median(flagged))} ms, more than ${r1(limit)} ms`);
    }
    if (!(median(total) < -limit)) {
      why.push(`the total is ${r1(median(total))} ms, not below -${r1(limit)} ms`);
    }
    if (signTestP(faster, untied) > 0.05) {
      why.push(`the total is faster in only ${faster} of ${untied} untied pairs`);
    }
    out.push({ row, pairs: g.length, flaggedMs: median(flagged), totalMs: median(total), limitMs: limit, faster, untied, pass: why.length === 0, why });
  }
  return out;
}

export function flagRowLines(results: FlagRowResult[]): string[] {
  if (results.length === 0) {
    return ['flag row: no pair has an untimed pass that ended on its own on both sides (this is not a flag-row file)'];
  }
  const lines = ['| row | pairs | flagged pass B - A, ms | total B - A, ms | limit, ms | total faster in | verdict |', '|---|---|---|---|---|---|---|'];
  for (const r of results) {
    lines.push(`| ${r.row} | ${r.pairs} | ${r1(r.flaggedMs)} | ${r1(r.totalMs)} | ${r1(r.limitMs)} | ${r.faster} of ${r.untied} | ${r.pass ? 'pass' : `FAIL: ${r.why.join('; ')}`} |`);
  }
  lines.push(results.every((r) => r.pass) ? 'flag row: PASS' : 'flag row: FAIL (the pattern rule is not shipped as it stands; the coordinator decides with the numbers)');
  return lines;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const load = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Run;
  const at = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv[0] === 'measures') {
    const runs = Object.fromEntries(argv.slice(1).map((a) => [a.split('=')[0], load(a.slice(a.indexOf('=') + 1))]));
    console.log(measuresReading(runs).join('\n'));
  } else if (argv[0] === 'flag' && at('--paired') && at('--band')) {
    console.log(flagRowLines(flagRowVerdict(load(at('--paired') as string), load(at('--band') as string))).join('\n'));
  } else {
    console.error('usage: readings.js measures m0=FILE m1a=FILE ...   |   readings.js flag --paired FILE --band CAL.json');
    process.exit(2);
  }
}
