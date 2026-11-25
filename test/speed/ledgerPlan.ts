// The plan of a speed ledger (test/speed/README.md, "Measuring speed in batches"): judgments, their cells and the order the
// cells are measured in. The plan is made once, before any data, and never changes: the only cells added later are the
// replacement of a void block, the top-up of a calibration that did not pool, and the rerun of the rows that failed
// (ledgerQueue.ts), each by a rule that is written here and in the docs. `queue.js plan` makes it.
//
// Units. A pair is A then B (or B then A) of one compile. A block is the --restart-every pairs (4) between two host
// restarts: the independent unit of a two-host row, and the cut a run stops and resumes at. A cell is (judgment, role,
// document, block range): role is cal (the A/A calibration) or test. A shard is one bench.js process running some cells
// of one judgment and role; a batch is shards run back to back under one hold, at most 20 minutes of estimated time.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Role } from './shards';

export const DOCS = ['md', 'article', 'bib', 'beamer', 'xefonts', 'long'];
/** The order the documents are measured in: the ones that decide something first, beamer last (design section 5). */
export const GROUPS: string[][] = [['article'], ['bib', 'long'], ['md', 'xefonts'], ['beamer']];

export interface JudgmentPlan {
  name: string;
  worktree: 'base' | 'n' | 'p';
  docs: string[];
  modes: string[];
  /** The pairs of each mode's row in a test: the guard rows' `pairs`, an aimed row's `aimedPairs`. A calibration has `pairs` for every row. */
  testReps: Record<string, number>;
  calReps: Record<string, number>;
  /** bench.js arguments of the test side and of its calibration (the ones after the common arguments). */
  testArgs: string[];
  calArgs: string[];
  env: Record<string, string>;
  /** 'fixed' (TeX's date is 2023-11-14, never expires) or 'auto' (12:00 UTC of the batch's local date: P's format checks the day). */
  epoch: 'fixed' | 'auto';
  /** Aimed rows (doc:mode); the others are guard rows. */
  aim: string[];
  /** The rows of the planned family: every doc:mode of the judgment. Holm runs over it. */
  family: string[];
  /** compare.js options besides --aim / --guards / --band. */
  judgeFlags: string[];
  /** Whether the witness is read (its samples carry standbyEarly) and the rows where side B may start the next standby early. */
  witness: boolean;
  earlyOnB: string[];
  /** The minutes one document costs in a calibration or a test of 16-pair rows at a pause of 1 s (measured 2026-11-15; design section 1). */
  estMin: Record<string, number>;
  /** A rerun judgment: the judgment it reruns and the rows it judges (all of them: the whole policy). */
  rerunOf?: string;
  rows?: string[];
  /** The roles that have cells: both, except the pause validation (a calibration alone). */
  roles?: Role[];
}

export interface Cell {
  id: string;
  judgment: string;
  role: Role;
  doc: string;
  /** Blocks FROM to TO (inclusive) of each of the judgment's rows of this document; a row with fewer blocks has the ones it has. */
  blocks: [number, number];
  estMin: number;
  /** The group (order) the cell is in, and its place in the plan. */
  group: number;
  seq: number;
  /** A calibration block past the first ones of a range the plan splits (calFresh below the blocks of a row): measured in the batch of its test like the others. */
  topup?: boolean;
  /** Only these modes of the judgment (a bundle the queue planned for a row that lacks fresh blocks); absent: every mode. */
  modes?: string[];
  /**
   * A calibration the queue planned to be measured again with the row's test (a row whose test is in but whose calibration
   * has fewer than four fresh blocks): its blocks are numbered after the plan's, and it runs in the batch of the row's new test blocks.
   */
  bundle?: boolean;
}

