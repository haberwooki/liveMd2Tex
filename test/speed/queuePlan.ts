// The second window's list of runs as a queue plan (test/speed/queue.ts; test/speed/README.md). Each step is
// one measure.sh call (which waits for a quiet machine, reads the load and runs bench.js) in the worktree where the run
// belongs: the base for the measures, N's for its runs, P's for its runs and the sessions. The calibration of a judged
// run is its own step, run right before it and again on a rerun. A calibration and its test use one epoch:
// the plan fixes it when it is made, so make the plan in the sitting that runs it (the midnight rule keeps every pair on
// one date).
//
//   node out/test/speed/queuePlan.js --base DIR --n DIR --p DIR [--out DIR] [--lock DIR] [--sitting 1|2] > plan.json
//
// Sitting 1: the measures and N's runs. Sitting 2: P's runs, the sessions and the end steps. Without --sitting the
// whole list is one plan. The runs 6 to 9 (the other measures) come last in their sitting.

import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { epochForRun } from './assets';
import type { QueuePlan, QueueStep } from './queue';

export interface WindowTwoOptions {
  base: string;
  n: string;
  p: string;
  /** Where the logs and results go (the plan's log file is OUT/queue.log). */
  out: string;
  epoch: string;
  sitting?: 1 | 2;
  /** The pairs per row; 16 in the window (a dry run passes 1). */
  pairs?: number;
  /**
   * The data image each worktree must have staged (the start of the index file's hash, a result file's `dataSha`):
   * the first window used bundle-c3 for N and bundle-d4 for P. The queue checks it before every step. A worktree
   * without an entry is not checked.
   */
  data?: { base?: string; n?: string; p?: string };
}

/**
 * Whether the bench built in `dir` reads --epoch. N's and P's benches do not until the rebase on the base;
 * a plan for the second window is not made before that, because their steps would be refused by the bench's own
 * option reader.
 */
export function benchReadsEpoch(dir: string): boolean {
  const file = path.join(dir, 'out', 'test', 'speed', 'benchArgs.js');
  return existsSync(file) && readFileSync(file, 'utf8').includes("'--epoch'");
}

const DOCS = 'md,article,bib,beamer,xefonts,long';
const N_AIMED = 'md:quick,article:quick,bib:quick,beamer:quick,xefonts:quick,long:quick';
const P_AIMED = 'article:quick,bib:quick,long:quick,beamer:quick';

/** A measure.sh step: `label` and bench.js's arguments, run in `cwd`. */
function bench(name: string, kind: QueueStep['kind'], cwd: string, out: string, estimateMin: number, args: string[], over: Partial<QueueStep> = {}): QueueStep {
  return { name, kind, cwd, estimateMin, cmd: ['bash', 'test/speed/measure.sh', name, '--out', out, ...args], ...over, env: { ELECTRON_RUN_AS_NODE: '1', ...(over.env ?? {}) } };
}