export interface LedgerPlan {
  version: 1;
  id: string;
  created: string;
  worktrees: { base: string; n: string; p: string };
  /** The plan's answer to "what is being measured": the digest of each worktree's loaded files (ledgerQueue.ts, buildIdentity). */
  identity: Partial<Record<'base' | 'n' | 'p', string>>;
  restartEvery: number;
  pause: number;
  pairs: number;
  aimedPairs: number;
  pool: { windowHours: number; calFresh: number };
  rerun: 'rows' | 'whole';
  order: string[][];
  judgments: Record<string, JudgmentPlan>;
  cells: Cell[];
  notes: string[];
  /** Seconds a shard costs before its first compile (the process, host starts, a hold's QUICK reading); the gate review put it at 30 to 40 s. */
  shardOverheadMin: number;
  hold: { minFreeMiB: number; lockDir: string | null; measuringLock: string | null };
}

/** The minutes one document costs in a run of a judgment (design section 1; p-quick is an estimate, it was never run in full). */
const EST: Record<string, Record<string, number>> = {
  'n-quick': { md: 3.8, article: 2.3, bib: 2.7, beamer: 8.8, xefonts: 3.0, long: 2.7 },
  'n-full': { md: 4.7, article: 2.5, bib: 3.5, beamer: 11.6, xefonts: 3.5, long: 3.4 },
  'p-full': { md: 2.7, article: 2.1, bib: 3.2, beamer: 13.9, xefonts: 0, long: 3.4 },
  'p-quick': { md: 1.2, article: 0.8, bib: 1.0, beamer: 5.8, xefonts: 0, long: 1.2 },
};

const nSide = { LIVEMD2TEX_SPEED_EARLY: 'off', LIVEMD2TEX_SPEED_STANDBY: 'settle' };
const pSide = { LIVEMD2TEX_SPEED_STANDBY: 'settle' };
const rowsOf = (docs: string[], modes: string[]): string[] => docs.flatMap((d) => modes.map((m) => `${d}:${m}`));

export interface PlanOptions {
  base: string;
  n: string;
  p: string;
  out: string;
  pairs?: number;
  aimedPairs?: number;
  pause?: number;
  /** Fresh calibration blocks in each batch; the rest are pooled from the last 24 hours when they pass the drift check (default: all four). */
  calFresh?: number;
  poolHours?: number;
  rerun?: 'rows' | 'whole';
  /** Which judgments (default: all four). */
  judgments?: string[];
  restartEvery?: number;
  /** A pause validation that passed (required below 1000 ms; ledgerQueue.ts, pauseCheck). */
  pauseValidated?: boolean;
  /** The plan of the pause validation itself: one A/A calibration at this pause (article, bib, xefonts and beamer; cold and save). */
  pauseValidation?: boolean;
  identity?: LedgerPlan['identity'];
  created?: Date;
  hold?: Partial<LedgerPlan['hold']>;
}

/** The four judgments of window 2 as the plan's table of design section 5 has them. */
export function judgmentPlans(o: Pick<PlanOptions, 'pairs' | 'aimedPairs'>): Record<string, JudgmentPlan> {
  const pairs = o.pairs ?? 16;
  const aimed = o.aimedPairs ?? 8;
  const mk = (p: Omit<JudgmentPlan, 'testReps' | 'calReps' | 'family' | 'estMin' | 'earlyOnB'> & { estKey: string; guardModes?: string[]; earlyOnB?: string[] }): JudgmentPlan => {
    const aimSet = new Set(p.aim);
    const testReps: Record<string, number> = {};
    const calReps: Record<string, number> = {};
    for (const m of p.modes) {
      // A mode is aimed when its rows are (the quick rows of n-quick and p-quick); the guard modes keep every pair.
      const aimedMode = p.docs.some((d) => aimSet.has(`${d}:${m}`));
      testReps[m] = aimedMode ? aimed : pairs;
      calReps[m] = pairs;
    }
    const { estKey, guardModes: _g, ...rest } = p;
    void _g;
    return { ...rest, testReps, calReps, family: rowsOf(p.docs, p.modes), estMin: EST[estKey], earlyOnB: p.earlyOnB ?? [] };
  };
  const nQuickAim = DOCS.map((d) => `${d}:quick`);
  return {
    'n-quick': mk({ name: 'n-quick', worktree: 'n', docs: DOCS, modes: ['quick', 'alternate'], testArgs: ['--prepare-next', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on'], calArgs: ['--prepare-next', '--ab-host', 'none'], env: nSide, epoch: 'fixed', aim: nQuickAim, judgeFlags: [], witness: true, estKey: 'n-quick' }),
    'n-full': mk({ name: 'n-full', worktree: 'n', docs: DOCS, modes: ['cold', 'save'], testArgs: ['--prepare-next', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on'], calArgs: ['--prepare-next', '--ab-host', 'none'], env: nSide, epoch: 'fixed', aim: [], judgeFlags: ['--guards'], witness: true, estKey: 'n-full' }),
    // P's format never applies to XeLaTeX (a format is for pdfLaTeX), so xefonts is not a row of the P judgments: stated here, before any data.
    'p-full': mk({ name: 'p-full', worktree: 'p', docs: DOCS.filter((d) => d !== 'xefonts'), modes: ['cold', 'save'], testArgs: ['--ab', '{"preamble":"on"}', '--preamble-passes'], calArgs: ['--ab', '{}', '--preamble-passes'], env: pSide, epoch: 'auto', aim: [], judgeFlags: ['--guards', '--preamble-outputs'], witness: true, estKey: 'p-full' }),
    'p-quick': mk({ name: 'p-quick', worktree: 'p', docs: ['article', 'bib', 'long', 'beamer', 'md'], modes: ['quick'], testArgs: ['--ab', '{"preamble":"on"}', '--preamble-passes'], calArgs: ['--ab', '{}', '--preamble-passes'], env: pSide, epoch: 'auto', aim: ['article:quick', 'bib:quick', 'long:quick', 'beamer:quick'], judgeFlags: ['--preamble-outputs'], witness: true, estKey: 'p-quick' }),
  };
}

/**
 * The pause validation (gate review, change 8): one A/A calibration of N's two-host pairing at the shorter pause, on the
 * rows where a spill-over into the next compile would show (article, and bib, xefonts, beamer, which load more). It has no test.
 */
export function pauseJudgment(pairs: number): JudgmentPlan {
  const docs = ['article', 'bib', 'xefonts', 'beamer'];
  const modes = ['cold', 'save'];
  return { name: 'pause-cal', worktree: 'n', docs, modes, testReps: {}, calReps: Object.fromEntries(modes.map((m) => [m, pairs])), testArgs: [], calArgs: ['--prepare-next', '--ab-host', 'none'], env: nSide, epoch: 'fixed', aim: [], family: rowsOf(docs, modes), judgeFlags: [], witness: false, earlyOnB: [], estMin: EST['n-full'], roles: ['cal'] };
}

/** The number of blocks of a row of `reps` pairs. */
export const blocksOfReps = (reps: number, restartEvery: number): number => Math.ceil(reps / restartEvery);

/** Pause scaling of the estimates: the design found 22 % of a run in the 1 s pauses (506 pauses in 29 min). */
export const pauseScale = (pauseMs: number): number => 1 - 0.22 * ((1000 - Math.min(1000, pauseMs)) / 750);

/** A cell's estimate, minutes: the judgment's per-document figure scaled to the cell's blocks, its role and the pause. */
export function cellEstimate(j: JudgmentPlan, role: Role, doc: string, blocks: [number, number], restartEvery: number, pause: number): number {
  const reps = role === 'cal' ? j.calReps : j.testReps;
  // The estimate is for 16-pair rows of every mode: scale by the pairs the modes have here and the share of the blocks in the cell.
  const share = j.modes.reduce((t, m) => t + reps[m], 0) / (j.modes.length * 16);
  const all = Math.max(...j.modes.map((m) => blocksOfReps(reps[m], restartEvery)));
  const n = Math.min(blocks[1], all - 1) - blocks[0] + 1;
  return Math.round(j.estMin[doc] * share * (Math.max(0, n) / all) * pauseScale(pause) * 100) / 100;
}

/** Splits a document's blocks into the ranges its cells have: beamer in halves (design section 5: two blocks, then two), the others whole. */
export function blockRanges(doc: string, blocks: number): [number, number][] {
  if (doc === 'beamer' && blocks > 2) {
    const half = Math.ceil(blocks / 2);
    return [[0, half - 1], [half, blocks - 1]];
  }
  return [[0, blocks - 1]];
}

/** The cells of the plan, in the order they are measured: by group, and within a group calibration then test for each judgment. */
export function planCells(judgments: Record<string, JudgmentPlan>, restartEvery: number, pause: number, calFresh: number): Cell[] {
  const cells: Cell[] = [];
  let seq = 0;
  const add = (c: Omit<Cell, 'seq' | 'id'>) => {
    const id = `${c.judgment}.${c.role}.${c.doc}.b${c.blocks[0]}-${c.blocks[1]}${c.topup ? '.topup' : ''}`;
    cells.push({ ...c, id, seq: seq++ });
  };
  GROUPS.forEach((group, g) => {
    // The ranges of the group's documents line up: for beamer the first half of the calibration and of the test come before the second halves.
    const rangeSets = Math.max(...group.map((d) => blockRanges(d, 4).length));
    for (let r = 0; r < rangeSets; r++) {
      for (const j of Object.values(judgments)) {
        const docs = group.filter((d) => j.docs.includes(d));
        if (docs.length === 0) {
          continue;
        }
        for (const role of j.roles ?? (['cal', 'test'] as const)) {
          for (const doc of docs) {
            const reps = role === 'cal' ? j.calReps : j.testReps;
            const total = Math.max(...j.modes.map((m) => blocksOfReps(reps[m], restartEvery)));
            const ranges = blockRanges(doc, total);
            const range = ranges[r];
            if (!range) {
              continue;
            }
            if (role === 'cal' && calFresh < total) {
              // The fresh calibration blocks first, then the others: all of them in the batch of the test.
              const fresh = Math.min(range[1], calFresh - 1);
              if (fresh >= range[0]) {
                add({ judgment: j.name, role, doc, blocks: [range[0], fresh], estMin: cellEstimate(j, role, doc, [range[0], fresh], restartEvery, pause), group: g });
              }
              if (fresh < range[1]) {
                const top: [number, number] = [Math.max(range[0], fresh + 1), range[1]];
                add({ judgment: j.name, role, doc, blocks: top, estMin: cellEstimate(j, role, doc, top, restartEvery, pause), group: g, topup: true });
              }
            } else {
              add({ judgment: j.name, role, doc, blocks: range, estMin: cellEstimate(j, role, doc, range, restartEvery, pause), group: g });
            }
          }
        }
      }
    }
  });
  return cells;
}

/** The digest the plan's id is made from: what is measured, with what, and how. */
function planId(parts: unknown): string {
  return `w2-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8)}`;
}

/** Builds the plan. Throws on an option the rules do not allow (a pause below 1000 ms before its validation, pairs that are not whole blocks). */
export function makePlan(o: PlanOptions): LedgerPlan {
  const restartEvery = o.restartEvery ?? 4;
  const pairs = o.pairs ?? 16;
  const aimedPairs = o.aimedPairs ?? 8;
  const pause = o.pause ?? 1000;
  if (pairs % restartEvery !== 0 || aimedPairs % restartEvery !== 0 || pairs < 16) {
    throw new Error(`--pairs (${pairs}) and --aimed-pairs (${aimedPairs}) must be whole blocks of ${restartEvery}, and a guard row needs at least 16 pairs (window 3 takes 24)`);
  }
  if (pause < 1000 && !o.pauseValidated && !o.pauseValidation) {
    throw new Error(`a pause of ${pause} ms needs a validation run that passed (queue.js pause-check; give --pause-validated): 1000 ms stays the default until then`);
  }
  const all = o.pauseValidation ? { 'pause-cal': pauseJudgment(pairs) } : judgmentPlans({ pairs, aimedPairs });
  const names = o.pauseValidation ? ['pause-cal'] : (o.judgments ?? Object.keys(all));
  const judgments = Object.fromEntries(names.map((n) => {
    if (!all[n]) {
      throw new Error(`unknown judgment ${n} (${Object.keys(all).join(', ')})`);
    }
    return [n, all[n]];
  }));
  const calFresh = o.calFresh ?? pairs / restartEvery;
  const cells = planCells(judgments, restartEvery, pause, calFresh);
  const created = (o.created ?? new Date()).toISOString();
  const base = { worktrees: { base: o.base, n: o.n, p: o.p }, restartEvery, pause, pairs, aimedPairs, calFresh, names };
  return {
    version: 1,
    id: planId({ ...base, identity: o.identity ?? {} }),
    created,
    worktrees: base.worktrees,
    identity: o.identity ?? {},
    restartEvery,
    pause,
    pairs,
    aimedPairs,
    pool: { windowHours: o.poolHours ?? 24, calFresh },
    rerun: o.rerun ?? DEFAULT_RERUN,
    order: GROUPS,
    judgments,
    cells,
    notes: [
      'xefonts is not a row of p-full or p-quick: the preamble format never applies to XeLaTeX.',
      'beamer stays at full size (16 pairs, a calibration of the same): no beamer-lite until it has its own gate and figures.',
      `pause ${pause} ms${pause < 1000 ? ' (validated)' : ''}; the pause is part of the identity: shards at another pause do not pool.`,
    ],
    shardOverheadMin: 0.6,
    // Absolute: the folders are beside the worktrees, whatever folder the queue is started in.
    hold: { minFreeMiB: 3200, lockDir: path.resolve(o.p, '../locks/timing'), measuringLock: path.resolve(o.p, '../speed_runs/.measuring.lock'), ...(o.hold ?? {}) },
  };
}

/**
 * The rerun policy the plan starts with. 'rows' reruns the rows that failed, with fresh blocks, and a FAIL stands only if
 * a row fails again; 'whole' reruns every row of the judgment (the policy of window 2). It is set from the simulation
 * (test/speed/simulate.ts): 'rows' only if its false-revert rate is at most 2 %.
 */
export const DEFAULT_RERUN: 'rows' | 'whole' = 'rows';

export function readPlan(ledger: string): LedgerPlan {
  const file = path.join(ledger, 'plan.json');
  if (!existsSync(file)) {
    throw new Error(`${ledger} has no plan.json (queue.js plan makes one)`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as LedgerPlan;
}

/** A rerun judgment's plan: the failing rows' documents and modes (or all of them), fresh blocks of both roles, numbered from 0. */
export function rerunJudgment(orig: JudgmentPlan, k: number, rows: string[], policy: 'rows' | 'whole'): JudgmentPlan {
  const keep = policy === 'whole' ? orig.family : rows;
  const docs = orig.docs.filter((d) => keep.some((r) => r.startsWith(`${d}:`)));
  const modes = orig.modes.filter((m) => keep.some((r) => r.endsWith(`:${m}`)));
  return { ...orig, name: `${orig.name}#r${k}`, docs, modes, testReps: Object.fromEntries(modes.map((m) => [m, orig.testReps[m]])), calReps: Object.fromEntries(modes.map((m) => [m, orig.calReps[m]])), rerunOf: orig.name, rows: keep, family: orig.family };
}

/** The cells of a rerun judgment: calibration then test for each group of documents, the order of the plan; the queue measures them ahead of the plan's unmeasured cells. */
export function rerunCells(j: JudgmentPlan, restartEvery: number, pause: number, firstSeq: number): Cell[] {
  return planCells({ [j.name]: j }, restartEvery, pause, Infinity).map((c, i) => ({ ...c, seq: firstSeq + i }));
}