/** The steps of the second window in run order (the measures first). */
export function windowTwoSteps(o: WindowTwoOptions): QueueStep[] {
  const n = o.pairs ?? 16;
  const common = ['--epoch', o.epoch, '--restart-every', '4'];
  const out = o.out;
  const steps: QueueStep[] = [];

  // Run 1: the measures that can be built from the base's switches. m0 is today's noise (the old order on both sides), m1 the standby
  // start as built. The decoys, the late starts and the outside helper (m2 to m10) come with the flip's measuring switches.
  const measure = (name: string, bSide: string[]) =>
    bench(name, 'measure', o.base, out, 4, ['--docs', 'article,bib', '--modes', 'quick', '--quick', String(n), ...common, ...bSide], { witness: false, env: { LIVEMD2TEX_SPEED_STANDBY: 'settle' } });
  steps.push(measure('m0', ['--ab-host', 'none']), measure('m1a', ['--ab-env', 'LIVEMD2TEX_SPEED_STANDBY=start']), measure('m1b', ['--ab-env', 'LIVEMD2TEX_SPEED_STANDBY=start']), measure('m1c', ['--ab-env', 'LIVEMD2TEX_SPEED_STANDBY=start']));

  // Runs 2 and 3: N. A is the old order with early runs off; B has early runs on.
  const nSide = { env: { LIVEMD2TEX_SPEED_EARLY: 'off', LIVEMD2TEX_SPEED_STANDBY: 'settle' } };
  steps.push(
    bench('n-cal-quick', 'calibration', o.n, out, 23, ['--docs', DOCS, '--modes', 'quick,alternate', '--quick', String(n), '--alternate', String(n), '--prepare-next', '--ab-host', 'none', ...common], nSide),
    bench('n-quick', 'judged', o.n, out, 27, ['--docs', DOCS, '--modes', 'quick,alternate', '--quick', String(n), '--alternate', String(n), '--prepare-next', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on', ...common], {
      ...nSide,
      calibration: 'n-cal-quick',
      judge: ['--aim', N_AIMED, '--band', '{cal}'],
      witness: true,
    }),
    bench('n-cal-full', 'calibration', o.n, out, 29, ['--docs', DOCS, '--modes', 'cold,save', '--cold', String(n), '--save', String(n), '--prepare-next', '--ab-host', 'none', ...common], nSide),
    bench('n-full', 'judged', o.n, out, 30, ['--docs', DOCS, '--modes', 'cold,save', '--cold', String(n), '--save', String(n), '--prepare-next', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on', ...common], {
      ...nSide,
      calibration: 'n-cal-full',
      judge: ['--guards', '--band', '{cal}'],
      witness: true,
    }),
  );

  // Runs 4 and 5: P. One host; B asks for the format through the job's switch.
  steps.push(
    bench('p-cal-full', 'calibration', o.p, out, 26, ['--docs', DOCS, '--modes', 'cold,save', '--cold', String(n), '--save', String(n), '--ab', '{}', '--preamble-passes', ...common], { env: { LIVEMD2TEX_SPEED_STANDBY: 'settle' } }),
    bench('p-full', 'judged', o.p, out, 26, ['--docs', DOCS, '--modes', 'cold,save', '--cold', String(n), '--save', String(n), '--ab', '{"preamble":"on"}', '--preamble-passes', ...common], {
      env: { LIVEMD2TEX_SPEED_STANDBY: 'settle' },
      calibration: 'p-cal-full',
      judge: ['--guards', '--band', '{cal}', '--preamble-outputs'],
      witness: true,
    }),
    bench('p-cal-quick', 'calibration', o.p, out, 7, ['--docs', 'article,bib,long,beamer,md', '--modes', 'quick', '--quick', String(n), '--ab', '{}', '--preamble-passes', ...common], { env: { LIVEMD2TEX_SPEED_STANDBY: 'settle' } }),
    bench('p-quick', 'judged', o.p, out, 7, ['--docs', 'article,bib,long,beamer,md', '--modes', 'quick', '--quick', String(n), '--ab', '{"preamble":"on"}', '--preamble-passes', ...common], {
      env: { LIVEMD2TEX_SPEED_STANDBY: 'settle' },
      calibration: 'p-cal-quick',
      judge: ['--aim', P_AIMED, '--band', '{cal}', '--preamble-outputs'],
      witness: true,
    }),
  );

  // Run 6: E-08's measure, N's cold and save rows without the idle wait and with no pause (not judged).
  steps.push(
    bench('n-e08', 'optional', o.n, out, 10, ['--docs', DOCS, '--modes', 'cold,save', '--cold', String(n), '--save', String(n), '--prepare-next', '--no-idle-wait', '--pause', '0', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on', ...common], nSide),
  );

  // Run 7: the required live sessions on P1, off, N on, P on, both on. The settings are the rebased branches' (the session
  // runner of the base has none yet), so these steps name them as options the rebased session.js must accept.
  for (const [label, flags] of [['s-off', []], ['s-n', ['--next-pass', 'on']], ['s-p', ['--preamble', 'on']], ['s-np', ['--next-pass', 'on', '--preamble', 'on']]] as [string, string[]][]) {
    steps.push({ name: label, kind: 'optional', cwd: o.p, estimateMin: 10, cmd: [process.execPath, 'out/test/speed/session.js', '--label', label, '--doc', 'P1', '--seconds', '600', '--epoch', o.epoch, '--out', out, ...flags], env: { ELECTRON_RUN_AS_NODE: '1' }, witness: false });
  }

  // The end: plain builds, suites and scans in the three worktrees (the markers are counted in both bundles by the scan).
  // npm is a .cmd file on Windows, which spawn() without a shell cannot start (it failed every end step at once, exit -1,
  // on 2026-11-14): run npm's own script with this Node where it sits beside it.
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npm = existsSync(npmCli) ? [process.execPath, npmCli] : ['npm'];
  for (const [tag, dir] of [['base', o.base], ['n', o.n], ['p', o.p]] as const) {
    steps.push(
      { name: `end-unit-${tag}`, kind: 'end', cwd: dir, estimateMin: 3, cmd: [...npm, 'run', 'test:unit'] },
      { name: `end-markers-${tag}`, kind: 'end', cwd: dir, estimateMin: 2, cmd: [...npm, 'run', 'scan:markers'] },
    );
  }

  const expect = (cwd: string): string | undefined => (cwd === o.base ? o.data?.base : cwd === o.n ? o.data?.n : cwd === o.p ? o.data?.p : undefined);
  for (const step of steps) {
    const want = step.kind === 'end' || step.cwd === undefined ? undefined : expect(step.cwd);
    if (want !== undefined) {
      step.expectData = want;
    }
  }

  // Sitting 1 is the base's and N's steps (their end steps too); sitting 2 is P's, with the sessions.
  if (o.sitting === 1) {
    return steps.filter((s) => s.cwd === o.base || s.cwd === o.n);
  }
  if (o.sitting === 2) {
    return steps.filter((s) => s.cwd === o.p);
  }
  return steps;
}

export function windowTwoPlan(o: WindowTwoOptions): QueuePlan {
  return { logFile: `${o.out}/queue.log`, epoch: o.epoch, steps: windowTwoSteps(o) };
}

if (require.main === module) {
  const arg = (name: string, fallback: string): string => {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
  };
  const sitting = arg('--sitting', '');
  const base = arg('--base', '');
  const n = arg('--n', '');
  const p = arg('--p', '');
  // N's and P's benches must read --epoch (the rebase done), and their images must be named: no plan without both.
  const noEpoch = [['n', n], ['p', p]].filter(([, dir]) => !benchReadsEpoch(dir));
  if (noEpoch.length > 0) {
    console.error(`no plan: the bench built in ${noEpoch.map(([tag, dir]) => `${tag} (${dir})`).join(' and ')} does not read --epoch; rebase it on the base and build first`);
    process.exit(4);
  }
  if (!arg('--data-n', '') || !arg('--data-p', '')) {
    console.error('no plan: give --data-n and --data-p, the start of the staged image hash (bundle-c3 for N, bundle-d4 for P in the first window)');
    process.exit(4);
  }
  const plan = windowTwoPlan({
    base,
    n,
    p,
    out: arg('--out', '../speed_runs/window2'),
    epoch: epochForRun(),
    sitting: sitting === '1' ? 1 : sitting === '2' ? 2 : undefined,
    data: { base: arg('--data-base', '') || undefined, n: arg('--data-n', ''), p: arg('--data-p', '') },
  });
  console.log(JSON.stringify({ ...plan, hold: { minFreeMiB: 3200, lockDir: arg('--lock', '../locks/timing'), measuringLock: arg('--measuring-lock', '../speed_runs/.measuring.lock') } }, null, 1));
}
